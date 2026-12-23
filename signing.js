// Pure helpers, kept free of React Native imports so `npm test` can run them in Node.

export const DEFAULT_SIG_WIDTH = 0.28;

export const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// Keeps the signature fully inside the page. x/y are the signature CENTER as page fractions.
export function clampPlacement(p, pageRect, aspect) {
  if (!p) return p;
  const width = clamp(p.width || DEFAULT_SIG_WIDTH, 0.08, 0.8);
  if (!pageRect || !pageRect.width || !pageRect.height) return { ...p, width };
  const halfW = Math.min(0.5, width / 2);
  const heightFrac = (width * pageRect.width) / Math.max(aspect || 1, 0.05) / pageRect.height;
  const halfH = Math.min(0.5, heightFrac / 2);
  return { ...p, width, x: clamp(p.x, halfW, 1 - halfW), y: clamp(p.y, halfH, 1 - halfH) };
}

const pageAngle = (page) => ((page.getRotation().angle % 360) + 360) % 360;

// Page size as the viewer shows it: visible (crop) box, with /Rotate applied.
export function getVisualPageSize(page) {
  const { width, height } = page.getCropBox();
  return pageAngle(page) % 180 ? { width: height, height: width } : { width, height };
}

// Turns an on-screen placement into pdf-lib drawImage options. Scanned PDFs are often stored
// sideways with a /Rotate flag, so the image has to be moved and turned to match.
export function getDrawOptions(page, placement, aspect) {
  const box = page.getCropBox();
  const angle = pageAngle(page);
  const view = getVisualPageSize(page);
  let width = view.width * placement.width;
  let height = width / aspect;
  if (height > view.height) { height = view.height; width = height * aspect; }
  if (width > view.width) { width = view.width; height = width / aspect; }
  // Bottom-left corner of the signature as seen on screen, y pointing up.
  const left = clamp(placement.x * view.width - width / 2, 0, view.width - width);
  const bottom = clamp(view.height - placement.y * view.height - height / 2, 0, view.height - height);
  const [x, y] = {
    0: [left, bottom],
    90: [box.width - bottom, left],
    180: [box.width - left, box.height - bottom],
    270: [bottom, box.height - left],
  }[angle] || [left, bottom];
  return { x: box.x + x, y: box.y + y, width, height, angle };
}

// Runs inside the hidden WebView, so it is ES5 source text (Hermes cannot print function source).
// Makes the paper of a signature photo transparent. Brightness is compared with the paper around
// each pixel, so shadows on the sheet do not end up in the signature.
// Images that already have transparency are left untouched.
export const REMOVE_PAPER_SOURCE = `function removePaper(px, w, h) {
  var i, x, y, clear = 0, total = w * h;
  for (i = 3; i < px.length; i += 4) if (px[i] < 128) clear += 1;
  if (clear > total * 0.02) return;
  var cell = Math.max(8, Math.ceil(Math.max(w, h) / 16));
  var cols = Math.ceil(w / cell), rows = Math.ceil(h / cell), paper = [];
  function light(p) { return Math.min(px[p], px[p + 1], px[p + 2]); }
  for (var r = 0; r < rows; r += 1) {
    for (var c = 0; c < cols; c += 1) {
      var hist = [], n = 0;
      for (i = 0; i < 256; i += 1) hist[i] = 0;
      for (y = r * cell; y < Math.min(h, (r + 1) * cell); y += 2) {
        for (x = c * cell; x < Math.min(w, (c + 1) * cell); x += 2) { hist[light((y * w + x) * 4)] += 1; n += 1; }
      }
      var seen = 0, level = 255;
      while (level > 0 && (seen += hist[level]) < n * 0.2) level -= 1;
      paper.push(Math.max(1, level));
    }
  }
  for (y = 0; y < h; y += 1) {
    var gy = Math.min(rows - 1, Math.max(0, (y + 0.5) / cell - 0.5)), r0 = Math.floor(gy), r1 = Math.min(rows - 1, r0 + 1), fy = gy - r0;
    for (x = 0; x < w; x += 1) {
      var gx = Math.min(cols - 1, Math.max(0, (x + 0.5) / cell - 0.5)), c0 = Math.floor(gx), c1 = Math.min(cols - 1, c0 + 1), fx = gx - c0;
      var bg = (paper[r0 * cols + c0] * (1 - fx) + paper[r0 * cols + c1] * fx) * (1 - fy)
        + (paper[r1 * cols + c0] * (1 - fx) + paper[r1 * cols + c1] * fx) * fy;
      var p = (y * w + x) * 4;
      var ink = Math.min(1, Math.max(0, (1 - light(p) / bg - 0.18) / 0.22));
      px[p + 3] = Math.round(px[p + 3] * ink);
    }
  }
}`;
