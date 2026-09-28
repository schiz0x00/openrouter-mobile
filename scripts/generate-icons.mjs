/**
 * Generates the app icon set with zero third-party dependencies.
 *
 * The mark is a "route" glyph — two terminals joined by a link — rendered in the
 * OpenRouter chartreuse on the near-black teal ground taken from the OpenRouter
 * web design tokens (`--background: hsl(197.1 53.8% 2.5%)`, `--primary: hsl(72.9 100% 50%)`).
 *
 * Run with: node scripts/generate-icons.mjs
 */

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const GROUND = [0x03, 0x08, 0x0a]; // #03080A
const CHARTREUSE = [0xc8, 0xff, 0x00]; // #C8FF00
const CHARTREUSE_DIM = [0x7a, 0x9c, 0x1f];

/* ------------------------------------------------------------------ PNG ---- */

function crc32(buf) {
  let c;
  const table =
    crc32.table ??
    (crc32.table = (() => {
      const t = new Int32Array(256);
      for (let n = 0; n < 256; n++) {
        c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c;
      }
      return t;
    })());
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** @param {Uint8Array} rgba row-major RGBA, length = w*h*4 */
function encodePng(rgba, w, h) {
  const stride = w * 4;
  // Per-scanline filter byte. Filter 1 (Sub) compresses smooth gradients well.
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (stride + 1);
    raw[o] = 1;
    for (let x = 0; x < stride; x++) {
      const cur = rgba[y * stride + x];
      const left = x >= 4 ? rgba[y * stride + x - 4] : 0;
      raw[o + 1 + x] = (cur - left) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* -------------------------------------------------------------- Canvas ---- */

/** Signed-distance helpers, all in normalised 0..1 icon space. */
const roundRectSdf = (px, py, cx, cy, hw, hh, r) => {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
};

const circleSdf = (px, py, cx, cy, r) => Math.hypot(px - cx, py - cy) - r;

/** Distance from point p to segment ab. */
const segmentSdf = (px, py, ax, ay, bx, by) => {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy)));
  return Math.hypot(wx - vx * t, wy - vy * t);
};

/** Smooth 0..1 coverage from a signed distance, with a ~1.5px feather. */
const coverage = (d, feather) => Math.min(1, Math.max(0, 0.5 - d / feather));

const over = (dst, src, alpha) => [
  src[0] * alpha + dst[0] * (1 - alpha),
  src[1] * alpha + dst[1] * (1 - alpha),
  src[2] * alpha + dst[2] * (1 - alpha),
];

/**
 * @param {number} size   output pixel dimension
 * @param {object} opts   { inset, background, transparent }
 */
function renderIcon(size, opts = {}) {
  const { inset = 0, background = GROUND, transparent = false } = opts;
  // Subsamples per axis, accumulated and composited ONCE per pixel.
  const SS = 3;
  const px = new Uint8Array(size * size * 4);

  // Mark geometry, in normalised units relative to the full canvas.
  const S = 1 - inset * 2; // scale of the mark
  const toX = (u) => inset + u * S;
  const toY = (v) => inset + v * S;

  const plateHalf = 0.5 - inset;
  const plateRadius = 0.2237; // iOS "squircle"-ish corner, expressed on the unit square

  // Route glyph: an entry node bottom-left, an exit node top-right, linked by a
  // diagonal — the "router" idea, legible at 40px.
  const rNode = 0.088;
  const nodes = [
    { x: toX(0.315), y: toY(0.685), r: rNode, colour: CHARTREUSE },
    { x: toX(0.685), y: toY(0.315), r: rNode, colour: CHARTREUSE },
  ];
  const linkA = { x: toX(0.375), y: toY(0.625), x2: toX(0.625), y2: toY(0.375) };
  const linkWidth = 0.062;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = transparent ? 0 : background[0];
      let g = transparent ? 0 : background[1];
      let b = transparent ? 0 : background[2];
      let a = transparent ? 0 : 1;

      if (!transparent) {
        // Rounded plate with a soft edge.
        const u = (x + 0.5) / size;
        const v = (y + 0.5) / size;
        const dPlate = roundRectSdf(u, v, 0.5, 0.5, plateHalf, plateHalf, plateRadius);
        const cov = coverage(dPlate, 1.5 / size);
        if (cov < 1) {
          r = r * (1 - cov);
          g = g * (1 - cov);
          b = b * (1 - cov);
          a = a * (1 - cov);
        }
      }

      // Supersampling, done properly: each shape's coverage is ACCUMULATED
      // across the SS x SS block and composited once, at the block's mean
      // coverage. Compositing each sub-sample straight onto the destination
      // instead dilates every edge by up to a whole sub-pixel — three times
      // over — which is not anti-aliasing, it is a blur, and it makes the
      // small ring nodes read fatter at 40px than they are.
      const samples = SS * SS;
      let covLink = 0;
      const covNodes = nodes.map(() => 0);

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = (x + (sx + 0.5) / SS) / size;
          const v = (y + (sy + 0.5) / SS) / size;

          // Link
          const dLink = segmentSdf(u, v, linkA.x, linkA.y, linkA.x2, linkA.y2) - linkWidth / 2;
          covLink += coverage(dLink, 1.2 / size);

          // Nodes, drawn as rings so the link reads as passing through them.
          // `max`, not `min`: a point outside both circles must land OUTSIDE the
          // ring, which is what keeps the plate from flooding.
          for (let i = 0; i < nodes.length; i++) {
            const n = nodes[i];
            const dOuter = circleSdf(u, v, n.x, n.y, n.r);
            const dInner = circleSdf(u, v, n.x, n.y, n.r * 0.5);
            const ring = Math.max(dOuter, -dInner);
            covNodes[i] += coverage(ring, 1.2 / size);
          }
        }
      }

      covLink /= samples;
      for (let i = 0; i < nodes.length; i++) {
        const mean = covNodes[i] / samples;
        if (mean > 0) [r, g, b] = over([r, g, b], nodes[i].colour, mean);
      }
      if (covLink > 0) [r, g, b] = over([r, g, b], CHARTREUSE_DIM, covLink);

      const o = (y * size + x) * 4;
      px[o] = Math.round(r);
      px[o + 1] = Math.round(g);
      px[o + 2] = Math.round(b);
      px[o + 3] = Math.round(a * 255);
    }
  }
  return encodePng(px, size, size);
}

/* ---------------------------------------------------------------- write ---- */

mkdirSync(resolve(ROOT, 'assets'), { recursive: true });

const targets = [
  ['assets/icon.png', 1024, {}],
  ['assets/adaptive-icon.png', 1024, { inset: 0.155 }],
  ['assets/splash-icon.png', 512, { inset: 0.04, transparent: true }],
  ['assets/favicon.png', 64, { inset: 0.02 }],
];

for (const [file, size, opts] of targets) {
  const buf = renderIcon(size, opts);
  writeFileSync(resolve(ROOT, file), buf);
  console.log(`wrote ${file} (${size}x${size}, ${(buf.length / 1024).toFixed(1)} KiB)`);
}
