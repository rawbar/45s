// index-test.html = app.src.html (in-browser Babel) with the landing gate swapped for a PREVIEW-enabled gate.
// Usage: node build/make-index-test.cjs
// ?preview=ios|android[&step=pin|gate|new] shows the app login screens in a normal browser (sign-in turned off).
// The preview switch exists ONLY in index-test.html. The production gate in app.src.html (and so index.html) has none.
const fs = require('fs');
const path = require('path');
const repo = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(repo, 'app.src.html'), 'utf8').replace(/\r\n/g, '\n');
const START = '<!-- landing gate start -->', END = '<!-- landing gate end -->';
const i = src.indexOf(START), j = src.indexOf(END);
if (i < 0 || j < i) throw new Error('landing gate markers not found in app.src.html');
const gate = `${START}
  <!-- TEST gate (see build/make-index-test.cjs): same as production plus ?preview=ios|android[&step=pin|gate|new]. -->
  <script>(function(){try{var q=location.search||"";var pv=(q.match(/[?&]preview=(android|ios)(?:&|$)/)||[])[1];if(pv){window.__45sPreview=pv;window.__45sPreviewStep=(q.match(/[?&]step=(pin|gate|new)(?:&|$)/)||[])[1]||"";return;}var ua=navigator.userAgent||"";var inApp=!!window.Android45s||!!(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.Apple45s)||ua.indexOf("45s-ios")!==-1;if(!inApp){location.replace("landing.html");}}catch(e){}})();</script>
  <noscript><meta http-equiv="refresh" content="0;url=landing.html"></noscript>
  ${END}`;
fs.writeFileSync(path.join(repo, 'index-test.html'), src.slice(0, i) + gate + src.slice(j + END.length));
console.log('wrote index-test.html');
