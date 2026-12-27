// Coffer cards — rendered PNG graphics of an account's own live data,
// for agents working in chats (the Grok pattern: an agent shows its
// human a picture instead of hand-typing a table). Doors:
//   GET /v1/cards/account.png        the account dashboard card
//   GET /v1/cards/wallet/<id>.png    one wallet's card
//   GET /v1/cards/usage.png          this period's usage card
// Auth is the caller's account key (Authorization: Bearer), exactly
// like every other /v1 door: a card only ever renders the
// AUTHENTICATED account's data — there is no way to name another
// account — and test-mode keys get the sandbox twin of each card,
// banner-labeled SANDBOX in the image itself.
//
// DESIGN LAW: the cards are composed from the KILN badge system
// (kiln-workspace scripts/kiln-badge.mjs + render-passport.py), not an
// invented design: the diagonal near-black gradient into the entity's
// seeded hue, the seeded lattice of skewed outlined squares, the teal
// double frame (#2dd4bf / #5eead4), the letter-in-circle identity
// mark, Liberation Sans/Mono (baked at build time by
// build-card-fonts.py — the Worker has no font engine). badgeSeed /
// badgeHue below mirror kiln-badge.mjs's seedBytes/hueOf
// byte-for-byte in form, so a Coffer card and a KILN passport are
// visibly one family. The one deliberate addition is an amber tone
// reserved for test/devnet markings — the pair's standing rule that
// test data is labeled in plain sight (live/mainnet keeps the teal).
//
// This module is the pure renderer (spec -> PNG). handler.ts owns the
// routes and builds specs from the account's real records, through
// the same internal routes the REST API serves, so a card cannot
// drift from the API's truth.

import { sha256hex } from './crypto.js';
import { CARD_FONTS, type CardFontAtlas } from './card-fonts.js';

export const CARD_W = 1200;
export const CARD_H = 630;

// ---- badge identity (kiln-badge.mjs seedBytes / hueOf, mirrored) ----

/** sha256 of `${kind}:${owner}/${name}:${token}:${pqAddress}:${isolation}:${milestone}:${height}`
 *  with the badge-only fields empty — the exact string kiln-badge.mjs
 *  hashes, so the hue/lattice a card carries are the ones the badge
 *  system derives from the same identity. */
