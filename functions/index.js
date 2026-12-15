// 45s server-side PIN auth.
//
// pinHash lives ONLY under /auth/{usernameLower} which is .read:false /
// .write:false in RTDB rules — clients can never read or write it. These
// callables (running with Admin privileges) are the only way to verify or
// set a PIN, so the hash is never exposed to brute force off a public read.
//
// hashPin MUST stay byte-identical to the client's hashPin() in index.html:
//   SHA-256( username.toLowerCase().trim() + pin )  (hex)
// so already-migrated hashes verify unchanged (no user PIN reset needed).

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');
const { RtcTokenBuilder, RtcRole } = require('agora-token');

admin.initializeApp();

// Agora token mint secret — value lives in Secret Manager as AGORA_APP_CERT.
// Anyone with this can mint tokens for any channel/user, so it must never
// reach the client or git.
const AGORA_APP_CERT = defineSecret('AGORA_APP_CERT');
const AGORA_APP_ID = '5a005fca7bf0401c9df7fd6665a99c28';

function hashPin(username, pin) {
  return crypto
    .createHash('sha256')
    .update(String(username).toLowerCase().trim() + String(pin), 'utf8')
    .digest('hex');
}

const MAX_FAILS = 8;          // failures allowed within the window
const WINDOW_MS = 10 * 60000; // 10 min sliding window
const LOCK_MS = 10 * 60000;   // lockout duration after too many fails

// Online brute-force throttle (server-only node /authThrottle/{u}).
async function checkThrottle(u) {
  const ref = admin.database().ref('authThrottle/' + u);
  const rec = (await ref.get()).val() || {};
  const now = Date.now();
  if (rec.lockedUntil && rec.lockedUntil > now) {
    throw new HttpsError('resource-exhausted',
      'Too many attempts. Try again later.');
  }
  return { ref, rec, now };
}

async function recordFail(ref, rec, now) {
  let fails = (rec.fails || 0) + 1;
  let firstFailAt = rec.firstFailAt || now;
  if (now - firstFailAt > WINDOW_MS) { fails = 1; firstFailAt = now; }
  const upd = { fails, firstFailAt };
  if (fails >= MAX_FAILS) {
    upd.lockedUntil = now + LOCK_MS;
    upd.fails = 0;
    upd.firstFailAt = now;
  }
  await ref.set(upd);
}

exports.verifyPin = onCall({ region: 'us-central1' }, async (req) => {
  const username = req.data && req.data.username;
  const pin = req.data && req.data.pin;
  if (!username || pin === undefined || pin === null || pin === '') {
    throw new HttpsError('invalid-argument', 'username and pin required');
  }
  const u = String(username).toLowerCase().trim();
  const { ref, rec, now } = await checkThrottle(u);

  const snap = await admin.database().ref('auth/' + u + '/pinHash').get();
  const stored = snap.val();
  if (!stored) {
    await recordFail(ref, rec, now);
    throw new HttpsError('not-found', 'Invalid username or PIN.');
  }
  if (hashPin(username, pin) !== stored) {
    await recordFail(ref, rec, now);
    throw new HttpsError('permission-denied', 'Invalid username or PIN.');
  }
  await ref.remove(); // success clears the throttle
  const uidSnap = await admin.database().ref('auth/' + u + '/uid').get();
  return { ok: true, uid: uidSnap.val() || null };
});

// Account creation writes the PIN hash here (write-once: cannot overwrite
// an existing account's PIN, so a username cannot be hijacked).
exports.registerPin = onCall({ region: 'us-central1' }, async (req) => {
  const username = req.data && req.data.username;
  const pin = req.data && req.data.pin;
  const uid = req.data && req.data.uid;
  if (!username || pin === undefined || pin === null || pin === '' || !uid) {
    throw new HttpsError('invalid-argument', 'username, pin, uid required');
  }
  const u = String(username).toLowerCase().trim();
  const ref = admin.database().ref('auth/' + u);
  const existing = (await ref.get()).val();
  if (existing && existing.pinHash) {
    throw new HttpsError('already-exists', 'That username is taken.');
  }
  await ref.set({ uid: String(uid), pinHash: hashPin(username, pin) });
  return { ok: true };
});

