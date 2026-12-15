// Stamp the asset cache-busting hash into public/index.html.
// Runs after tsc as part of `npm run build`.
const fs = require('fs');
const cp = require('child_process');

const hash = cp.execSync('git rev-parse --short HEAD 2>/dev/null || echo dev').toString().trim();
const file = 'public/index.html';
const before = fs.readFileSync(file, 'utf8');
// Replace whatever is there now — the previous stamp included — not just a
// placeholder, so every build re-stamps instead of only the first one.
const assetUrl = /(\/(?:css\/style\.css|js\/app\.js)\?v=)[^"]*/g;
const matches = before.match(assetUrl);
if (!matches) {
  console.error('[build] WARNING: no asset URLs found to stamp in public/index.html');
  process.exit(1);
}
const after = before.replace(assetUrl, `$1${hash}`);
fs.writeFileSync(file, after);
console.log(`[build] stamped ${matches.length} asset URLs with ${hash}`);
