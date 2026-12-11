const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const W = 256;
const H = 256;
const raw = Buffer.alloc(H * (1 + W * 4));

function setPixel(x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const idx = y * (1 + W * 4) + 1 + x * 4;
  raw[idx] = r;
  raw[idx + 1] = g;
  raw[idx + 2] = b;
  raw[idx + 3] = a;
}

function fillRect(x0, y0, w, h, r, g, b, a = 255) {
  for (let y = Math.floor(y0); y < Math.floor(y0 + h); y++) {
    for (let x = Math.floor(x0); x < Math.floor(x0 + w); x++) {
      setPixel(x, y, r, g, b, a);
    }
  }
}

function fillRoundedRect(x0, y0, w, h, rad, r, g, b, a = 255) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const dx = Math.max(x0 + rad - x, 0, x - (x0 + w - 1 - rad));
      const dy = Math.max(y0 + rad - y, 0, y - (y0 + h - 1 - rad));
      if (dx * dx + dy * dy <= rad * rad) setPixel(x, y, r, g, b, a);
    }
  }
}

// 1. Background rounded tile (#0f172a) with subtle cyan border (#38bdf8)
fillRoundedRect(8, 8, 240, 240, 38, 56, 189, 248, 255);
fillRoundedRect(14, 14, 228, 228, 34, 15, 23, 42, 255);

// 2. Subtle dot grid
for (let y = 34; y < 224; y += 22) {
  for (let x = 34; x < 224; x += 22) {
    fillRect(x, y, 2, 2, 51, 65, 85, 255);
  }
}

// 3. Orthogonal connector between top-left card and bottom-right card (#38bdf8)
fillRect(126, 86, 48, 6, 56, 189, 248, 255);
fillRect(168, 86, 6, 54, 56, 189, 248, 255);
fillRect(114, 134, 60, 6, 56, 189, 248, 255);
// Connector endpoint dots (#22c55e and #eab308)
fillRoundedRect(120, 81, 14, 14, 7, 234, 179, 8, 255);
fillRoundedRect(124, 156, 14, 14, 7, 34, 197, 94, 255);

// 4. Table Card A (top-left)
fillRoundedRect(34, 42, 94, 82, 10, 51, 65, 85, 255);
fillRoundedRect(37, 45, 88, 76, 8, 30, 41, 59, 255);
fillRoundedRect(37, 45, 88, 22, 6, 37, 99, 235, 255);
fillRect(47, 54, 42, 5, 248, 250, 252, 255); // Header title bar
fillRect(47, 78, 16, 6, 234, 179, 8, 255);   // PK badge
fillRect(68, 78, 44, 6, 203, 213, 225, 255); // Col 1
fillRect(47, 94, 64, 5, 148, 163, 184, 255); // Col 2
fillRect(47, 106, 52, 5, 148, 163, 184, 255);// Col 3

// 5. Table Card B (bottom-right)
fillRoundedRect(128, 128, 94, 86, 10, 51, 65, 85, 255);
fillRoundedRect(131, 131, 88, 80, 8, 30, 41, 59, 255);
fillRoundedRect(131, 131, 88, 22, 6, 15, 118, 110, 255);
fillRect(141, 140, 48, 5, 248, 250, 252, 255); // Header title bar
fillRect(141, 164, 16, 6, 34, 197, 94, 255);   // FK badge
fillRect(162, 164, 46, 6, 203, 213, 225, 255); // Col 1
fillRect(141, 180, 62, 5, 148, 163, 184, 255); // Col 2
fillRect(141, 193, 48, 5, 148, 163, 184, 255); // Col 3

// PNG encoding helpers
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA

const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const idat = zlib.deflateSync(raw, { level: 9 });
const png = Buffer.concat([sig, makeChunk("IHDR", ihdr), makeChunk("IDAT", idat), makeChunk("IEND", Buffer.alloc(0))]);

const outPath = path.join(__dirname, "..", "assets", "icon.png");
fs.writeFileSync(outPath, png);
console.log(`Generated ${outPath} (${png.length} bytes)`);