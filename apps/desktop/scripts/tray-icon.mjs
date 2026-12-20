// Draws the menu bar icon (S6-04) from the logo in apps/ui/src/flow.svg: the same stroke as a
// macOS template image, black with alpha, at 1x and 2x. Run it after the logo changes:
// `node scripts/tray-icon.mjs`; the PNG files are committed in resources/tray/.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

// The logo path in its 40×26 viewBox, with the smooth segments written out as plain cubics.
const segments = [
  [[11, 5], [6.6, 5], [3.5, 8.4], [3.5, 13]],
  [[3.5, 13], [3.5, 17.6], [6.6, 21], [11, 21]],
  [[11, 21], [17, 21], [23, 5], [29, 5]],
  [[29, 5], [33.4, 5], [36.5, 8.4], [36.5, 13]],
  [[36.5, 13], [36.5, 17.6], [33.4, 21], [29, 21]],
  [[29, 21], [23, 21], [17, 5], [11, 5]],
];
const stroke = 3.6;
const cubic = ([a, b, c, d], t) => {
  const u = 1 - t;
  return [0, 1].map(i => u * u * u * a[i] + 3 * u * u * t * b[i] + 3 * u * t * t * c[i] + t * t * t * d[i]);
};
const points = segments.flatMap(segment => Array.from({ length: 200 }, (_, step) => cubic(segment, step / 200)));

function render(height) {
  const scale = height / 26;
  const width = Math.ceil(40 * scale);
  const half = (stroke * scale) / 2;
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Four samples per pixel smooth the edge.
      let cover = 0;
      for (const [dx, dy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
        const px = (x + dx) / scale;
        const py = (y + dy) / scale;
        let nearest = Infinity;
        for (const [qx, qy] of points) nearest = Math.min(nearest, Math.hypot(px - qx, py - qy));
        if (nearest * scale <= half) cover += 0.25;
      }
      pixels.writeUInt32BE(Math.round(cover * 255), (y * width + x) * 4);
    }
  }
  return png(width, height, pixels);
}

function png(width, height, rgba) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: height }, (_, y) =>
    Buffer.concat([Buffer.from([0]), rgba.subarray(y * width * 4, (y + 1) * width * 4)])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const folder = join(import.meta.dirname, '..', 'resources', 'tray');
mkdirSync(folder, { recursive: true });
// The name ending in Template makes macOS tint it for light and dark menu bars.
writeFileSync(join(folder, 'flowTemplate.png'), render(16));
writeFileSync(join(folder, 'flowTemplate@2x.png'), render(32));
