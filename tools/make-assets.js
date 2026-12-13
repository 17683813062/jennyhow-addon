/**
 * 生成插件所需的两张图片资源（零依赖手写 PNG 编码器）。
 *
 *   node tools/make-assets.js
 *
 * 产出：
 *   src/assets/logo.png       512×512 图标（深色底 + 播放三角）
 *   src/assets/background.png 1280×720 背景（渐变 + 播放三角）
 *
 * 为什么手写编码器：避免为两张图引入 canvas / sharp 这类重依赖，
 * 保证 CI 里 npm install 只有零运行时依赖。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ---------- 最小 PNG 编码器 ---------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** pixels: Uint8Array RGBA，长度 = w*h*4 */
function encodePNG(w, h, pixels) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type: RGBA
  ihdr[10] = 0;  // compression
  ihdr[11] = 0;  // filter
  ihdr[12] = 0;  // interlace

  // 每行前面加一个 filter 字节(0 = None)
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) {
    const rowStart = y * (w * 4 + 1);
    raw[rowStart] = 0;
    pixels.copy
      ? pixels.copy(raw, rowStart + 1, y * w * 4, (y + 1) * w * 4)
      : Buffer.from(pixels.subarray(y * w * 4, (y + 1) * w * 4)).copy(raw, rowStart + 1);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- 绘图辅助 ---------- */
function makeCanvas(w, h) {
  const px = Buffer.alloc(w * h * 4);
  return {
    w, h, px,
    set(x, y, r, g, b, a = 255) {
      if (x < 0 || y < 0 || x >= w || y >= h) return;
      const i = (y * w + x) * 4;
      // 简单 alpha 混合
      const sa = a / 255;
      px[i] = Math.round(px[i] * (1 - sa) + r * sa);
      px[i + 1] = Math.round(px[i + 1] * (1 - sa) + g * sa);
      px[i + 2] = Math.round(px[i + 2] * (1 - sa) + b * sa);
      px[i + 3] = Math.max(px[i + 3], a);
    },
  };
}

/** 画一个圆角三角播放键 */
function drawPlayButton(c, cx, cy, size, color) {
  const h = size;
  const w = size * 0.86;
  const left = cx - w / 2;
  for (let y = Math.floor(cy - h / 2); y <= Math.ceil(cy + h / 2); y++) {
    for (let x = Math.floor(left); x <= Math.ceil(left + w); x++) {
      const t = (x - left) / w;              // 0..1
      const half = (h / 2) * (1 - t);        // 三角形半高随 x 收缩
      if (t < 0 || t > 1) continue;
      if (Math.abs(y - cy) <= half) {
        // 边缘抗锯齿
        const edge = Math.min(1, (half - Math.abs(y - cy)) * 1.5 + 0.5);
        c.set(x, y, color[0], color[1], color[2], Math.round(255 * Math.min(1, edge)));
      }
    }
  }
}

/** 圆角矩形的有符号距离：内部为负 */
function roundRectSDF(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - (hw - r);
  const qy = Math.abs(y - cy) - (hh - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(qx, qy), 0) - r;
}

function drawLogo() {
  const S = 512;
  const c = makeCanvas(S, S);
  // 深色渐变底
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const t = (x + y) / (2 * S);
      c.set(x, y, Math.round(18 + 30 * t), Math.round(22 + 18 * t), Math.round(38 + 45 * t), 255);
    }
  }
  // 圆角矩形描边（有符号距离场，描边宽度 10）
  const pad = 52, hw = S / 2 - pad, hh = S / 2 - pad, radius = 96, stroke = 10;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const d = roundRectSDF(x + 0.5, y + 0.5, S / 2, S / 2, hw, hh, radius);
      if (d < 0 && d > -stroke) {
        // 边缘 1px 抗锯齿
        const cov = Math.min(1, Math.max(0, (d + stroke) / 1.5));
        c.set(x, y, 233, 69, 96, Math.round(255 * cov));
      }
    }
  }
  drawPlayButton(c, S / 2 + 14, S / 2, 200, [255, 255, 255]);
  return encodePNG(S, S, c.px);
}

function drawBackground() {
  const W = 1280, H = 720;
  const c = makeCanvas(W, H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const tx = x / W, ty = y / H;
      const r = Math.round(16 + 46 * tx + 20 * ty);
      const g = Math.round(20 + 22 * tx + 14 * ty);
      const b = Math.round(40 + 58 * ty + 24 * tx);
      c.set(x, y, r, g, b, 255);
    }
  }
  // 淡淡的斜向条纹
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if ((x + y * 2) % 64 < 2) c.set(x, y, 255, 255, 255, 10);
    }
  }
  drawPlayButton(c, W / 2, H / 2, 300, [255, 255, 255]);
  return encodePNG(W, H, c.px);
}

function main() {
  const dir = path.join(__dirname, '..', 'src', 'assets');
  fs.mkdirSync(dir, { recursive: true });

  const logo = drawLogo();
  fs.writeFileSync(path.join(dir, 'logo.png'), logo);

  const bg = drawBackground();
  fs.writeFileSync(path.join(dir, 'background.png'), bg);

  console.log(`✓ logo.png       ${(logo.length / 1024).toFixed(1)} KB`);
  console.log(`✓ background.png ${(bg.length / 1024).toFixed(1)} KB`);
}

main();
