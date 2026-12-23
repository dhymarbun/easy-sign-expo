import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument, degrees } from 'pdf-lib';
import { REMOVE_PAPER_SOURCE, clampPlacement, getDrawOptions, getVisualPageSize } from './signing.js';

// Maps a point in PDF space to where the viewer shows it (y down, from the top-left).
const toScreen = (x, y, w, h, angle) => ({
  0: [x, h - y], 90: [y, x], 180: [w - x, y], 270: [h - y, w - x],
}[angle]);

test('signature lands where it was placed, on every page rotation', async () => {
  const doc = await PDFDocument.create();
  for (const angle of [0, 90, 180, 270]) {
    const page = doc.addPage([600, 800]);
    page.setCropBox(20, 30, 500, 700);
    page.setRotation(degrees(angle));
    const view = getVisualPageSize(page);
    const o = getDrawOptions(page, { x: 0.7, y: 0.8, width: 0.3 }, 3);
    // Centre of the drawn image after rotating it around its own bottom-left corner.
    const t = (o.angle * Math.PI) / 180;
    const cx = o.x + (o.width / 2) * Math.cos(t) - (o.height / 2) * Math.sin(t);
    const cy = o.y + (o.width / 2) * Math.sin(t) + (o.height / 2) * Math.cos(t);
    const [sx, sy] = toScreen(cx - 20, cy - 30, 500, 700, angle);
    assert.ok(Math.abs(sx - view.width * 0.7) < 1e-6, `x at ${angle}`);
    assert.ok(Math.abs(sy - view.height * 0.8) < 1e-6, `y at ${angle}`);
  }
});

test('placement stays inside the page', () => {
  const p = clampPlacement({ x: 1, y: 1, width: 0.4 }, { width: 100, height: 100 }, 2);
  assert.deepEqual([p.x, p.y], [0.8, 0.9]);
});

const removePaper = new Function(`${REMOVE_PAPER_SOURCE}; return removePaper;`)();

test('shadowed paper becomes transparent and ink stays', () => {
  const w = 200, h = 100, px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
    const ink = y >= 48 && y < 52 && x > 20 && x < 180;
    const shade = 1 - (x / w) * 0.5;
    px.set([ink ? 30 : 240 * shade, ink ? 40 : 230 * shade, ink ? 110 * shade : 215 * shade, 255], (y * w + x) * 4);
  }
  removePaper(px, w, h);
  const alpha = (x, y) => px[(y * w + x) * 4 + 3];
  for (const x of [2, 60, 100, 140, 197]) assert.equal(alpha(x, 10), 0);
  for (const x of [30, 100, 170]) assert.equal(alpha(x, 50), 255);
});

test('images that are already transparent are not changed', () => {
  const px = new Uint8ClampedArray(20 * 20 * 4);
  px.set([200, 200, 200, 255], 0);
  removePaper(px, 20, 20);
  assert.equal(px[3], 255);
});
