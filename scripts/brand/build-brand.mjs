// Regenerates every file in web/brand/ from geometry.mjs. Raster output needs Chrome or Edge; the font
// tooling is installed in a scratch folder so the project's own dependencies stay untouched:
//   npm install --prefix .tmp/brand-deps --ignore-scripts --save-exact opentype.js@2.0.0 @fontsource/montserrat@5.3.0
//   node scripts/brand/build-brand.mjs [--deps .tmp/brand-deps] [--chrome <path>]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CAPSULE, iconSvg, lockupSvg, socialSvg } from './geometry.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const deps = resolve(opt('deps', process.env.BRAND_DEPS ?? join(root, '.tmp/brand-deps')));
const out = join(root, 'web/brand');
const chrome = [
  opt('chrome', process.env.BRAND_CHROME),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean).find(existsSync);
if (!chrome) throw new Error('No Chrome or Edge found; pass --chrome <path>');

const opentype = await import(pathToFileURL(join(deps, 'node_modules/opentype.js/dist/opentype.mjs')).href);
const bytes = readFileSync(join(deps, 'node_modules/@fontsource/montserrat/files/montserrat-latin-700-normal.woff'));
const font = opentype.parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));

const work = mkdtempSync(join(tmpdir(), 'brand-'));

// Screenshot an SVG at exactly width x height with a transparent page; fail loudly on any size drift.
function render(svg, width, height, name) {
  const source = join(work, name + '.svg'), target = join(work, name + '.png');
  writeFileSync(source, svg);
  execFileSync(chrome, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--default-background-color=00000000',
    '--user-data-dir=' + join(work, 'profile'), `--window-size=${width},${height}`,
    '--screenshot=' + target, pathToFileURL(source).href,
  ], { stdio: 'pipe', timeout: 90000 });
  const png = readFileSync(target);
  const got = [png.readUInt32BE(16), png.readUInt32BE(20)];
  if (got[0] !== width || got[1] !== height) throw new Error(`${name}: expected ${width}x${height}, got ${got.join('x')}`);
  return png;
}

// ICO container holding PNG frames (supported by every current browser and Windows).
function ico(frames) {
  const head = Buffer.alloc(6 + frames.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(frames.length, 4);
  let offset = head.length;
  frames.forEach(({ size, png }, i) => {
    const o = 6 + i * 16;
    head[o] = size; head[o + 1] = size;
    head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(png.length, o + 8); head.writeUInt32LE(offset, o + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...frames.map((f) => f.png)]);
}

const tight = [40, 41, 430, 430]; // square crop around the mark for favicons and mark.svg
const files = new Map();
try {
  files.set('mark.svg', iconSvg({ view: tight }));
  files.set('mark-mono.svg', iconSvg({ view: tight, mono: true }));
  files.set('lockup.svg', lockupSvg(font));
  files.set('lockup-dark.svg', lockupSvg(font, { theme: 'dark' }));
  files.set('lockup-bar.svg', lockupSvg(font, { variant: 'bar' }));
  files.set('lockup-bar-dark.svg', lockupSvg(font, { theme: 'dark', variant: 'bar' }));
  files.set('icon-512.png', render(iconSvg({ px: 512 }), 512, 512, 'icon-512'));
  // iOS fills transparent pixels with black, so the home-screen icon is an opaque white tile.
  files.set('icon-180.png', render(iconSvg({ px: 180, bg: '#ffffff', k: 0.8 }), 180, 180, 'icon-180'));
  const frames = [16, 32, 48].map((size) => ({ size, png: render(iconSvg({ px: size, view: tight }), size, size, 'favicon-' + size) }));
  files.set('icon-32.png', frames[1].png);
  files.set('favicon.ico', ico(frames));
  files.set('lockup.png', render(lockupSvg(font), CAPSULE.w, CAPSULE.h, 'lockup'));
  files.set('social-preview.png', render(socialSvg(font), 1280, 640, 'social'));
  mkdirSync(out, { recursive: true });
  for (const [name, data] of files) writeFileSync(join(out, name), data);
  for (const [name, data] of files) console.log(name.padEnd(22), String(data.length).padStart(8), 'bytes');
} finally {
  rmSync(work, { recursive: true, force: true });
}
