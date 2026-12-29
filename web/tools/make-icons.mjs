#!/usr/bin/env node
// Draw the PWA icons (a white "#" on aubergine) as PNGs with no dependencies.
//
//   node tools/make-icons.mjs        # writes public/icons/*.png
//
// The output is committed; rerun only to change the artwork.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'public', 'icons');

const BG = [0x4a, 0x15, 0x4b];
const FG = [0xff, 0xff, 0xff];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    rows[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Is unit point (x, y) on the "#" glyph? Two slanted uprights, two bars. */
function onGlyph(x, y, scale) {
  const c = (v) => 0.5 + (v - 0.5) * scale;
  const top = c(0.26);
  const bottom = c(0.74);
  const half = 0.036 * scale;
  if (y >= top && y <= bottom) {
    for (const mid of [c(0.43), c(0.59)]) {
      const cx = mid + (0.5 - y) * 0.16;
      if (Math.abs(x - cx) <= half) return true;
    }
  }
  if (x >= c(0.28) && x <= c(0.74)) {
    for (const mid of [c(0.41), c(0.59)]) if (Math.abs(y - mid) <= half) return true;
  }
  return false;
}

/** Inside a rounded square of corner radius r (unit coordinates)? */
function inRounded(x, y, r) {
  if (r <= 0) return true;
  const dx = Math.max(r - x, x - (1 - r), 0);
  const dy = Math.max(r - y, y - (1 - r), 0);
  return dx * dx + dy * dy <= r * r;
}

/** Render with 4x4 supersampling. `maskable`: full bleed and a smaller glyph. */
function draw(size, { maskable = false } = {}) {
  const radius = maskable ? 0 : 0.22;
  const scale = maskable ? 0.8 : 1;
  const out = Buffer.alloc(size * size * 4);
  const S = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let cover = 0;
      let fg = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const x = (px + (sx + 0.5) / S) / size;
          const y = (py + (sy + 0.5) / S) / size;
          if (!inRounded(x, y, radius)) continue;
          cover += 1;
          if (onGlyph(x, y, scale)) fg += 1;
        }
      }
      const i = (py * size + px) * 4;
      const a = cover / (S * S);
      const f = cover ? fg / cover : 0;
      for (let k = 0; k < 3; k++) out[i + k] = Math.round(BG[k] * (1 - f) + FG[k] * f);
      out[i + 3] = Math.round(a * 255);
    }
  }
  return png(size, out);
}

mkdirSync(outDir, { recursive: true });
const files = {
  'icon-192.png': draw(192),
  'icon-512.png': draw(512),
  'icon-maskable-512.png': draw(512, { maskable: true }),
  'apple-touch-icon.png': draw(180, { maskable: true }), // iOS rounds the corners itself
};
for (const [name, buf] of Object.entries(files)) {
  writeFileSync(join(outDir, name), buf);
  console.log(`wrote public/icons/${name} (${buf.length} bytes)`);
}