export function badgeSeedBytes(kind: string, owner: string, name: string): Uint8Array {
  const raw = `${kind}:${owner}/${name}:::::0`;
  const hex = sha256hex(raw);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function badgeHue(seed: Uint8Array): number {
  return 164 + (seed[0] / 255) * 36;
}

export function badgeIdentity(kind: string, owner: string, name: string): { hue: number; seed: Uint8Array } {
  const seed = badgeSeedBytes(kind, owner, name);
  return { hue: badgeHue(seed), seed };
}

// ---- palette (render-passport.py, verbatim) ----

type RGB = [number, number, number];
const BASE: RGB = [9, 9, 11];
const TEAL: RGB = [45, 212, 191]; // #2dd4bf
const TEAL_LIGHT: RGB = [94, 234, 212]; // #5eead4
const WHITE: RGB = [250, 250, 250];
const BODY: RGB = [212, 212, 216];
const MUTED: RGB = [161, 161, 170];
const FAINT: RGB = [113, 113, 122];
const CHIP_BG: RGB = [19, 19, 24];
const CHIP_BORDER: RGB = [42, 42, 49];
const CHIP_TEXT: RGB = [174, 176, 186];
// The test/devnet tone (see the design law note above).
const AMBER: RGB = [217, 164, 65];
const AMBER_LIGHT: RGB = [240, 199, 106];
const AMBER_BG: RGB = [32, 25, 9];

/** CSS hsl(h, s%, l%) -> rgb, the badge system's colors (colorsys HLS). */
function hslRgb(h: number, s: number, l: number): RGB {
  const hh = (((h % 360) + 360) % 360) / 360;
  const ss = s / 100;
  const ll = l / 100;
  if (ss === 0) {
    const v = Math.round(ll * 255);
    return [v, v, v];
  }
  const m2 = ll <= 0.5 ? ll * (1 + ss) : ll + ss - ll * ss;
  const m1 = 2 * ll - m2;
  const hue2rgb = (mm1: number, mm2: number, hue: number): number => {
    let x = hue;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return mm1 + (mm2 - mm1) * 6 * x;
    if (x < 1 / 2) return mm2;
    if (x < 2 / 3) return mm1 + (mm2 - mm1) * (2 / 3 - x) * 6;
    return mm1;
  };
  return [
    Math.round(hue2rgb(m1, m2, hh + 1 / 3) * 255),
    Math.round(hue2rgb(m1, m2, hh) * 255),
    Math.round(hue2rgb(m1, m2, hh - 1 / 3) * 255),
  ];
}

// ---- font atlases (decoded lazily, once) ----

interface DecodedFont {
  atlas: CardFontAtlas;
  alpha: Uint8Array;
}

let fontsPromise: Promise<Map<string, DecodedFont>> | null = null;

async function streamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function decodeFonts(): Promise<Map<string, DecodedFont>> {
  if (!fontsPromise) {
    fontsPromise = (async () => {
      const g = globalThis as unknown as {
        atob(s: string): string;
        DecompressionStream?: new (format: string) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
      };
      const map = new Map<string, DecodedFont>();
      for (const [key, atlas] of Object.entries(CARD_FONTS)) {
        const bin = g.atob(atlas.data);
        const gz = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
        let alpha: Uint8Array;
        if (g.DecompressionStream) {
          const ds = new g.DecompressionStream('gzip');
          const writer = ds.writable.getWriter();
          void writer.write(gz).then(() => writer.close()).catch(() => undefined);
          alpha = await streamToBytes(ds.readable);
        } else {
          throw new Error('DecompressionStream unavailable in this runtime');
        }
        if (alpha.length !== atlas.atlasW * atlas.atlasH) {
          throw new Error(`card font atlas ${key} decoded to ${alpha.length} bytes, expected ${atlas.atlasW * atlas.atlasH}`);
        }
        map.set(key, { atlas, alpha });
      }
      return map;
    })();
  }
  return fontsPromise;
}

// ---- canvas ----

class Canvas {
  readonly w = CARD_W;
  readonly h = CARD_H;
  readonly px: Uint8Array; // RGBA, alpha always 255 (opaque base)

  constructor() {
    this.px = new Uint8Array(CARD_W * CARD_H * 4);
    for (let i = 3; i < this.px.length; i += 4) this.px[i] = 255;
  }

  blend(x: number, y: number, color: RGB, a: number): void {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h || a <= 0) return;
    const i = (y * this.w + x) * 4;
    const ia = 1 - a;
    this.px[i] = Math.round(color[0] * a + this.px[i] * ia);
    this.px[i + 1] = Math.round(color[1] * a + this.px[i + 1] * ia);
    this.px[i + 2] = Math.round(color[2] * a + this.px[i + 2] * ia);
  }

  fill(x: number, y: number, color: RGB): void {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 4;
    this.px[i] = color[0];
    this.px[i + 1] = color[1];
    this.px[i + 2] = color[2];
  }
}

/** Badge background: #09090b top-left falling diagonally to
 *  hsl(hue 42% 8%) bottom-right (render-passport.py gradient_bg). */
function gradientBg(cv: Canvas, hue: number): void {
  const end = hslRgb(hue, 42, 8);
  for (let y = 0; y < CARD_H; y++) {
    const tv = y / (CARD_H - 1);
    for (let x = 0; x < CARD_W; x++) {
      const t = (x / (CARD_W - 1) + tv) / 2;
      cv.fill(x, y, [
        Math.round(BASE[0] + (end[0] - BASE[0]) * t),
        Math.round(BASE[1] + (end[1] - BASE[1]) * t),
        Math.round(BASE[2] + (end[2] - BASE[2]) * t),
      ]);
    }
  }
}

/** The badge lattice, drawn into a max-alpha layer so overlapping
 *  stamps never double-darken (PIL draws each outline once). */
