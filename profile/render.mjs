// Draws every profile card (light + dark) into profile/cards/ and writes README.md + preview.html.
// `node profile/render.mjs --compare` instead renders a few cards in every palette to .compare/.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import subsetFont from 'subset-font';
import * as simpleIcons from 'simple-icons';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (...a) => path.join(ROOT, ...a);

// ---------------------------------------------------------------- theme
// Neutral surfaces match the existing profile cards (light grey / slate); only the squares take the palette.
const SURFACES = {
  light: { bg: '#F8F9FB', border: '#DCE0E5', text: '#17191F', muted: '#626B76', surface: '#FFFFFF', other: '#C2C8D0', sweep: 0.65 },
  dark: { bg: '#0F141A', border: '#252D38', text: '#E6EDF3', muted: '#8B95A3', surface: '#151C24', other: '#3A4350', sweep: 0.4 },
};
// Squares from empty to full, plus `hot` for highlights (name, HEAD, longest streak).
const PALETTES = {
  blue: {
    light: { ramp: ['#E9EDF2', '#C4DAF6', '#7DB0F0', '#1F7AE6', '#14509E'], hot: '#0A6CDB' },
    dark: { ramp: ['#161D27', '#0D3766', '#1659AE', '#2F81F7', '#7DB9FF'], hot: '#58A6FF' },
  },
  green: {
    light: { ramp: ['#EBEDF0', '#9BE9A8', '#40C463', '#30A14E', '#216E39'], hot: '#1F883D' },
    dark: { ramp: ['#161B22', '#0E4429', '#006D32', '#26A641', '#39D353'], hot: '#3FB950' },
  },
  teal: {
    light: { ramp: ['#E8EEEF', '#B2E3DC', '#5CC3B5', '#14958A', '#0B5F5A'], hot: '#0E8178' },
    dark: { ramp: ['#141B1D', '#0B3B38', '#0F6B63', '#19A396', '#5EEAD4'], hot: '#2DD4BF' },
  },
  violet: {
    light: { ramp: ['#EEECF4', '#D6C8F5', '#A98BEB', '#7C3AED', '#4C1D95'], hot: '#6D28D9' },
    dark: { ramp: ['#17151F', '#3B2470', '#5B34B0', '#8B5CF6', '#C4B5FD'], hot: '#A78BFA' },
  },
};
function makeThemes(palette) {
  const p = PALETTES[palette] ?? PALETTES.blue;
  const out = {};
  for (const name of ['light', 'dark']) {
    const s = SURFACES[name];
    const { ramp, hot } = p[name];
    out[name] = { name, ...s, ramp, hot, langs: [ramp[4], ramp[3], ramp[2], ramp[1], s.muted, s.other] };
  }
  return out;
}

