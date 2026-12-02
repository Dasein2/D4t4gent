// D4t4gent brand geometry. The D mark is drawn here as vector paths; the wordmark is Montserrat Bold
// (SIL OFL 1.1) converted to outlines by the caller, so no output depends on an installed font.
// Everything in web/brand/ is generated from this file by build-brand.mjs.

export const MARK = { x: 50, y: 88, w: 410, h: 336 }; // bounds of the mark on its 512 grid
export const CAPSULE = { w: 1385, h: 281 };
const SLOPE = 0.47; // horizontal run per unit of rise for the slanted cut and the bar

const num = (n) => String(Math.round(n * 10) / 10);
const pt = (p) => `${num(p[0])} ${num(p[1])}`;
const unit = (a, b) => { const l = Math.hypot(b[0] - a[0], b[1] - a[1]); return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; };

// Polygon whose corners are rounded with quadratic curves of radius r.
function roundedPolygon(points, r) {
  return points.map((p, i) => {
    const a = unit(p, points[(i + points.length - 1) % points.length]);
    const b = unit(p, points[(i + 1) % points.length]);
    return `${i ? 'L' : 'M'}${pt([p[0] + a[0] * r, p[1] + a[1] * r])}Q${pt(p)} ${pt([p[0] + b[0] * r, p[1] + b[1] * r])}`;
  }).join('') + 'Z';
}

const RISE = 424 - 242;
const BAR = roundedPolygon([[50, 424], [150, 424], [150 + RISE * SLOPE, 242], [50 + RISE * SLOPE, 242]], 14);
// Top bar and bowl of the D as one outline; the bowl's lower end is cut on the same slant as the bar.
const BOWL = 'M107 88H292A168 168 0 0 1 292 424H212Q200 424 205.1 413.1L232.4 355.1Q236.7 346 246.7 346H292A90 90 0 0 0 292 166H107Q93 166 93 152V102Q93 88 107 88Z';

export const PALETTES = {
  light: { mark: ['#2a7bff', '#1f56e8', '#1424b4'], four: ['#2f86ff', '#1458f0'], ink: '#0a1140', capsule: '#fbfcff', edge: '#dde4f6', rule: '#c9d1e6' },
  dark: { mark: ['#5aa0ff', '#3f74f2', '#2b3fd8'], four: ['#7ab3ff', '#4f86ff'], ink: '#eef3ff', capsule: '#111827', edge: '#263244', rule: '#3b4b63' },
};
const MONO = '#0b1220';

const stops = (cs) => cs.map((c, i) => `<stop offset='${i / (cs.length - 1)}' stop-color='${c}'/>`).join('');
const gradients = (p, id) => `<linearGradient id='${id}-m' gradientUnits='userSpaceOnUse' x1='255' y1='88' x2='150' y2='424'>${stops(p.mark)}</linearGradient><linearGradient id='${id}-a' x1='0' y1='0' x2='0' y2='1'>${stops(p.four)}</linearGradient>`;
const markShape = (fill) => `<g fill='${fill}'><path d='${BOWL}'/><path d='${BAR}'/></g>`;

function wrap(w, h, view, defs, body) {
  return `<svg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}' viewBox='${view}'><title>D4t4gent</title><desc>D4t4gent brand artwork. Wordmark outlines derive from Montserrat Bold (SIL OFL 1.1).</desc><defs>${defs}</defs>${body}</svg>\n`;
}

// The mark alone. `view` crops the 512 grid; `bg` + `k` give an opaque tile with the mark scaled to k.
export function iconSvg({ theme = 'light', px = 512, view = [0, 0, 512, 512], bg, k = 1, mono = false } = {}) {
  const p = PALETTES[theme];
  const move = k === 1 ? '' : ` transform='translate(${num(256 - 255 * k)} ${num(256 - 256 * k)}) scale(${k})'`;
  const ground = bg ? `<rect x='${view[0]}' y='${view[1]}' width='${view[2]}' height='${view[3]}' fill='${bg}'/>` : '';
  return wrap(px, px, view.join(' '), mono ? '' : gradients(p, 'm'), `${ground}<g${move}>${markShape(mono ? MONO : 'url(#m-m)')}</g>`);
}