function lattice(cv: Canvas, seed: Uint8Array, hue: number): void {
  if (seed.length < 32) return;
  const layer = new Float32Array(CARD_W * CARD_H);
  const stamp = (cx: number, cy: number, a: number): void => {
    const r = 1.35;
    const x0 = Math.floor(cx - r - 1);
    const x1 = Math.ceil(cx + r + 1);
    const y0 = Math.floor(cy - r - 1);
    const y1 = Math.ceil(cy + r + 1);
    for (let y = y0; y <= y1; y++) {
      if (y < 0 || y >= CARD_H) continue;
      for (let x = x0; x <= x1; x++) {
        if (x < 0 || x >= CARD_W) continue;
        const d = Math.hypot(x - cx, y - cy);
        const cov = Math.max(0, Math.min(1, r + 0.5 - d)) * a;
        const i = y * CARD_W + x;
        if (cov > layer[i]) layer[i] = cov;
      }
    }
  };
  const seg = (x0: number, y0: number, x1: number, y1: number, a: number): void => {
    const len = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(len / 0.4));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      stamp(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, a);
    }
  };
  // SVG transform skewY(-18) then rotate(18): M = SkewY * Rot.
  const th = (18 * Math.PI) / 180;
  const c = Math.cos(th);
  const s = Math.sin(th);
  const k = Math.tan((-18 * Math.PI) / 180);
  const m00 = c;
  const m01 = -s;
  const m10 = k * c + s;
  const m11 = -k * s + c;
  const ox = 768;
  const oy = 96;
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 6; j++) {
      const bit = seed[(i * 11 + j * 7) % 32];
      if (bit < 70) continue;
      const cx = ox + i * 57;
      const cy = oy + j * 49 + (i % 2) * 14;
      const size = 19 + (bit % 6);
      const alpha = bit > 190 ? 166 / 255 : bit > 120 ? 128 / 255 : 89 / 255;
      const half = size / 2;
      const pts: [number, number][] = [];
      for (const [dx, dy] of [[-half, -half], [half, -half], [half, half], [-half, half]] as [number, number][]) {
        pts.push([cx + m00 * dx + m01 * dy, cy + m10 * dx + m11 * dy]);
      }
      for (let e = 0; e < 4; e++) {
        const [ax, ay] = pts[e];
        const [bx, by] = pts[(e + 1) % 4];
        seg(ax, ay, bx, by, alpha);
      }
    }
  }
  const color = hslRgb(hue, 48, 62);
  for (let i = 0; i < layer.length; i++) {
    if (layer[i] > 0) cv.blend(i % CARD_W, Math.floor(i / CARD_W), color, layer[i]);
  }
}