// Mint an Agora RTC token bound to (channel, uid). The channel name and uid
// sanitisation MUST match the client's VoiceChat.join() in index.html exactly,
// otherwise the token won't verify when the client presents it to Agora.
//
// Verification policy: the caller must be a player in /games/{gameId}. That
// data is publicly readable, so this only narrows abuse to "must claim a real
// player slot in a real live game" — App Check (once enforced) will close
// the residual hole by attesting that the caller is a real app instance.
exports.getVoiceToken = onCall(
  { region: 'us-central1', secrets: [AGORA_APP_CERT] },
  async (req) => {
    const gameId = req.data && req.data.gameId;
    const uid = req.data && req.data.uid;
    if (!gameId || !uid) {
      throw new HttpsError('invalid-argument', 'gameId and uid required');
    }

    const playerSnap = await admin.database()
      .ref('games/' + gameId + '/players/' + uid).get();
    if (!playerSnap.exists()) {
      throw new HttpsError('permission-denied', 'Not a player in this game');
    }

    const channel = (String(gameId).replace(/^-+/, '').slice(0, 64)) || 'default';
    const cleanUid = String(uid).replace(/^-+/, '').slice(0, 64);
    const ttlSec = 60 * 60; // 1h — long enough for a full game, short enough to bound abuse
    const privilegeExpire = Math.floor(Date.now() / 1000) + ttlSec;

    const token = RtcTokenBuilder.buildTokenWithUserAccount(
      AGORA_APP_ID,
      AGORA_APP_CERT.value(),
      channel,
      cleanUid,
      RtcRole.PUBLISHER,
      ttlSec,
      privilegeExpire,
    );

    return { token, channel, uid: cleanUid, expiresAt: privilegeExpire * 1000 };
  },
);


// ---------------------------------------------------------------------------
// Google sign-in. Clients send a Google ID token (web: Google Identity
// Services; Android app: native Credential Manager). We verify it against our
// Web OAuth client ID and map the stable Google subject (`sub`) to a game uid
// in the server-only node /googleAuth/{sub} = { uid, email }.
// ---------------------------------------------------------------------------
const GOOGLE_WEB_CLIENT_ID =
  '990751272438-aboq5malrl1kckm8v3lso77h76u9gcom.apps.googleusercontent.com';
const googleClient = new OAuth2Client(GOOGLE_WEB_CLIENT_ID);

async function verifyGoogleToken(idToken) {
  if (!idToken || typeof idToken !== 'string') {
    throw new HttpsError('invalid-argument', 'idToken required');
  }
  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken, audience: GOOGLE_WEB_CLIENT_ID,
    });
    payload = ticket.getPayload();
  } catch (e) {
    throw new HttpsError('unauthenticated', 'Invalid Google sign-in.');
  }
  if (!payload || !payload.sub) {
    throw new HttpsError('unauthenticated', 'Invalid Google sign-in.');
  }
  return {
    sub: payload.sub,
    email: payload.email_verified ? String(payload.email || '').toLowerCase() : '',
  };
}

// Returns the existing account for this Google identity, or needsUsername.
exports.googleLogin = onCall({ region: 'us-central1' }, async (req) => {
  const g = await verifyGoogleToken(req.data && req.data.idToken);
  const snap = await admin.database().ref('googleAuth/' + g.sub).get();
  const rec = snap.val();
  if (rec && rec.uid) {
    // Keep the displayed Google email current (also backfills older links).
    if (g.email) {
      admin.database().ref('users/' + rec.uid + '/googleEmail').set(g.email).catch(() => {});
    }
    return { ok: true, uid: rec.uid, needsUsername: false };
  }
  return { ok: true, uid: null, needsUsername: true, email: g.email };
});

