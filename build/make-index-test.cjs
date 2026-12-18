// index-test.html = app.src.html (in-browser Babel) + the landing-page gate with a login-screen PREVIEW switch.
// Usage: node build/make-index-test.cjs
// The preview switch (?preview=ios|android[&step=pin|gate|new]) exists ONLY in index-test.html.
// The production gate in index.html must not include it.
const fs = require('fs');
const path = require('path');
const repo = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(repo, 'app.src.html'), 'utf8').replace(/\r\n/g, '\n');
const gate = `<meta charset="UTF-8">
  <!-- TEST gate (see build/make-index-test.cjs). The iOS and Android apps load the game; everyone else is sent to landing.html.
       App markers: window.Android45s (Android app v6+), webkit.messageHandlers.Apple45s or a UA containing 45s-ios (iOS app).
       ?preview=ios|android[&step=pin|gate|new] shows the app login screens in a normal browser (sign-in turned off). Fails open. -->
  <script>(function(){try{var q=location.search||"";var pv=(q.match(/[?&]preview=(android|ios)(?:&|$)/)||[])[1];if(pv){window.__45sPreview=pv;window.__45sPreviewStep=(q.match(/[?&]step=(pin|gate|new)(?:&|$)/)||[])[1]||"";return;}var ua=navigator.userAgent||"";var inApp=!!window.Android45s||!!(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.Apple45s)||ua.indexOf("45s-ios")!==-1;if(!inApp){location.replace("landing.html");}}catch(e){}})();</script>
  <noscript><meta http-equiv="refresh" content="0;url=landing.html"></noscript>`;
if (src.split('<meta charset="UTF-8">').length !== 2) throw new Error('expected exactly one charset meta');
fs.writeFileSync(path.join(repo, 'index-test.html'), src.replace('<meta charset="UTF-8">', () => gate));
console.log('wrote index-test.html');
