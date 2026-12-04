// Draws the helper's icons (no image tools needed): a yellow rounded square with a download arrow.
// node scripts/gen-icon.cjs  ->  assets/icon.png (256) and assets/tray.png (32)
const { PNG } = require('pngjs');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

function draw(size) {
  const png = new PNG({ width: size, height: size });
  const S = 4; // supersampling for smooth edges
  const r = size * 0.22;
  const inBox = (x, y) => {
    const cx = Math.min(Math.max(x, r), size - r), cy = Math.min(Math.max(y, r), size - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  };
  const w = size * 0.1; // stroke width
  const seg = (x, y, ax, ay, bx, by) => {
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(x - (ax + t * dx), y - (ay + t * dy)) <= w / 2;
  };
  const u = size / 24;
  const inArrow = (x, y) => seg(x, y, 12 * u, 5 * u, 12 * u, 14.5 * u) || seg(x, y, 7.5 * u, 10 * u, 12 * u, 14.5 * u) || seg(x, y, 16.5 * u, 10 * u, 12 * u, 14.5 * u) || seg(x, y, 6 * u, 19 * u, 18 * u, 19 * u);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let box = 0, arrow = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const px = x + (sx + 0.5) / S, py = y + (sy + 0.5) / S;
      if (inBox(px, py)) { box++; if (inArrow(px, py)) arrow++; }
    }
    const a = box / (S * S), k = box ? arrow / box : 0;
    const i = (y * size + x) * 4;
    png.data[i] = Math.round(0xff * (1 - k) + 0x1a * k);
    png.data[i + 1] = Math.round(0xd4 * (1 - k) + 0x14 * k);
    png.data[i + 2] = Math.round(0x3b * (1 - k) + 0x08 * k);
    png.data[i + 3] = Math.round(a * 255);
  }
  return PNG.sync.write(png);
}

const out = join(__dirname, '..', 'assets');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'icon.png'), draw(256));
writeFileSync(join(out, 'tray.png'), draw(32));

// Windows icon (.ico) with every size Windows asks for (taskbar, title bar, Start, desktop), each drawn at its size.
const sizes = [16, 20, 24, 32, 40, 48, 64, 256];
const pngs = sizes.map(draw);
const head = Buffer.alloc(6 + 16 * sizes.length);
head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
let offset = head.length;
sizes.forEach((s, i) => {
  const e = 6 + 16 * i;
  head.writeUInt8(s >= 256 ? 0 : s, e); head.writeUInt8(s >= 256 ? 0 : s, e + 1);
  head.writeUInt8(0, e + 2); head.writeUInt8(0, e + 3);
  head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
  head.writeUInt32LE(pngs[i].length, e + 8); head.writeUInt32LE(offset, e + 12);
  offset += pngs[i].length;
});
writeFileSync(join(out, 'icon.ico'), Buffer.concat([head, ...pngs]));
console.log('icons written to', out);