// First-time Google user picks a username + avatar. No PIN is created.
exports.googleCreateAccount = onCall({ region: 'us-central1' }, async (req) => {
  const g = await verifyGoogleToken(req.data && req.data.idToken);
  const username = String((req.data && req.data.username) || '').trim();
  const avatar = String((req.data && req.data.avatar) || '').slice(0, 16);
  if (!username || username.length > 20 || /[.#$\[\]\/]/.test(username)) {
    throw new HttpsError('invalid-argument', 'Invalid username.');
  }
  const u = username.toLowerCase();
  const db = admin.database();

  const existing = (await db.ref('googleAuth/' + g.sub).get()).val();
  if (existing && existing.uid) {
    return { ok: true, uid: existing.uid, username: null };
  }
  if ((await db.ref('auth/' + u).get()).exists()) {
    throw new HttpsError('already-exists', 'That username is taken.');
  }
  const uid = 'user_' + crypto.randomBytes(8).toString('hex').slice(0, 12);
  const claim = await db.ref('usernames/' + u).transaction((cur) => (cur === null ? uid : undefined));
  if (!claim.committed) {
    // An orphaned reservation (no user record) can be reclaimed.
    const owner = claim.snapshot.val();
    const ownerExists = owner && (await db.ref('users/' + owner).get()).exists();
    if (ownerExists) throw new HttpsError('already-exists', 'That username is taken.');
    await db.ref('usernames/' + u).set(uid);
  }

  const now = Date.now();
  await db.ref('users/' + uid).set({
    username: u,
    avatar,
    email: g.email || null,
    emailPromptShown: true,
    createdAt: now,
    lastLogin: now,
    currentGame: null,
    googleLinked: true,
    googleEmail: g.email || null,
    stats: {
      gamesPlayed: 0, gamesPlayedVsAI: 0, gamesPlayedVsHumans: 0,
      wins: 0, winsVsAI: 0, winsVsHumans: 0,
      winPercentage: 0, currentStreak: 0, streakType: 'W',
    },
  });
  await db.ref('googleAuth/' + g.sub).set({ uid, email: g.email || null });
  await db.ref('loggingEnabled/' + u).set(true);
  return { ok: true, uid, username: u };
});

// Existing PIN player links their Google identity (must prove the PIN).
exports.googleLink = onCall({ region: 'us-central1' }, async (req) => {
  const g = await verifyGoogleToken(req.data && req.data.idToken);
  const username = req.data && req.data.username;
  const pin = req.data && req.data.pin;
  if (!username || pin === undefined || pin === null || pin === '') {
    throw new HttpsError('invalid-argument', 'username and pin required');
  }
  const u = String(username).toLowerCase().trim();
  const db = admin.database();
  const { ref, rec, now } = await checkThrottle(u);
  const stored = (await db.ref('auth/' + u + '/pinHash').get()).val();
  if (!stored || hashPin(username, pin) !== stored) {
    await recordFail(ref, rec, now);
    throw new HttpsError('permission-denied', 'Invalid username or PIN.');
  }
  await ref.remove();
  const uid = (await db.ref('auth/' + u + '/uid').get()).val();
  if (!uid) throw new HttpsError('failed-precondition', 'Account has no uid.');
  const taken = (await db.ref('googleAuth/' + g.sub).get()).val();
  if (taken && taken.uid && taken.uid !== uid) {
    throw new HttpsError('already-exists', 'That Google account is already linked to another player.');
  }
  await db.ref('googleAuth/' + g.sub).set({ uid, email: g.email || null });
  const updates = { googleLinked: true, googleEmail: g.email || null };
  const hasEmail = (await db.ref('users/' + uid + '/email').get()).val();
  if (!hasEmail && g.email) updates.email = g.email;
  await db.ref('users/' + uid).update(updates);
  return { ok: true, uid };
});


// ---------------------------------------------------------------------------
// Sign in with Apple. iOS app: native ASAuthorization gives an identity token
// (audience = the app bundle id). Web: Apple JS gives one (audience = the
// Services ID). We verify the signature against Apple's public keys and map
// the stable Apple subject (`sub`) to a game uid in server-only
// /appleAuth/{sub} = { uid, email }.
// The .web audience is reserved for a future Services ID (Apple on the website).
//
// Token revocation (App Store rule 5.1.1(v)): on every Apple sign-in the app
// also sends the one-time authorization code. We exchange it for a refresh
// token (stored server-only in /appleAuth/{sub}/refreshToken) and revoke it
// when the account is deleted. The client secret is a short-lived ES256 JWT
// signed with the Sign in with Apple key (.p8) held in Secret Manager.
// ---------------------------------------------------------------------------
const { createRemoteJWKSet, jwtVerify, SignJWT, importPKCS8 } = require('jose');
const APPLE_AUDIENCES = ['com.mingya45s.app', 'com.mingya45s.app.web'];
const APPLE_TEAM_ID = '92WKUSU45A';
const APPLE_KEY_ID = '8UAC39AW2W';
const APPLE_SIWA_KEY = defineSecret('APPLE_SIWA_KEY');
const appleKeys = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));
const APPLE_OPTS = { region: 'us-central1', secrets: [APPLE_SIWA_KEY] };
// Apple subjects look like 001185.0546...0121; RTDB keys can't contain '.',
// so store them with ',' (never present in an Apple subject) instead.
const appleKey = (sub) => String(sub).replace(/\./g, ',');