function sdRoundBox(px: number, py: number, cx: number, cy: number, hx: number, hy: number, r: number): number {
  const qx = Math.abs(px - cx) - (hx - r);
  const qy = Math.abs(py - cy) - (hy - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
}

function strokeRoundRect(cv: Canvas, x0: number, y0: number, x1: number, y1: number, r: number, color: RGB, alpha: number, width: number): void {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const hx = (x1 - x0) / 2;
  const hy = (y1 - y0) / 2;
  const pad = width / 2 + 1;
  for (let y = Math.floor(y0 - pad); y <= Math.ceil(y1 + pad); y++) {
    for (let x = Math.floor(x0 - pad); x <= Math.ceil(x1 + pad); x++) {
      const d = Math.abs(sdRoundBox(x, y, cx, cy, hx, hy, r));
      const cov = Math.max(0, Math.min(1, width / 2 + 0.5 - d)) * alpha;
      if (cov > 0) cv.blend(x, y, color, cov);
    }
  }
}

function fillRoundRect(cv: Canvas, x0: number, y0: number, x1: number, y1: number, r: number, color: RGB, alpha: number): void {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const hx = (x1 - x0) / 2;
  const hy = (y1 - y0) / 2;
  for (let y = Math.floor(y0 - 1); y <= Math.ceil(y1 + 1); y++) {
    for (let x = Math.floor(x0 - 1); x <= Math.ceil(x1 + 1); x++) {
      const d = sdRoundBox(x, y, cx, cy, hx, hy, r);
      const cov = Math.max(0, Math.min(1, 0.5 - d)) * alpha;
      if (cov > 0) cv.blend(x, y, color, cov);
    }
  }
}

/** The badge double frame: teal outer + faint white inner. */
function frame(cv: Canvas): void {
  strokeRoundRect(cv, 26, 26, CARD_W - 26, CARD_H - 26, 24, TEAL, 166 / 255, 2);
  strokeRoundRect(cv, 38, 38, CARD_W - 38, CARD_H - 38, 18, [244, 244, 245], 31 / 255, 1);
}

function strokeCircle(cv: Canvas, cx: number, cy: number, r: number, color: RGB, alpha: number, width: number): void {
  const pad = width / 2 + 1;
  for (let y = Math.floor(cy - r - pad); y <= Math.ceil(cy + r + pad); y++) {
    for (let x = Math.floor(cx - r - pad); x <= Math.ceil(cx + r + pad); x++) {
      const d = Math.abs(Math.hypot(x - cx, y - cy) - r);
      const cov = Math.max(0, Math.min(1, width / 2 + 0.5 - d)) * alpha;
      if (cov > 0) cv.blend(x, y, color, cov);
    }
  }
}

function fillCircle(cv: Canvas, cx: number, cy: number, r: number, color: RGB): void {
  for (let y = Math.floor(cy - r - 1); y <= Math.ceil(cy + r + 1); y++) {
    for (let x = Math.floor(cx - r - 1); x <= Math.ceil(cx + r + 1); x++) {
      const d = Math.hypot(x - cx, y - cy) - r;
      const cov = Math.max(0, Math.min(1, 0.5 - d));
      if (cov > 0) cv.blend(x, y, color, cov);
    }
  }
}

/** The kiln glyph (render-passport.py kiln_mark): an outlined square
 *  with a filled core — the family mark, carried onto Coffer cards. */
function familyMark(cv: Canvas, x: number, y: number, size: number): void {
  strokeRoundRect(cv, x, y, x + size, y + size, Math.floor(size / 5), WHITE, 1, 3);
  const core = Math.floor(size / 3);
  const cx = x + Math.floor(size / 2);
  const cy = y + Math.floor(size / 2);
  for (let yy = cy - Math.floor(core / 2); yy <= cy + Math.floor(core / 2); yy++) {
    for (let xx = cx - Math.floor(core / 2); xx <= cx + Math.floor(core / 2); xx++) {
      cv.fill(xx, yy, WHITE);
    }
  }
}

// ---- text ----

class TextPen {
  constructor(private readonly fonts: Map<string, DecodedFont>) {}

  private font(key: string): DecodedFont {
    const f = this.fonts.get(key);
    if (!f) throw new Error(`card font ${key} not loaded`);
    return f;
  }

  width(text: string, key: string, spacing = 0): number {
    const { atlas } = this.font(key);
    let w = 0;
    let n = 0;
    for (const ch of text) {
      const g = atlas.glyphs[ch] ?? atlas.glyphs['?'];
      if (!g) continue;
      w += g.adv;
      n++;
    }
    return n > 1 ? w + spacing * (n - 1) : w;
  }

  draw(cv: Canvas, x: number, yAscTop: number, text: string, key: string, color: RGB, spacing = 0): number {
    const { atlas, alpha } = this.font(key);
    let pen = x;
    for (const ch of text) {
      const g = atlas.glyphs[ch] ?? atlas.glyphs['?'];
      if (!g) continue;
      if (g.w > 0 && g.cell !== undefined) {
        const cellX = (g.cell % atlas.cols) * atlas.cellW + 1;
        const cellY = Math.floor(g.cell / atlas.cols) * atlas.cellH + 1;
        const dx = Math.round(pen + g.ox);
        const dy = Math.round(yAscTop + g.oy);
        for (let yy = 0; yy < g.h; yy++) {
          const sy = cellY + yy;
          const ty = dy + yy;
          if (ty < 0 || ty >= CARD_H) continue;
          for (let xx = 0; xx < g.w; xx++) {
            const a = alpha[sy * atlas.atlasW + cellX + xx] / 255;
            if (a > 0) cv.blend(dx + xx, ty, color, a);
          }
        }
      }
      pen += g.adv + spacing;
    }
    return pen - (text.length ? spacing : 0);
  }

  ellipsize(text: string, key: string, maxW: number): string {
    if (this.width(text, key) <= maxW) return text;
    let t = text;
    while (t.length && this.width(t + '…', key) > maxW) t = t.slice(0, -1);
    return t.trimEnd() + '…';
  }
}

// ---- PNG encoding ----

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcData = new Uint8Array(4 + data.length);
  crcData.set(out.subarray(4, 8), 0);
  crcData.set(data, 4);
  dv.setUint32(8 + data.length, crc32(crcData));
  return out;
}

async function deflateZlib(data: Uint8Array): Promise<Uint8Array> {
  const g = globalThis as unknown as {
    CompressionStream?: new (format: string) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
  };
  if (!g.CompressionStream) throw new Error('CompressionStream unavailable in this runtime');
  const cs = new g.CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  void writer.write(data).then(() => writer.close()).catch(() => undefined);
  return streamToBytes(cs.readable);
}

