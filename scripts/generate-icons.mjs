#!/usr/bin/env node
/**
 * Pure-Node zero-dependency PNG icon generator for MuteJot (默记).
 * Generates real RGBA PNG files at exact 16x16, 32x32, 48x48, and 128x128 dimensions
 * using 4x4 supersampled signed-distance-field rendering + Node built-in zlib.deflateSync.
 *
 * Visual motif: Deep midnight rounded squircle (#0b1222) with calm teal/emerald
 * sound-wave / muted caption bars and a crisp white/emerald live highlight dot.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const iconsDir = path.join(root, "extension", "icons");

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function sdRoundedRect(nx, ny, cx, cy, hw, hh, r) {
  const qx = Math.abs(nx - cx) - hw + r;
  const qy = Math.abs(ny - cy) - hh + r;
  const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inDist = Math.min(Math.max(qx, qy), 0);
  return outDist + inDist - r;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function sampleIconPixel(nx, ny) {
  // 1. Deep midnight rounded squircle background (#0b1222 -> #13233d)
  const bgDist = sdRoundedRect(nx, ny, 0.5, 0.5, 0.455, 0.455, 0.215);
  if (bgDist > 0.005) {
    return [0, 0, 0, 0];
  }

  const t = clamp01(nx * 0.35 + ny * 0.65);
  let r = Math.round(11 + (20 - 11) * t);
  let g = Math.round(18 + (38 - 18) * t);
  let b = Math.round(34 + (62 - 34) * t);

  // Subtle top-left teal ambient glow
  const glow = Math.max(0, 1 - Math.hypot(nx - 0.3, ny - 0.3) * 1.8);
  r = Math.min(255, Math.round(r + glow * 8));
  g = Math.min(255, Math.round(g + glow * 34));
  b = Math.min(255, Math.round(b + glow * 38));

  // Crisp subtle inner rim
  if (bgDist > -0.024) {
    r = Math.min(255, r + 20);
    g = Math.min(255, g + 36);
    b = Math.min(255, b + 52);
  }

  // 2. Calm teal/emerald vertical sound-wave bars on top-left (silent listener motif)
  const wave1 = sdRoundedRect(nx, ny, 0.26, 0.36, 0.038, 0.095, 0.036);
  const wave2 = sdRoundedRect(nx, ny, 0.37, 0.36, 0.038, 0.155, 0.036);
  const wave3 = sdRoundedRect(nx, ny, 0.48, 0.36, 0.038, 0.115, 0.036);

  if (wave1 <= 0) {
    r = 45;
    g = 212;
    b = 191; // #2dd4bf teal
  } else if (wave2 <= 0) {
    r = 16;
    g = 185;
    b = 129; // #10b981 emerald
  } else if (wave3 <= 0) {
    r = 52;
    g = 211;
    b = 153; // #34d399 light emerald
  }

  // 3. Crisp highlight beacon dot on top-right (center 0.71, 0.35)
  const dotDist = Math.hypot(nx - 0.71, ny - 0.35);
  if (dotDist < 0.135 && dotDist > 0.095) {
    // Soft emerald halo
    r = Math.round(r * 0.45 + 16 * 0.55);
    g = Math.round(g * 0.45 + 185 * 0.55);
    b = Math.round(b * 0.45 + 129 * 0.55);
  }
  if (dotDist <= 0.092) {
    r = 52;
    g = 211;
    b = 153;
  }
  if (dotDist <= 0.044) {
    r = 248;
    g = 250;
    b = 252;
  }

  // 4. Clean horizontal caption / note lines on lower half
  const cap1 = sdRoundedRect(nx, ny, 0.50, 0.63, 0.285, 0.046, 0.044);
  const cap2 = sdRoundedRect(nx, ny, 0.43, 0.765, 0.215, 0.044, 0.042);

  if (cap1 <= 0) {
    r = 248;
    g = 250;
    b = 252; // #f8fafc
  } else if (cap2 <= 0) {
    r = 94;
    g = 234;
    b = 212; // #5eead4 calm teal accent
  }

  return [r, g, b, 255];
}

function renderIconSize(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = 4;
  const totalSamples = samples * samples;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;

      for (let sy = 0; sy < samples; sy++) {
        const ny = (y + (sy + 0.5) / samples) / size;
        for (let sx = 0; sx < samples; sx++) {
          const nx = (x + (sx + 0.5) / samples) / size;
          const [pr, pg, pb, pa] = sampleIconPixel(nx, ny);
          const alphaWeight = pa / 255;
          sumR += pr * alphaWeight;
          sumG += pg * alphaWeight;
          sumB += pb * alphaWeight;
          sumA += pa;
        }
      }

      const idx = (y * size + x) * 4;
      const avgA = Math.round(sumA / totalSamples);
      if (avgA === 0) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      } else {
        const alphaSum = sumA / 255;
        rgba[idx] = Math.min(255, Math.round(sumR / alphaSum));
        rgba[idx + 1] = Math.min(255, Math.round(sumG / alphaSum));
        rgba[idx + 2] = Math.min(255, Math.round(sumB / alphaSum));
        rgba[idx + 3] = avgA;
      }
    }
  }

  return encodeRgbaPng(size, size, rgba);
}

fs.mkdirSync(iconsDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const outPath = path.join(iconsDir, `icon-${size}.png`);
  const png = renderIconSize(size);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${size}x${size}px, ${png.length} bytes)`);
}