async function verifyAppleToken(idToken) {
  if (!idToken || typeof idToken !== 'string') {
    throw new HttpsError('invalid-argument', 'idToken required');
  }
  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, appleKeys, {
      issuer: 'https://appleid.apple.com',
      audience: APPLE_AUDIENCES,
    }));
  } catch (e) {
    throw new HttpsError('unauthenticated', 'Invalid Apple sign-in.');
  }
  if (!payload || !payload.sub) {
    throw new HttpsError('unauthenticated', 'Invalid Apple sign-in.');
  }
  const verified = payload.email_verified === true || payload.email_verified === 'true';
  const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
  return {
    sub: payload.sub,
    aud: String(aud || APPLE_AUDIENCES[0]),
    email: verified ? String(payload.email || '').toLowerCase() : '',
  };
}

async function appleClientSecret(clientId) {
  const key = await importPKCS8(APPLE_SIWA_KEY.value(), 'ES256');
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: APPLE_KEY_ID })
    .setIssuer(APPLE_TEAM_ID)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .setAudience('https://appleid.apple.com')
    .setSubject(clientId)
    .sign(key);
}

async function applePost(path, clientId, fields) {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: await appleClientSecret(clientId),
    ...fields,
  });
  const res = await fetch('https://appleid.apple.com' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error('Apple ' + path + ' ' + res.status + ' ' + text.slice(0, 200));
  return text ? JSON.parse(text) : {};
}

// Exchange a one-time authorization code for a refresh token.
async function appleExchangeCode(code, clientId) {
  const r = await applePost('/auth/token', clientId, { grant_type: 'authorization_code', code });
  return r.refresh_token || null;
}

async function appleRevoke(refreshToken, clientId) {
  await applePost('/auth/revoke', clientId, { token: refreshToken, token_type_hint: 'refresh_token' });
}

// Best effort: never block a sign-in because the exchange failed (for example
// an expired code); the account then just has no stored token to revoke.
async function saveAppleRefresh(a, code) {
  if (!code || typeof code !== 'string') return;
  try {
    const refreshToken = await appleExchangeCode(code, a.aud);
    if (refreshToken) {
      await admin.database().ref('appleAuth/' + appleKey(a.sub)).update({ refreshToken, clientId: a.aud });
    }
  } catch (e) {
    console.warn('Apple code exchange failed:', e.message);
  }
}

exports.appleLogin = onCall(APPLE_OPTS, async (req) => {
  const a = await verifyAppleToken(req.data && req.data.idToken);
  const rec = (await admin.database().ref('appleAuth/' + appleKey(a.sub)).get()).val();
  if (rec && rec.uid) {
    if (a.email) {
      admin.database().ref('users/' + rec.uid + '/appleEmail').set(a.email).catch(() => {});
    }
    await saveAppleRefresh(a, req.data && req.data.code);
    return { ok: true, uid: rec.uid, needsUsername: false };
  }
  return { ok: true, uid: null, needsUsername: true, email: a.email };
});