// "D4t4gent" as outlines, one path per letter so the two 4s can carry their own gradient.
function wordmark(font, size) {
  const scale = size / font.unitsPerEm, glyphs = [];
  let x = 0, prev = null;
  for (const ch of 'D4t4gent') {
    const glyph = font.charToGlyph(ch);
    if (prev) { try { x += (font.getKerningValue(prev, glyph) || 0) * scale; } catch { /* no kerning table */ } }
    const path = font.getPath(ch, x, 0, size);
    glyphs.push({ ch, d: path.toPathData(2), box: path.getBoundingBox() });
    x += glyph.advanceWidth * scale;
    prev = glyph;
  }
  const box = { x1: Math.min(...glyphs.map((g) => g.box.x1)), x2: Math.max(...glyphs.map((g) => g.box.x2)) };
  return { glyphs, box, cap: -glyphs[0].box.y1 };
}

// variant 'capsule': mark | rule | wordmark inside one pill. variant 'bar': no pill or rule, larger type, for the header.
function lockupParts(font, { theme, variant }) {
  const p = PALETTES[theme], capsule = variant === 'capsule', w = wordmark(font, 150);
  const wordW = w.box.x2 - w.box.x1, markH = capsule ? 150 : Math.round(w.cap * 1.45);
  const s = markH / MARK.h, markW = MARK.w * s, gap = capsule ? 64 : Math.round(w.cap * 0.4), rule = capsule ? 2.5 : 0;
  const lead = markW + gap + (capsule ? rule + gap : 0), content = lead + wordW;
  const W = capsule ? CAPSULE.w : Math.ceil(content + 20), H = capsule ? CAPSULE.h : 184;
  const cy = H / 2, x0 = (W - content) / 2;
  const glyphs = w.glyphs.map((g) => `<path d='${g.d}' fill='${g.ch === '4' ? 'url(#l-a)' : p.ink}'/>`).join('');
  const body =
    (capsule ? `<rect x='2' y='2' width='${W - 4}' height='${H - 4}' rx='${(H - 4) / 2}' fill='${p.capsule}' stroke='${p.edge}' stroke-width='2'/>` : '') +
    `<g transform='translate(${num(x0 - MARK.x * s)} ${num(cy - (MARK.y + MARK.h / 2) * s)}) scale(${s.toFixed(4)})'>${markShape('url(#l-m)')}</g>` +
    (capsule ? `<rect x='${num(x0 + markW + gap)}' y='${num(cy - 65)}' width='${rule}' height='130' rx='1.25' fill='${p.rule}'/>` : '') +
    `<g transform='translate(${num(x0 + lead - w.box.x1)} ${num(cy + w.cap / 2)})'>${glyphs}</g>`;
  return { W, H, defs: gradients(p, 'l'), body };
}

export function lockupSvg(font, options = {}) {
  const l = lockupParts(font, { theme: 'light', variant: 'capsule', ...options });
  return wrap(l.W, l.H, `0 0 ${l.W} ${l.H}`, l.defs, l.body);
}

// 1280x640 GitHub social preview: the capsule lockup centred on a soft background.
export function socialSvg(font) {
  const l = lockupParts(font, { theme: 'light', variant: 'capsule' }), k = 1000 / l.W;
  const body = `<rect width='1280' height='640' fill='url(#bg)'/><g transform='translate(${num((1280 - l.W * k) / 2)} ${num((640 - l.H * k) / 2)}) scale(${k.toFixed(4)})'>${l.body}</g>`;
  const bg = `<linearGradient id='bg' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#f7f9ff'/><stop offset='1' stop-color='#e6edfc'/></linearGradient>`;
  return wrap(1280, 640, '0 0 1280 640', l.defs + bg, body);
}