async function encodePng(cv: Canvas): Promise<Uint8Array> {
  // The canvas is opaque by construction, so the PNG is RGB (color
  // type 2) — a quarter less data than RGBA before compression.
  const stride = CARD_W * 3;
  const rgb = new Uint8Array(stride * CARD_H);
  for (let y = 0; y < CARD_H; y++) {
    for (let x = 0; x < CARD_W; x++) {
      const s = (y * CARD_W + x) * 4;
      const d = y * stride + x * 3;
      rgb[d] = cv.px[s];
      rgb[d + 1] = cv.px[s + 1];
      rgb[d + 2] = cv.px[s + 2];
    }
  }
  const raw = new Uint8Array((stride + 1) * CARD_H);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < CARD_H; y++) {
    const row = rgb.subarray(y * stride, (y + 1) * stride);
    // Pick the filter with the smallest sum of |signed filtered byte|
    // (the standard libpng heuristic).
    let bestType = 0;
    let bestScore = Infinity;
    let best: Uint8Array | null = null;
    for (let type = 0; type <= 4; type++) {
      const filt = new Uint8Array(stride);
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= 3 ? row[i - 3] : 0;
        const b = prev[i];
        const c = i >= 3 ? prev[i - 3] : 0;
        let pred = 0;
        if (type === 1) pred = a;
        else if (type === 2) pred = b;
        else if (type === 3) pred = (a + b) >> 1;
        else if (type === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        const v = (row[i] - pred) & 0xff;
        filt[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        best = filt;
      }
    }
    const off = y * (stride + 1);
    raw[off] = bestType;
    raw.set(best as Uint8Array, off + 1);
    prev.set(row);
  }
  const idat = await deflateZlib(raw);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, CARD_W);
  dv.setUint32(4, CARD_H);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB (the canvas is opaque)
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ---- the card spec + renderer ----

export interface CardChip {
  text: string;
  tone: 'teal' | 'amber' | 'plain';
}

export interface CardSpec {
  kind: 'account' | 'wallet' | 'usage' | 'family';
  /** Header label, drawn letterspaced at the right: ACCOUNT CARD etc. */
  headerLabel: string;
  hue: number;
  seed: Uint8Array;
  /** Letter-in-circle identity mark. */
  letter: string;
  title: string;
  /** Optional mono line drawn first under the title (an address —
   *  mono so the full string always fits untruncated). */
  monoLine?: string;
  /** Body lines (regular 29), drawn under the title. */
  lines: string[];
  /** Optional bold-44 statement line (a balance, a big count). */
  bigLine?: string;
  chips: CardChip[];
  /** Mono stats row above the footer. */
  stats: string;
  /** Footer mode: LIVE in teal, SANDBOX in amber — always explicit. */
  modeLabel: string;
  modeTone: 'teal' | 'amber';
  /** Mono footer note beside the mode label (short id / period). */
  footNote: string;
  /** Sandbox banner text; present only on test-mode cards. */
  banner?: string;
}

const DOMAIN = 'coffer.pocketnova.app';