exports.appleCreateAccount = onCall(APPLE_OPTS, async (req) => {
  const a = await verifyAppleToken(req.data && req.data.idToken);
  const username = String((req.data && req.data.username) || '').trim();
  const avatar = String((req.data && req.data.avatar) || '').slice(0, 16);
  if (!username || username.length > 20 || /[.#$\[\]\/]/.test(username)) {
    throw new HttpsError('invalid-argument', 'Invalid username.');
  }
  const u = username.toLowerCase();
  const db = admin.database();

  const existing = (await db.ref('appleAuth/' + appleKey(a.sub)).get()).val();
  if (existing && existing.uid) {
    return { ok: true, uid: existing.uid, username: null };
  }
  if ((await db.ref('auth/' + u).get()).exists()) {
    throw new HttpsError('already-exists', 'That username is taken.');
  }
  const uid = 'user_' + crypto.randomBytes(8).toString('hex').slice(0, 12);
  const claim = await db.ref('usernames/' + u).transaction((cur) => (cur === null ? uid : undefined));
  if (!claim.committed) {
    const owner = claim.snapshot.val();
    const ownerExists = owner && (await db.ref('users/' + owner).get()).exists();
    if (ownerExists) throw new HttpsError('already-exists', 'That username is taken.');
    await db.ref('usernames/' + u).set(uid);
  }

  const now = Date.now();
  await db.ref('users/' + uid).set({
    username: u,
    avatar,
    email: a.email || null,
    emailPromptShown: true,
    createdAt: now,
    lastLogin: now,
    currentGame: null,
    appleLinked: true,
    appleEmail: a.email || null,
    stats: {
      gamesPlayed: 0, gamesPlayedVsAI: 0, gamesPlayedVsHumans: 0,
      wins: 0, winsVsAI: 0, winsVsHumans: 0,
      winPercentage: 0, currentStreak: 0, streakType: 'W',
    },
  });
  await db.ref('appleAuth/' + appleKey(a.sub)).set({ uid, email: a.email || null });
  await saveAppleRefresh(a, req.data && req.data.code);
  await db.ref('loggingEnabled/' + u).set(true);
  return { ok: true, uid, username: u };
});

// Existing PIN player links their Apple identity (must prove the PIN).
exports.appleLink = onCall(APPLE_OPTS, async (req) => {
  const a = await verifyAppleToken(req.data && req.data.idToken);
  const username = req.data && req.data.username;
  const pin = req.data && req.data.pin;
  if (!username || pin === undefined || pin === null || pin === '') {
    throw new HttpsError('invalid-argument', 'username and pin required');
  }
  const u = String(username).toLowerCase().trim();
  const db = admin.database();
  const { ref, rec, now } = await checkThrottle(u);
  const stored = (await db.ref('auth/' + u + '/pinHash').get()).val();
  if (!stored || hashPin(username, pin) !== stored) {
    await recordFail(ref, rec, now);
    throw new HttpsError('permission-denied', 'Invalid username or PIN.');
  }
  await ref.remove();
  const uid = (await db.ref('auth/' + u + '/uid').get()).val();
  if (!uid) throw new HttpsError('failed-precondition', 'Account has no uid.');
  const taken = (await db.ref('appleAuth/' + appleKey(a.sub)).get()).val();
  if (taken && taken.uid && taken.uid !== uid) {
    throw new HttpsError('already-exists', 'That Apple account is already linked to another player.');
  }
  await db.ref('appleAuth/' + appleKey(a.sub)).set({ uid, email: a.email || null });
  await saveAppleRefresh(a, req.data && req.data.code);
  const updates = { appleLinked: true, appleEmail: a.email || null };
  const hasEmail = (await db.ref('users/' + uid + '/email').get()).val();
  if (!hasEmail && a.email) updates.email = a.email;
  await db.ref('users/' + uid).update(updates);
  return { ok: true, uid };
});


// ---------------------------------------------------------------------------
// In-app account deletion (required by Google Play and the App Store).
// The caller proves who they are with username+PIN, a Google ID token, or an
// Apple identity token. We then erase every server record tied to the account.
// ---------------------------------------------------------------------------
// Every identity record ({googleAuth|appleAuth}/{key}) that points at this uid.
// Reads the whole node and filters here instead of orderByChild('uid'), because
// the database rules have no ".indexOn": "uid" for these paths and the indexed
// query is rejected. These nodes hold one small record per linked player.
async function identityLinksFor(db, node, uid) {
  const snap = await db.ref(node).get();
  const out = [];
  snap.forEach((c) => { const r = c.val() || {}; if (r.uid === uid) out.push({ key: c.key, rec: r }); });
  return out;
}

async function removeIdentityLinks(db, node, uid) {
  const links = await identityLinksFor(db, node, uid);
  await Promise.all(links.map((l) => db.ref(node + '/' + l.key).remove()));
}

// Revoke every stored Apple refresh token for this uid, plus a fresh
// authorization code if the player confirmed the deletion with Apple.
// Best effort: a revoke failure is logged but never blocks the deletion.
async function revokeAppleForUid(db, uid, fresh) {
  const jobs = [];
  const links = await identityLinksFor(db, 'appleAuth', uid);
  links.forEach(({ rec: r }) => {
    if (r.refreshToken) {
      jobs.push(appleRevoke(r.refreshToken, r.clientId || APPLE_AUDIENCES[0])
        .catch((e) => console.warn('Apple revoke (stored) failed:', e.message)));
    }
  });
  if (fresh && fresh.code) {
    jobs.push(appleExchangeCode(fresh.code, fresh.aud)
      .then((t) => (t ? appleRevoke(t, fresh.aud) : null))
      .catch((e) => console.warn('Apple revoke (fresh code) failed:', e.message)));
  }
  await Promise.all(jobs);
}

exports.deleteAccount = onCall(APPLE_OPTS, async (req) => {
  const d = req.data || {};
  const db = admin.database();
  let uid = null;
  let freshApple = null;

  if (d.idToken) {
    const g = await verifyGoogleToken(d.idToken);
    const rec = (await db.ref('googleAuth/' + g.sub).get()).val();
    uid = rec && rec.uid;
  } else if (d.appleToken) {
    const a = await verifyAppleToken(d.appleToken);
    const rec = (await db.ref('appleAuth/' + appleKey(a.sub)).get()).val();
    uid = rec && rec.uid;
    if (typeof d.appleCode === 'string' && d.appleCode) freshApple = { code: d.appleCode, aud: a.aud };
  } else if (d.username && d.pin !== undefined && d.pin !== null && d.pin !== '') {
    const u0 = String(d.username).toLowerCase().trim();
    const { ref, rec, now } = await checkThrottle(u0);
    const stored = (await db.ref('auth/' + u0 + '/pinHash').get()).val();
    if (!stored || hashPin(d.username, d.pin) !== stored) {
      await recordFail(ref, rec, now);
      throw new HttpsError('permission-denied', 'Invalid username or PIN.');
    }
    await ref.remove();
    uid = (await db.ref('auth/' + u0 + '/uid').get()).val();
  } else {
    throw new HttpsError('invalid-argument', 'Credentials required.');
  }
  if (!uid) throw new HttpsError('not-found', 'Account not found.');

  const user = (await db.ref('users/' + uid).get()).val() || {};
  const u = String(user.username || '').toLowerCase();

  await revokeAppleForUid(db, uid, freshApple);
  await removeIdentityLinks(db, 'googleAuth', uid);
  await removeIdentityLinks(db, 'appleAuth', uid);
  if (u) {
    const authUid = (await db.ref('auth/' + u + '/uid').get()).val();
    if (authUid === uid) await db.ref('auth/' + u).remove();
    const idx = (await db.ref('usernames/' + u).get()).val();
    if (idx === uid) await db.ref('usernames/' + u).remove();
    await db.ref('loggingEnabled/' + u).remove();
    await db.ref('discardLog/' + u).remove();
    await db.ref('authThrottle/' + u).remove();
  }
  await db.ref('users/' + uid).remove();
  return { ok: true };
});