// ---------------------------------------------------------------- helpers
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const r2 = (n) => Math.round(n * 100) / 100;
const trunc = (s, n) => (s.length > n ? s.slice(0, Math.max(1, n - 1)) + '…' : s);
const CHAR_W = 0.6; // JetBrains Mono advance width per font-size
// Hangul and other CJK come from Nanum Gothic Coding, where they are full width.
const isWide = (ch) => { const c = ch.codePointAt(0); return c >= 0x1100 && !(c >= 0x2000 && c <= 0x206f); };
const textW = (s, size) => [...s].reduce((w, ch) => w + (isWide(ch) ? 1 : CHAR_W), 0) * size;
// Cut a string so it fits in maxW pixels, adding an ellipsis if it had to be cut.
function fit(s, size, maxW) {
  if (textW(s, size) <= maxW) return s;
  const chars = [...s];
  while (chars.length > 1 && textW(chars.join('') + '…', size) > maxW) chars.pop();
  return chars.join('') + '…';
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = (iso) => { const d = new Date(iso + 'T00:00:00Z'); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`; };
const fmtNum = (n) => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));

function rng(seed) {
  let h = 2166136261;
  for (const ch of seed) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hex2rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const rgb2hex = (a) => '#' + a.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
function shades7(ramp) {
  const out = [];
  for (let i = 0; i < 7; i++) {
    const t = (i / 6) * (ramp.length - 1);
    const k = Math.min(Math.floor(t), ramp.length - 2);
    const f = t - k;
    const a = hex2rgb(ramp[k]);
    const b = hex2rgb(ramp[k + 1]);
    out.push(rgb2hex(a.map((v, j) => v + (b[j] - v) * f)));
  }
  return out;
}

// ---------------------------------------------------------------- fonts
const FONT_DIR = P('node_modules/@fontsource/jetbrains-mono/files');
const FONTS = {
  400: await fs.readFile(path.join(FONT_DIR, 'jetbrains-mono-latin-400-normal.woff2')),
  700: await fs.readFile(path.join(FONT_DIR, 'jetbrains-mono-latin-700-normal.woff2')),
};
// Nanum Gothic Coding ships as ~90 slices per weight, each covering a unicode range.
const KR_DIR = P('node_modules/@fontsource/nanum-gothic-coding');
const KR_SLICES = Object.entries(JSON.parse(await fs.readFile(path.join(KR_DIR, 'unicode.json'), 'utf8'))).map(([key, ranges]) => ({
  id: key.replace(/[[\]]/g, ''),
  ranges: ranges.split(',').map((r) => {
    const [a, b] = r.replace('U+', '').split('-').map((h) => parseInt(h, 16));
    return [a, b ?? a];
  }),
}));
const krSliceFor = (ch) => {
  const c = ch.codePointAt(0);
  return KR_SLICES.find((s) => s.ranges.some(([a, b]) => c >= a && c <= b));
};
async function krFontFaces(chars, weight) {
  const bySlice = new Map();
  for (const ch of chars) {
    if (!isWide(ch)) continue;
    const slice = krSliceFor(ch);
    if (!slice) continue;
    bySlice.set(slice.id, (bySlice.get(slice.id) ?? '') + ch);
  }
  const faces = [];
  for (const [id, text] of bySlice) {
    const src = await fs.readFile(path.join(KR_DIR, 'files', `nanum-gothic-coding-${id}-${weight}-normal.woff2`));
    const buf = await subsetFont(src, text, { targetFormat: 'woff2' });
    const range = [...text].map((ch) => 'U+' + ch.codePointAt(0).toString(16)).join(',');
    faces.push(`@font-face{font-family:'NGC';font-weight:${weight};unicode-range:${range};src:url(data:font/woff2;base64,${buf.toString('base64')}) format('woff2')}`);
  }
  return faces;
}

// ---------------------------------------------------------------- icons
function findIcon(slug) {
  if (!slug) return null;
  const key = 'si' + slug[0].toUpperCase() + slug.slice(1).toLowerCase();
  return simpleIcons[key] ?? null;
}
// Simple line icons for anything simple-icons doesn't have (24x24 grid).
const LINE_ICONS = {
  linkedin: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 10.5V16M8 7.6v.01M12 16v-5.5M12 13c0-1.6 1-2.5 2.3-2.5s2.2.9 2.2 2.5v3"/>',
  email: '<rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M3.8 7.2 12 13l8.2-5.8"/>',
  codex: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7.5 9.5 3 2.5-3 2.5M12.5 15h4"/>',
  code: '<rect x="3" y="3" width="18" height="18" rx="4"/><path d="m10 9-3 3 3 3M14 9l3 3-3 3"/>',
};
function icon(slug, x, y, size, color) {
  const si = findIcon(slug);
  const tf = `translate(${r2(x)} ${r2(y)}) scale(${r2(size / 24)})`;
  if (si) return `<path transform="${tf}" d="${si.path}" fill="${color}"/>`;
  const body = LINE_ICONS[slug] ?? LINE_ICONS.code;
  return `<g transform="${tf}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</g>`;
}

// ---------------------------------------------------------------- 5x7 pixel font
const PIXEL = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '10001', '11001', '10101', '10011', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  _: ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

// ---------------------------------------------------------------- animation + card
// Every animated element runs the same loop: hidden -> builds at its own start time ->
// holds -> everything clears together at 92-96% -> loop. Its un-animated style is the
// finished card, which is also what prefers-reduced-motion shows.
const KINDS = {
  pop: { from: 'opacity:0;transform:scale(.25)', to: 'opacity:1;transform:scale(1)', len: 0.4 },
  fade: { from: 'opacity:0', to: 'opacity:1', len: 0.5 },
  rise: { from: 'opacity:0;transform:translateY(10px)', to: 'opacity:1;transform:translateY(0)', len: 0.5 },
  drop: { from: 'opacity:0;transform:translateY(-70px)', to: 'opacity:1;transform:translateY(0)', len: 0.45 },
  flip: { from: 'opacity:0;transform:scaleX(0)', to: 'opacity:1;transform:scaleX(1)', len: 0.5 },
  draw: { from: 'stroke-dashoffset:1', to: 'stroke-dashoffset:0', len: 1 },
};

class Card {
  constructor(id, w, h, th, label, dur = 12) {
    Object.assign(this, { id, w, h, th, label, dur });
    this.kf = new Map();
    this.css = [];
    this.glyphs = { 400: new Set(), 700: new Set() };
  }

  a(kind, start, len) {
    const k = KINDS[kind];
    len = len ?? k.len;
    start = Math.max(0, Math.min(start, this.dur * 0.88 - len));
    start = Math.round(start * 20) / 20;
    const name = `${kind}${Math.round(start * 100)}_${Math.round(len * 100)}`;
    if (!this.kf.has(name)) {
      const s = r2((start / this.dur) * 100);
      const e = r2(((start + len) / this.dur) * 100);
      this.kf.set(name, `@keyframes ${name}{0%,${s}%{${k.from}}${e}%,92%{${k.to}}96%,100%{${k.from}}}.${name}{animation-name:${name}}`);
    }
    return `a ${name}`;
  }

  text(x, y, str, o = {}) {
    const size = o.size ?? 16;
    const weight = o.weight ?? 400;
    for (const ch of str) this.glyphs[weight].add(ch);
    const at = [`x="${r2(x)}"`, `y="${r2(y)}"`, `font-size="${size}"`];
    if (weight !== 400) at.push(`font-weight="${weight}"`);
    at.push(`fill="${o.fill ?? this.th.text}"`);
    if (o.anchor) at.push(`text-anchor="${o.anchor}"`);
    if (o.cls) at.push(`class="${o.cls}"`);
    return `<text ${at.join(' ')}>${esc(str)}</text>`;
  }

  frame(title, { sample = false, bar = true } = {}) {
    const { w, h, th } = this;
    let s = `<rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="16" fill="${th.bg}" stroke="${th.border}" stroke-width="2"/>`;
    if (bar) {
      [th.ramp[2], th.ramp[3], th.ramp[4]].forEach((c, i) => {
        s += `<rect x="${28 + i * 18}" y="23" width="12" height="12" rx="3" fill="${c}"/>`;
      });
      s += this.text(96, 34, title, { size: 15, fill: th.muted });
    }
    if (sample) {
      const t = 'Sample data';
      const tw = textW(t, 12) + 20;
      s += `<rect x="${r2(w - 26 - tw)}" y="18" width="${r2(tw)}" height="22" rx="6" fill="none" stroke="${th.muted}" stroke-dasharray="3 3"/>`;
      s += this.text(w - 26 - tw / 2, 33, t, { size: 12, fill: th.muted, anchor: 'middle' });
    }
    return s;
  }

  async render(body) {
    const css = [];
    for (const wt of [400, 700]) {
      const chars = [...this.glyphs[wt]].join('');
      if (!chars) continue;
      const latin = [...chars].filter((ch) => !isWide(ch)).join('');
      if (latin) {
        const buf = await subsetFont(FONTS[wt], latin, { targetFormat: 'woff2' });
        css.push(`@font-face{font-family:'JBM';font-weight:${wt};src:url(data:font/woff2;base64,${buf.toString('base64')}) format('woff2')}`);
      }
      css.push(...(await krFontFaces(chars, wt)));
    }
    css.push(`text{font-family:'JBM','NGC',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-ligatures:none}`);
    css.push(`.a{transform-box:fill-box;transform-origin:50% 50%;animation-duration:${this.dur}s;animation-iteration-count:infinite;animation-fill-mode:both;animation-timing-function:cubic-bezier(.2,.8,.2,1)}`);
    css.push(...this.kf.values(), ...this.css);
    css.push('@media (prefers-reduced-motion:reduce){.a,.m{animation:none!important}}');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${this.w}" height="${this.h}" viewBox="0 0 ${this.w} ${this.h}" role="img" aria-label="${esc(this.label)}"><title>${esc(this.label)}</title><style>${css.join('')}</style>${body}</svg>\n`;
  }
}

// ---------------------------------------------------------------- data
async function loadData(cfg) {
  try {
    const d = JSON.parse(await fs.readFile(P('profile/data/github.json'), 'utf8'));
    return { ...d, sample: false };
  } catch {
    return sampleData(cfg);
  }
}

function sampleData(cfg) {
  const rand = rng(cfg.username + ':sample');
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const span = 52 * 7 + today.getUTCDay();
  const start = new Date(today.getTime() - span * 864e5);
  const days = [];
  const streakFrom = Math.floor(span * 0.55);
  for (let i = 0; i <= span; i++) {
    const d = new Date(start.getTime() + i * 864e5);
    const weekend = d.getUTCDay() === 0 || d.getUTCDay() === 6;
    const inStreak = i >= streakFrom && i < streakFrom + 27;
    const active = inStreak || rand() < (weekend ? 0.3 : 0.62);
    const count = active ? 1 + Math.floor(rand() ** 2 * 14) : 0;
    days.push({ date: d.toISOString().slice(0, 10), count });
  }
  // break runs that would beat the planted streak
  let run = 0;
  days.forEach((d, i) => {
    if (i >= streakFrom && i < streakFrom + 27) { run = 0; return; }
    run = d.count ? run + 1 : 0;
    if (run > 18) { d.count = 0; run = 0; }
  });
  for (const d of days) d.level = d.count === 0 ? 0 : d.count <= 2 ? 1 : d.count <= 5 ? 2 : d.count <= 9 ? 3 : 4;
  return {
    sample: true,
    login: cfg.username,
    stats: { commits: 842, prs: 57, issues: 23, stars: 128, repos: 24, followers: 61 },
    languages: [
      { name: 'Python', size: 560 }, { name: 'Jupyter Notebook', size: 220 }, { name: 'TypeScript', size: 90 },
      { name: 'Shell', size: 50 }, { name: 'HTML', size: 40 }, { name: 'CSS', size: 40 },
    ],
    calendar: { total: days.reduce((s, d) => s + d.count, 0), days },
  };
}

function streaks(days) {
  let best = { len: 0, start: -1, end: -1 };
  let cur = 0;
  let curStart = 0;
  days.forEach((d, i) => {
    if (d.count > 0) {
      if (cur === 0) curStart = i;
      cur++;
      if (cur > best.len) best = { len: cur, start: curStart, end: i };
    } else cur = 0;
  });
  let end = days.length - 1;
  if (end >= 0 && days[end].count === 0) end--; // today not done yet: count from yesterday
  let s = end;
  while (s >= 0 && days[s].count > 0) s--;
  return { best, current: { len: end - s, start: s + 1, end } };
}

// ---------------------------------------------------------------- face
const PLACEHOLDER_FACE = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400">
<rect width="400" height="400" fill="#F3EFEA"/>
<path d="M50 400C62 318 128 288 200 288s138 30 150 112Z" fill="#2B2B33"/>
<rect x="172" y="236" width="56" height="64" fill="#D9A78A"/>
<ellipse cx="200" cy="178" rx="80" ry="98" fill="#E9BFA1"/>
<path d="M116 178C104 86 158 56 205 58c52 2 92 34 82 120-14-46-46-66-88-64-40 2-70 22-83 64Z" fill="#2A1C17"/>
<path d="M152 160h32M216 160h32" stroke="#2A1C17" stroke-width="7" stroke-linecap="round"/>
<ellipse cx="170" cy="184" rx="9" ry="6" fill="#2A1C17"/><ellipse cx="230" cy="184" rx="9" ry="6" fill="#2A1C17"/>
<path d="M200 192l-7 30h14" stroke="#B9836A" stroke-width="4" fill="none"/>
<path d="M176 240q24 16 48 0" stroke="#A0524A" stroke-width="6" fill="none" stroke-linecap="round"/>
</svg>`;

async function facePixels(cfg) {
  const N = 40;
  const file = P('profile', cfg.avatar?.file ?? 'avatar.jpg');
  let img;
  let real = true;
  try {
    await fs.access(file);
    img = sharp(file).rotate();
  } catch {
    real = false;
    img = sharp(Buffer.from(PLACEHOLDER_FACE));
  }
  const crop = cfg.avatar?.crop;
  if (crop) img = img.extract({ left: crop.left, top: crop.top, width: crop.width, height: crop.height });
  const position = real && !crop ? sharp.strategy.attention : 'centre';
  const { data } = await img
    .resize(N, N, { fit: 'cover', position })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const px = (x, y) => { const i = (y * N + x) * 3; return [data[i], data[i + 1], data[i + 2]]; };

  // background colour = median of the top row and both sides
  const edge = [];
  for (let i = 0; i < N; i++) edge.push(px(i, 0), px(0, i), px(N - 1, i));
  const med = [0, 1, 2].map((c) => edge.map((p) => p[c]).sort((a, b) => a - b)[Math.floor(edge.length / 2)]);
  const dist = (p) => Math.hypot(p[0] - med[0], p[1] - med[1], p[2] - med[2]);

  // flood fill the background from the edges so light parts of the face stay
  const bg = new Uint8Array(N * N);
  const stack = [];
  for (let i = 0; i < N; i++) stack.push([i, 0], [0, i], [N - 1, i], [i, N - 1]);
  while (stack.length) {
    const [x, y] = stack.pop();
    if (x < 0 || y < 0 || x >= N || y >= N || bg[y * N + x] || dist(px(x, y)) > 40) continue;
    bg[y * N + x] = 1;
    stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
  }

  const lum = [];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const [r, g, b] = px(x, y);
    lum.push(0.2126 * r + 0.7152 * g + 0.0722 * b);
  }
  const fg = lum.filter((_, i) => !bg[i]).sort((a, b) => a - b);
  const lo = fg[Math.floor(fg.length * 0.02)] ?? 0;
  const hi = fg[Math.floor(fg.length * 0.98)] ?? 255;
  // null = background, otherwise brightness 0..1
  return { N, real, cells: lum.map((l, i) => (bg[i] ? null : Math.min(1, Math.max(0, (l - lo) / Math.max(1, hi - lo))))) };
}

// ---------------------------------------------------------------- cards
function headerCard(cfg, th, face) {
  const c = new Card('header', 1280, 420, th, `${cfg.name}: ${cfg.role}, ${cfg.location}`, 12);
  let b = c.frame(`~/${cfg.username}/README.md`);

  // face: 40x40 squares, luminance -> 7 shades, flipped per theme so it always reads as a face
  const S = shades7(th.ramp);
  const cell = 8.5;
  const fx = 40;
  const fy = 58;
  const { N, cells } = face;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const v = cells[y * N + x];
    let idx = 0;
    if (v !== null) idx = th.name === 'light' ? 1 + Math.round((1 - v) * 5) : 1 + Math.round(v * 5);
    b += `<rect x="${r2(fx + x * cell)}" y="${r2(fy + y * cell)}" width="7" height="7" rx="1.6" fill="${S[idx]}" class="${c.a('pop', 0.15 + (x + y) * 0.024)}"/>`;
  }

  // name: 5x7 pixel font on a contribution grid
  const name = cfg.name.toUpperCase().slice(0, 8);
  const cols = name.length * 6 - 1 + 4;
  const rows = 11;
  const gx = 440;
  const gy = 58;
  const pitch = Math.min(18, Math.floor(800 / cols));
  const sq = pitch - 3;
  const on = new Set();
  [...name].forEach((ch, li) => {
    (PIXEL[ch] ?? PIXEL[' ']).forEach((row, ry) => [...row].forEach((bit, rx) => {
      if (bit === '1') on.add(`${2 + li * 6 + rx},${2 + ry}`);
    }));
  });
  const rand = rng(cfg.username + ':name');
  let base = '';
  let over = '';
  let clip = '';
  for (let x = 0; x < cols; x++) for (let y = 0; y < rows; y++) {
    const px = gx + x * pitch;
    const py = gy + y * pitch;
    const rv = rand();
    const lvl = rv < 0.38 ? 0 : rv < 0.62 ? 1 : rv < 0.8 ? 2 : rv < 0.93 ? 3 : 4;
    const geo = `x="${px}" y="${py}" width="${sq}" height="${sq}" rx="2.5"`;
    base += `<rect ${geo} fill="${th.ramp[lvl]}"/>`;
    if (on.has(`${x},${y}`)) {
      over += `<rect ${geo} fill="${th.hot}" class="${c.a('pop', 1.4 + x * 0.05)}"/>`;
      clip += `<rect ${geo}/>`;
    } else {
      over += `<rect ${geo} fill="${th.ramp[0]}" class="${c.a('fade', 1.1 + x * 0.045)}"/>`;
    }
  }
  const gw = cols * pitch;
  const gh = rows * pitch;
  b += base + over;
  // soft light sweeping across the lit squares
  const gid = `sw-${th.name}`;
  b += `<defs><linearGradient id="${gid}"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity="${th.sweep}"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient><clipPath id="cl-${th.name}">${clip}</clipPath></defs>`;
  b += `<g clip-path="url(#cl-${th.name})"><rect x="${gx - 180}" y="${gy}" width="180" height="${gh}" fill="url(#${gid})" opacity="0" class="m sweep"/></g>`;
  c.css.push(`@keyframes sweep{0%,36%{opacity:0;transform:translateX(0)}37%{opacity:1;transform:translateX(0)}55%{opacity:1;transform:translateX(${gw + 180}px)}56%,100%{opacity:0;transform:translateX(${gw + 180}px)}}.sweep{animation:sweep ${c.dur}s linear infinite}`);

  // role, location, url
  const ty = gy + gh + 58;
  const roleSize = Math.min(30, Math.floor(800 / Math.max(1, cfg.role.length) / CHAR_W));
  b += c.text(gx, ty, cfg.role, { size: roleSize, weight: 700, cls: c.a('rise', 3.3) });
  b += `<g class="${c.a('rise', 3.55)}"><rect x="${gx}" y="${ty + 26}" width="14" height="14" rx="3" fill="${th.hot}"/>${c.text(gx + 26, ty + 39, cfg.location, { size: 20, fill: th.muted })}</g>`;
  b += c.text(gx, ty + 78, `github.com/${cfg.username}`, { size: 18, fill: th.hot, cls: c.a('rise', 3.8) });
  return c.render(b);
}

function aboutCard(cfg, th) {
  const items = cfg.about;
  const n = items.length;
  const rowH = 58;
  const top = 124;
  // "oldest-first" lists items top to bottom as in `git log --reverse`; HEAD sits on the newest.
  const reverse = cfg.aboutOrder === 'oldest-first';
  const headIdx = reverse ? n - 1 : 0;
  const tagX = 92 + textW('0000000', 20) + 14;
  const tagH = 28;
  const tagGap = 10;
  const tagRowH = tagH + 10;
  // lay tags out in rows that fit the card width
  const tagRows = items.map((it) => {
    const rowsOut = [];
    let row = [];
    let x = tagX;
    for (const t of it.tags ?? []) {
      const w = textW(t, 15) + 34; // dot + padding
      if (row.length && x + w > 1280 - 44) { rowsOut.push(row); row = []; x = tagX; }
      row.push({ t, x, w });
      x += w + tagGap;
    }
    if (row.length) rowsOut.push(row);
    return rowsOut;
  });
  const ys = [];
  let yy = top;
  items.forEach((_, i) => { ys.push(yy); yy += rowH + tagRows[i].length * tagRowH; });
  const h = ys[n - 1] + tagRows[n - 1].length * tagRowH + 56;
  const c = new Card('about', 1280, h, th, `About ${cfg.name}: ` + items.map((i) => [i.message, ...(i.tags ?? [])].join(', ')).join('; '), 12);
  let b = c.frame('~/about');
  b += c.text(40, 80, `$ git log --graph --oneline${reverse ? ' --reverse' : ''}`, { size: 17, fill: th.muted, cls: c.a('fade', 0.1) });
  const gx = 58;
  const step = 0.6;
  if (n > 1) {
    b += `<path d="M${gx} ${top - 7}V${ys[n - 1] - 7}" pathLength="1" stroke="${th.ramp[2]}" stroke-width="3" fill="none" stroke-dasharray="1" class="${c.a('draw', 0.5, (n - 1) * step)}"/>`;
  }
  items.forEach((it, i) => {
    const y = ys[i];
    const st = 0.5 + i * step;
    const date = it.date ?? '';
    const hash = crypto.createHash('sha1').update(it.message + '|' + date).digest('hex').slice(0, 7);
    b += `<rect x="${gx - 9}" y="${y - 16}" width="18" height="18" rx="4" fill="${i === headIdx ? th.hot : th.ramp[3]}" class="${c.a('pop', st)}"/>`;
    let x = 92;
    let g = c.text(x, y, hash, { size: 20, weight: 700, fill: th.hot });
    x += textW(hash, 20) + 14;
    if (i === headIdx) {
      const head = '(HEAD -> main)';
      g += c.text(x, y, head, { size: 20, weight: 700, fill: th.muted });
      x += textW(head, 20) + 14;
    }
    const dateX = c.w - 44;
    g += c.text(x, y, fit(it.message, 20, dateX - (date ? textW(date, 17) + 28 : 0) - x), { size: 20 });
    if (date) g += c.text(dateX, y, date, { size: 17, fill: th.muted, anchor: 'end' });
    b += `<g class="${c.a('rise', st + 0.1)}">${g}</g>`;
    // tags as chips under the message
    tagRows[i].forEach((row, r) => {
      const ty = y + 18 + r * tagRowH;
      row.forEach((tag, k) => {
        b += `<g class="${c.a('pop', st + 0.3 + (r * row.length + k) * 0.08)}"><rect x="${tag.x}" y="${ty}" width="${r2(tag.w)}" height="${tagH}" rx="7" fill="${th.surface}" stroke="${th.border}" stroke-width="1.5"/><rect x="${tag.x + 10}" y="${ty + 11}" width="6" height="6" rx="1.5" fill="${th.hot}"/>${c.text(tag.x + 22, ty + 19, tag.t, { size: 15, fill: th.text })}</g>`;
      });
    });
  });
  return c.render(b);
}

function stackCard(cfg, th) {
  const tools = cfg.stack.slice(0, 16);
  const tile = 136;
  const gap = 16;
  const y0 = 62;
  const perRow = Math.min(8, tools.length);
  const x0 = (1280 - (perRow * (tile + gap) - gap)) / 2; // centred when there are fewer than 8
  const rows = Math.ceil(tools.length / 8);
  const h = y0 + rows * (tile + gap) - gap + 34;
  const c = new Card('stack', 1280, h, th, 'Stack: ' + tools.map((t) => t.name).join(', '), 12);
  let b = c.frame('~/stack');
  tools.forEach((t, i) => {
    const tx = x0 + (i % 8) * (tile + gap);
    const ty = y0 + Math.floor(i / 8) * (tile + gap);
    let g = `<rect x="${tx}" y="${ty}" width="${tile}" height="${tile}" rx="14" fill="${th.surface}" stroke="${th.border}" stroke-width="1.5"/>`;
    g += icon(t.icon, tx + (tile - 48) / 2, ty + 26, 48, th.text);
    g += c.text(tx + tile / 2, ty + 110, trunc(t.name, 13), { size: 15, anchor: 'middle', fill: th.muted });
    b += `<g class="${c.a('flip', 0.3 + i * 0.14)}">${g}</g>`;
  });
  return c.render(b);
}

function statsCard(cfg, th, data) {
  const c = new Card('stats', 630, 420, th, '', 12);
  const st = data.stats;
  const items = [['commits', st.commits], ['PRs', st.prs], ['issues', st.issues], ['stars', st.stars], ['repos', st.repos]];
  c.label = 'GitHub stats: ' + items.map(([k, v]) => `${v} ${k}`).join(', ') + (data.sample ? ' (sample data)' : '');
  let b = c.frame('~/stats', { sample: data.sample });
  const maxV = Math.max(1, ...items.map(([, v]) => v));
  const MAXB = 10;
  const bs = 20;
  const bp = 24;
  const colW = 114;
  const x0 = 30;
  const baseY = 352;
  b += `<rect x="${x0}" y="${baseY + 4}" width="${colW * 5}" height="3" rx="1.5" fill="${th.border}"/>`;
  items.forEach(([label, v], i) => {
    const blocks = v <= 0 ? 0 : Math.max(1, Math.round((Math.log10(v + 1) / Math.log10(maxV + 1)) * MAXB));
    const tx = x0 + i * colW + (colW - (3 * bp - (bp - bs))) / 2;
    const t0 = 0.3 + i * 0.35;
    for (let r = 0; r < blocks; r++) {
      const shade = th.ramp[1 + Math.min(3, Math.floor((r / blocks) * 4))];
      for (let k = 0; k < 3; k++) {
        b += `<rect x="${tx + k * bp}" y="${baseY - (r + 1) * bp + (bp - bs)}" width="${bs}" height="${bs}" rx="4" fill="${shade}" class="${c.a('drop', t0 + r * 0.1 + k * 0.03)}"/>`;
      }
    }
    if (blocks === 0) {
      for (let k = 0; k < 3; k++) b += `<rect x="${tx + k * bp}" y="${baseY - bs}" width="${bs}" height="${bs}" rx="4" fill="${th.ramp[0]}"/>`;
    }
    const cx = x0 + i * colW + colW / 2;
    b += c.text(cx, baseY - Math.max(1, blocks) * bp - 12, fmtNum(v), { size: 24, weight: 700, anchor: 'middle', cls: c.a('rise', t0 + blocks * 0.1 + 0.2) });
    b += c.text(cx, baseY + 34, label, { size: 15, anchor: 'middle', fill: th.muted });
  });
  return c.render(b);
}

function languageCard(cfg, th, data) {
  const c = new Card('languages', 630, 420, th, '', 12);
  const total = data.languages.reduce((s, l) => s + l.size, 0);
  let langs = data.languages.slice(0, 5).map((l) => ({ name: l.name, size: l.size }));
  const rest = data.languages.slice(5).reduce((s, l) => s + l.size, 0);
  if (rest > 0) langs.push({ name: 'Other', size: rest });
  // largest remainder so the squares add up to exactly 100
  const raw = langs.map((l) => (total ? (l.size / total) * 100 : 0));
  const pct = raw.map(Math.floor);
  let left = total ? 100 - pct.reduce((s, v) => s + v, 0) : 0;
  raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { pct[i]++; left--; } });
  langs = langs.map((l, i) => ({ ...l, pct: pct[i], color: th.langs[i] })).filter((l) => l.pct > 0);
  c.label = 'Languages: ' + langs.map((l) => `${l.name} ${l.pct}%`).join(', ') + (data.sample ? ' (sample data)' : '');
  let b = c.frame('~/languages', { sample: data.sample });

  const x0 = 30;
  const y0 = 76;
  const sq = 27;
  const pitch = 31;
  const owner = [];
  langs.forEach((l, li) => { for (let k = 0; k < l.pct; k++) owner.push(li); });
  for (let k = 0; k < 100; k++) {
    const x = x0 + (k % 10) * pitch;
    const y = y0 + Math.floor(k / 10) * pitch;
    b += `<rect x="${x}" y="${y}" width="${sq}" height="${sq}" rx="5" fill="${th.ramp[0]}"/>`;
    if (owner[k] !== undefined) {
      b += `<rect x="${x}" y="${y}" width="${sq}" height="${sq}" rx="5" fill="${langs[owner[k]].color}" class="${c.a('pop', 0.3 + k * 0.028)}"/>`;
    }
  }
  let firstIdx = 0;
  langs.forEach((l, i) => {
    const y = 110 + i * 46;
    const t = 0.3 + firstIdx * 0.028;
    firstIdx += l.pct;
    b += `<g class="${c.a('rise', t)}"><rect x="372" y="${y - 15}" width="18" height="18" rx="4" fill="${l.color}"/>${c.text(402, y, trunc(l.name, 15), { size: 17 })}${c.text(600, y, `${l.pct}%`, { size: 17, weight: 700, anchor: 'end' })}</g>`;
  });
  b += c.text(372, 396, '1 square = 1%', { size: 13, fill: th.muted });
  return c.render(b);
}

function streakCard(cfg, th, data) {
  const days = data.calendar.days.slice(-371);
  const { best, current } = streaks(days);
  const c = new Card('streak', 1280, 300, th, '', 14);
  c.label = `${data.calendar.total} contributions in the last year. Longest streak ${best.len} days, current streak ${current.len} days.` + (data.sample ? ' (sample data)' : '');
  let b = c.frame('~/streak', { sample: data.sample });
  const x0 = 76;
  const y0 = 96;
  const pitch = 16;
  const sq = 13;
  const firstDow = days.length ? new Date(days[0].date + 'T00:00:00Z').getUTCDay() : 0;
  const pos = (i) => { const k = i + firstDow; return [x0 + Math.floor(k / 7) * pitch, y0 + (k % 7) * pitch]; };

  ['Mon', 'Wed', 'Fri'].forEach((d, i) => { b += c.text(30, y0 + (1 + i * 2) * pitch + 11, d, { size: 12, fill: th.muted }); });
  let lastMonth = -1;
  let lastLabelCol = -10;
  days.forEach((d, i) => {
    const k = i + firstDow;
    if (k % 7 !== 0 && i !== 0) return;
    const m = new Date(d.date + 'T00:00:00Z').getUTCMonth();
    const col = Math.floor(k / 7);
    if (m !== lastMonth && col - lastLabelCol >= 3) {
      b += c.text(x0 + col * pitch, y0 - 12, MONTHS[m], { size: 12, fill: th.muted });
      lastLabelCol = col;
    }
    lastMonth = m;
  });
  days.forEach((d, i) => {
    const [x, y] = pos(i);
    b += `<rect x="${x}" y="${y}" width="${sq}" height="${sq}" rx="3" fill="${th.ramp[d.level]}" class="${c.a('pop', 0.15 + Math.floor((i + firstDow) / 7) * 0.022)}"/>`;
  });
  // longest streak lights up one day at a time
  if (best.len > 0) {
    const step = Math.min(0.14, 4.5 / best.len);
    for (let i = best.start; i <= best.end; i++) {
      const [x, y] = pos(i);
      b += `<rect x="${x + 0.75}" y="${y + 0.75}" width="${sq - 1.5}" height="${sq - 1.5}" rx="2.5" fill="${th.hot}" stroke="${th.text}" stroke-width="1.5" class="${c.a('pop', 1.7 + (i - best.start) * step)}"/>`;
    }
  }
  // legend
  const ly = y0 + 7 * pitch + 26;
  b += c.text(x0, ly + 11, 'Less', { size: 12, fill: th.muted });
  th.ramp.forEach((col, i) => { b += `<rect x="${x0 + 40 + i * pitch}" y="${ly}" width="${sq}" height="${sq}" rx="3" fill="${col}"/>`; });
  b += c.text(x0 + 46 + 5 * pitch, ly + 11, 'More', { size: 12, fill: th.muted });
  b += `<rect x="${x0 + 110 + 5 * pitch}" y="${ly + 0.75}" width="${sq - 1.5}" height="${sq - 1.5}" rx="2.5" fill="${th.hot}" stroke="${th.text}" stroke-width="1.5"/>`;
  b += c.text(x0 + 132 + 5 * pitch, ly + 11, 'longest streak', { size: 12, fill: th.muted });

  const range = (s) => (s.len > 0 ? `${fmtDate(days[s.start].date)} – ${fmtDate(days[s.end].date)}` : 'no streak yet');
  const px = 960;
  const unit = (n) => `${n} ${n === 1 ? 'day' : 'days'}`;
  b += `<g class="${c.a('rise', 0.9)}">${c.text(px, 120, data.calendar.total.toLocaleString('en-US'), { size: 40, weight: 700 })}${c.text(px, 146, 'contributions, last year', { size: 14, fill: th.muted })}</g>`;
  b += `<g class="${c.a('rise', 1.2)}">${c.text(px, 194, unit(current.len), { size: 28, weight: 700 })}${c.text(px, 218, `current · ${range(current)}`, { size: 14, fill: th.muted })}</g>`;
  b += `<g class="${c.a('rise', 1.7 + Math.min(4.5, best.len * 0.14))}">${c.text(px, 262, unit(best.len), { size: 28, weight: 700, fill: th.hot })}${c.text(px, 286, `longest · ${range(best)}`, { size: 14, fill: th.muted })}</g>`;
  return c.render(b);
}

function projectsHeadCard(cfg, th) {
  const c = new Card('projects', 1280, 120, th, 'Projects', 12);
  let b = c.frame('~/projects');
  b += c.text(40, 92, '$ ls ~/projects', { size: 17, fill: th.muted, cls: c.a('fade', 0.1) });
  b += c.text(40 + textW('$ ls ~/projects', 17) + 24, 93, 'Things I’ve built', { size: 28, weight: 700, cls: c.a('rise', 0.4) });
  const rand = rng(cfg.username + ':ph');
  for (let i = 0; i < 24; i++) {
    const lvl = 1 + Math.floor(rand() * 4);
    b += `<rect x="${1240 - (24 - i) * 20}" y="72" width="15" height="15" rx="3" fill="${th.ramp[lvl]}" class="${c.a('pop', 0.3 + i * 0.05)}"/>`;
  }
  return c.render(b);
}

function wrap(text, max) {
  const words = text.split(/\s+/);
  const lines = [''];
  for (const w of words) {
    const cur = lines[lines.length - 1];
    if (!cur) lines[lines.length - 1] = w;
    else if ((cur + ' ' + w).length <= max) lines[lines.length - 1] = cur + ' ' + w;
    else lines.push(w);
  }
  if (lines.length > 2) lines.splice(2, lines.length, trunc(lines.slice(1).join(' '), max));
  return lines.map((l) => trunc(l, max));
}

function projectCard(cfg, th, p, idx) {
  const c = new Card(`project-${idx + 1}`, 630, 220, th, `${p.name}: ${p.description}`, 12);
  let b = c.frame('repo');
  const rand = rng(cfg.username + ':' + p.name);
  for (let i = 0; i < 16; i++) {
    const lvl = Math.floor(rand() * 5);
    b += `<rect x="${630 - 28 - (8 - (i % 8)) * 14}" y="${17 + Math.floor(i / 8) * 14}" width="11" height="11" rx="2.5" fill="${th.ramp[lvl]}" class="${c.a('pop', 0.2 + (i % 8) * 0.06 + Math.floor(i / 8) * 0.1)}"/>`;
  }
  b += `<g class="${c.a('rise', 0.4)}"><rect x="30" y="64" width="18" height="18" rx="4" fill="${th.hot}"/>${c.text(60, 81, trunc(p.name, 30), { size: 26, weight: 700 })}</g>`;
  wrap(p.description, 52).forEach((line, i) => { b += c.text(30, 122 + i * 26, line, { size: 17, fill: th.muted, cls: c.a('fade', 0.7 + i * 0.15) }); });
  let x = 30;
  const y = 178;
  if (p.language) {
    b += `<g class="${c.a('pop', 1.1)}"><rect x="${x}" y="${y}" width="14" height="14" rx="3" fill="${th.hot}"/>${c.text(x + 22, y + 12, p.language, { size: 15 })}</g>`;
    x += 22 + textW(p.language, 15) + 22;
  }
  (p.tags ?? []).slice(0, 3).forEach((tag, i) => {
    const tw = textW(tag, 13) + 20;
    if (x + tw > 600) return;
    b += `<g class="${c.a('pop', 1.3 + i * 0.15)}"><rect x="${x}" y="${y - 5}" width="${r2(tw)}" height="24" rx="6" fill="${th.surface}" stroke="${th.border}"/>${c.text(x + tw / 2, y + 12, tag, { size: 13, anchor: 'middle', fill: th.muted })}</g>`;
    x += tw + 10;
  });
  return c.render(b);
}

function linkCard(cfg, th, l, idx) {
  const c = new Card(`link-${l.type}`, 300, 100, th, l.label, 12);
  let b = c.frame('', { bar: false });
  b += `<g class="${c.a('pop', 0.3 + idx * 0.2)}">${icon(l.type, 30, 30, 40, th.hot)}</g>`;
  b += c.text(88, 62, l.label, { size: 24, weight: 700, cls: c.a('rise', 0.5 + idx * 0.2) });
  for (let i = 0; i < 3; i++) {
    b += `<rect x="${300 - 30 - (3 - i) * 13}" y="44" width="10" height="10" rx="2" fill="${th.ramp[2 + i]}" class="${c.a('pop', 0.8 + idx * 0.2 + i * 0.1)}"/>`;
  }
  return c.render(b);
}

function footerCard(cfg, th) {
  const c = new Card('footer', 1280, 240, th, 'git push origin main: Everything up-to-date', 12);
  let b = c.frame('~/terminal');
  const cmd = 'git push origin main';
  b += c.text(40, 84, '$', { size: 20, weight: 700, fill: th.hot });
  [...cmd].forEach((ch, i) => {
    if (ch === ' ') return;
    b += c.text(66 + i * 12, 84, ch, { size: 20, cls: c.a('fade', 0.3 + i * 0.06, 0.1) });
  });
  b += c.text(40, 124, 'Writing objects:', { size: 16, fill: th.muted, cls: c.a('fade', 1.7) });
  const bx = 40 + textW('Writing objects:', 16) + 16;
  const n = 36;
  for (let i = 0; i < n; i++) {
    b += `<rect x="${bx + i * 22}" y="110" width="17" height="17" rx="3.5" fill="${th.ramp[1 + Math.floor((i / n) * 4)]}" class="${c.a('pop', 1.9 + i * 0.05)}"/>`;
  }
  b += c.text(bx + n * 22 + 10, 124, '100%', { size: 16, weight: 700, cls: c.a('fade', 1.9 + n * 0.05) });
  b += c.text(40, 162, `To github.com/${cfg.username}/${cfg.username}.git`, { size: 16, fill: th.muted, cls: c.a('fade', 4.0) });
  const done = 'Everything up-to-date';
  b += c.text(40, 202, done, { size: 22, weight: 700, fill: th.hot, cls: c.a('rise', 4.4) });
  b += `<g class="${c.a('fade', 4.6)}"><rect x="${40 + textW(done, 22) + 10}" y="185" width="12" height="20" rx="2" fill="${th.text}" class="m blink"/></g>`;
  c.css.push('@keyframes blink{0%,49%{opacity:1}50%,100%{opacity:0}}.blink{animation:blink 1.1s steps(1) infinite}');
  return c.render(b);
}

// ---------------------------------------------------------------- README
function readme(cfg, data, theme) {
  const pic = (id, alt, width) => {
    if (theme) return `<img src="profile/cards/${id}-${theme}.svg" width="${width}" alt="${esc(alt)}">`;
    return `<picture><source media="(prefers-color-scheme: dark)" srcset="profile/cards/${id}-dark.svg"><source media="(prefers-color-scheme: light)" srcset="profile/cards/${id}-light.svg"><img src="profile/cards/${id}-light.svg" width="${width}" alt="${esc(alt)}"></picture>`;
  };
  const sample = data.sample ? ' (sample data)' : '';
  const out = [];
  out.push(`<p align="center">${pic('header', `${cfg.name} — ${cfg.role}, ${cfg.location}`, '100%')}</p>`);
  out.push(`<p align="center">${pic('about', 'About me: ' + cfg.about.map((a) => a.message).join('; '), '100%')}</p>`);
  out.push(`<p align="center">${pic('stack', 'Stack: ' + cfg.stack.map((s) => s.name).join(', '), '100%')}</p>`);
  out.push(`<p align="center">${pic('stats', 'GitHub stats' + sample, '49%')} ${pic('languages', 'Top languages' + sample, '49%')}</p>`);
  out.push(`<p align="center">${pic('streak', 'Contribution graph and streaks' + sample, '100%')}</p>`);
  const projects = cfg.projects.slice(0, 4);
  if (projects.length) {
    out.push(`<p align="center">${pic('projects', 'Projects', '100%')}</p>`);
    const cards = projects.map((p, i) => `<a href="${esc(p.url)}">${pic(`project-${i + 1}`, `${p.name}: ${p.description}`, '49%')}</a>`);
    for (let i = 0; i < cards.length; i += 2) out.push(`<p align="center">${cards.slice(i, i + 2).join(' ')}</p>`);
  }
  const lw = cfg.links.length >= 4 ? '23%' : `${Math.floor(96 / Math.max(1, cfg.links.length))}%`;
  out.push(`<p align="center">${cfg.links.map((l) => `<a href="${esc(l.url)}">${pic(`link-${l.type}`, l.label, lw)}</a>`).join(' ')}</p>`);
  out.push(`<p align="center">${pic('footer', 'git push origin main: Everything up-to-date', '100%')}</p>`);
  return out.join('\n\n');
}

function previewHtml(cfg, data) {
  const col = (theme, bg, fg, label) => `<section style="background:${bg};color:${fg}"><h2>${label}</h2><article class="markdown">${readme(cfg, data, theme)}</article></section>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Profile preview</title><style>
body{margin:0;font-family:-apple-system,Segoe UI,sans-serif;display:flex;flex-wrap:wrap;background:#888}
section{flex:1 1 900px;padding:24px 0 48px;display:flex;flex-direction:column;align-items:center}
h2{font-size:14px;font-weight:600;opacity:.7;margin:0 0 16px}
.markdown{width:838px;max-width:calc(100vw - 32px);border:1px solid rgba(128,128,128,.3);border-radius:6px;padding:24px;box-sizing:border-box}
.markdown p{margin:0 0 16px}.markdown img{max-width:100%;vertical-align:middle}
</style></head><body>${col('light', '#ffffff', '#1f2328', 'GitHub light')}${col('dark', '#0d1117', '#e6edf3', 'GitHub dark')}</body></html>\n`;
}

// ---------------------------------------------------------------- main
const cfg = JSON.parse(await fs.readFile(P('profile/config.json'), 'utf8'));
const data = await loadData(cfg);
const face = await facePixels(cfg);

function cardsFor(th) {
  const list = [
    ['header', headerCard(cfg, th, face)],
    ['about', aboutCard(cfg, th)],
    ['stack', stackCard(cfg, th)],
    ['stats', statsCard(cfg, th, data)],
    ['languages', languageCard(cfg, th, data)],
    ['streak', streakCard(cfg, th, data)],
  ];
  const projects = cfg.projects.slice(0, 4);
  if (projects.length) {
    list.push(['projects', projectsHeadCard(cfg, th)]);
    projects.forEach((p, i) => list.push([`project-${i + 1}`, projectCard(cfg, th, p, i)]));
  }
  cfg.links.forEach((l, i) => list.push([`link-${l.type}`, linkCard(cfg, th, l, i)]));
  list.push(['footer', footerCard(cfg, th)]);
  return list;
}

if (process.argv.includes('--compare')) {
  // One sheet per palette: header, stats + languages, streak, light on the left and dark on the right.
  const dir = P('.compare');
  await fs.mkdir(dir, { recursive: true });
  for (const palette of Object.keys(PALETTES)) {
    const themes = makeThemes(palette);
    const columns = [];
    for (const th of [themes.light, themes.dark]) {
      const png = async (svg) => sharp(Buffer.from(await svg)).png().toBuffer();
      const [hdr, stats, langs, streak] = await Promise.all([
        png(headerCard(cfg, th, face)), png(statsCard(cfg, th, data)), png(languageCard(cfg, th, data)), png(streakCard(cfg, th, data)),
      ]);
      const bg = th.name === 'light' ? '#ffffff' : '#0d1117';
      columns.push(await sharp({ create: { width: 1320, height: 420 + 420 + 300 + 80, channels: 4, background: bg } })
        .composite([
          { input: hdr, left: 20, top: 20 },
          { input: stats, left: 20, top: 460 },
          { input: langs, left: 670, top: 460 },
          { input: streak, left: 20, top: 900 },
        ]).png().toBuffer());
    }
    const sheet = await sharp({ create: { width: 2640, height: 1220, channels: 4, background: '#888888' } })
      .composite([{ input: columns[0], left: 0, top: 0 }, { input: columns[1], left: 1320, top: 0 }])
      .png().toBuffer();
    await sharp(sheet).resize(1600).png().toFile(path.join(dir, `${palette}.png`));
    console.log(`compare: .compare/${palette}.png`);
  }
} else {
  const outDir = P('profile/cards');
  await fs.rm(outDir, { recursive: true, force: true });
  await fs.mkdir(outDir, { recursive: true });
  const themes = makeThemes(cfg.palette);
  let count = 0;
  for (const th of Object.values(themes)) {
    for (const [id, svg] of cardsFor(th)) {
      await fs.writeFile(path.join(outDir, `${id}-${th.name}.svg`), await svg);
      count++;
    }
  }
  const banner = '<!-- Generated by profile/render.mjs. Edit profile/config.json instead of this file. -->\n\n';
  await fs.writeFile(P('README.md'), banner + readme(cfg, data) + '\n');
  await fs.writeFile(P('preview.html'), previewHtml(cfg, data));
  console.log(`render: ${count} cards, palette "${cfg.palette}"${data.sample ? ', sample data' : ''}${face.real ? '' : ', placeholder face (add profile/avatar.jpg)'}`);
}