export async function renderCard(spec: CardSpec): Promise<Uint8Array> {
  const fonts = await decodeFonts();
  const pen = new TextPen(fonts);
  const cv = new Canvas();
  gradientBg(cv, spec.hue);
  lattice(cv, spec.seed, spec.hue);
  frame(cv);

  // Header (render-passport.py draw_header geometry).
  familyMark(cv, 66, 58, 38);
  pen.draw(cv, 120, 63, 'COFFER', 'bold:30', WHITE);
  const labelW = pen.width(spec.headerLabel, 'bold:19', 6);
  pen.draw(cv, CARD_W - 66 - labelW, 68, spec.headerLabel, 'bold:19', TEAL_LIGHT, 6);
  // Teal rule.
  for (let x = 66; x <= CARD_W - 66; x++) {
    cv.blend(x, 122, TEAL, 128 / 255);
    cv.blend(x, 123, TEAL, 128 / 255);
  }

  let contentTop = 166;
  if (spec.banner) {
    const bw = pen.width(spec.banner, 'bold:19', 2) + 36;
    fillRoundRect(cv, 66, 140, 66 + bw, 176, 18, AMBER_BG, 1);
    strokeRoundRect(cv, 66, 140, 66 + bw, 176, 18, AMBER, 0.9, 1);
    pen.draw(cv, 66 + 18, 148, spec.banner, 'bold:19', AMBER_LIGHT, 2);
    contentTop = 218;
  }

  // Letter-in-circle + title.
  const circleCy = contentTop + 34;
  strokeCircle(cv, 100, circleCy, 34, TEAL_LIGHT, 1, 3);
  const letter = (spec.letter || 'C').toUpperCase();
  const lw = pen.width(letter, 'bold:36');
  pen.draw(cv, 100 - lw / 2, circleCy - 24, letter, 'bold:36', WHITE);
  const title = pen.ellipsize(spec.title, 'bold:56', CARD_W - 66 - 158);
  pen.draw(cv, 158, circleCy - 34, title, 'bold:56', WHITE);

  // Pitches are sized so the tallest stack (monoLine + 2 lines +
  // bigLine + chips) still clears the fixed stats row at 472 — the
  // wallet card with a live balance is that stack, and at the old
  // pitches its chips landed on the stats text.
  let cursor = contentTop + 96;
  if (spec.monoLine) {
    pen.draw(cv, 66, cursor + 4, pen.ellipsize(spec.monoLine, 'mono:22', CARD_W - 132), 'mono:22', BODY);
    cursor += 36;
  }
  for (const line of spec.lines) {
    const maxW = cursor < 400 ? 690 : CARD_W - 132;
    pen.draw(cv, 66, cursor, pen.ellipsize(line, 'regular:29', maxW), 'regular:29', BODY);
    cursor += 35;
  }
  if (spec.bigLine) {
    cursor += 4;
    pen.draw(cv, 66, cursor, pen.ellipsize(spec.bigLine, 'bold:44', CARD_W - 132), 'bold:44', WHITE);
    cursor += 48;
  }
  if (spec.chips.length) {
    cursor += 6;
    let cx = 66;
    for (const chip of spec.chips.slice(0, 6)) {
      const label = chip.text.slice(0, 30);
      const tw = pen.width(label, 'regular:21');
      const chipW = tw + 34;
      if (cx + chipW > CARD_W - 66) break;
      if (chip.tone === 'teal') {
        fillRoundRect(cv, cx, cursor, cx + chipW, cursor + 40, 20, [10, 26, 24], 1);
        strokeRoundRect(cv, cx, cursor, cx + chipW, cursor + 40, 20, TEAL, 160 / 255, 1);
        pen.draw(cv, cx + 17, cursor + 8, label, 'regular:21', TEAL_LIGHT);
      } else if (chip.tone === 'amber') {
        fillRoundRect(cv, cx, cursor, cx + chipW, cursor + 40, 20, AMBER_BG, 1);
        strokeRoundRect(cv, cx, cursor, cx + chipW, cursor + 40, 20, AMBER, 200 / 255, 1);
        pen.draw(cv, cx + 17, cursor + 8, label, 'regular:21', AMBER_LIGHT);
      } else {
        fillRoundRect(cv, cx, cursor, cx + chipW, cursor + 40, 20, CHIP_BG, 1);
        strokeRoundRect(cv, cx, cursor, cx + chipW, cursor + 40, 20, CHIP_BORDER, 1, 1);
        pen.draw(cv, cx + 17, cursor + 8, label, 'regular:21', CHIP_TEXT);
      }
      cx += chipW + 10;
    }
    cursor += 40;
  }

  // Stats row + footer (passport geometry).
  if (spec.stats) {
    pen.draw(cv, 66, 472, pen.ellipsize(spec.stats.toUpperCase(), 'mono:23', CARD_W - 132), 'mono:23', MUTED);
  }
  const modeColor = spec.modeTone === 'amber' ? AMBER_LIGHT : TEAL_LIGHT;
  fillCircle(cv, 72, 558, 6, modeColor);
  pen.draw(cv, 88, 547, spec.modeLabel, 'bold:21', modeColor);
  if (spec.footNote) {
    const modeW = pen.width(spec.modeLabel, 'bold:21');
    pen.draw(cv, 88 + modeW + 30, 549, spec.footNote, 'mono:22', modeColor);
  }
  const domW = pen.width(DOMAIN, 'regular:21');
  pen.draw(cv, CARD_W - 66 - domW, 548, DOMAIN, 'regular:21', FAINT);

  return encodePng(cv);
}

/** Base64 for MCP image content (chunked btoa — no Buffer in Workers). */
export function bytesToBase64(bytes: Uint8Array): string {
  const g = globalThis as unknown as { btoa(s: string): string };
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return g.btoa(bin);
}
