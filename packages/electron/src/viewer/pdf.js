import { getDocument, GlobalWorkerOptions } from "/pdfjs/pdf.mjs";

const resource = (path) => new URL(path, location.href).href;
const docId = new URL(location.href).searchParams.get("id");
const sheet = document.querySelector("#document");
const gutter = 12;
// CSS pixels at the right edge that a scrollbar may cover.
let scrollbarCover = 16;
let pages = [];
let geometry;
let pixels = devicePixelRatio;

// The pages form one vertical scroll. Only those near the viewport keep a canvas.
function layout(width, nextPixels) {
  const next = `${width}/${nextPixels}`;
  if (geometry === next) return;
  geometry = next;
  pixels = nextPixels;
  const anchor = pages.find(({ box }) => box.getBoundingClientRect().bottom > 0);
  const before = anchor?.box.getBoundingClientRect();
  const bar = scrollbarWidth();
  fit(width - bar);
  // Pages taller than the pane bring a scrollbar, which takes some of the width.
  if (scrollbarWidth() > bar) fit(width - scrollbarWidth());
  // Keep the same place in the same page across a resize.
  if (before?.height) {
    const after = anchor.box.getBoundingClientRect();
    const top = before.top < 0 ? before.top * after.height / before.height : before.top;
    scrollBy(0, after.top - top);
  }
  drawNear();
}

const scrollbarWidth = () => innerWidth - document.documentElement.clientWidth;

function fit(width) {
  for (const item of pages) {
    const scale = Math.min(2, Math.max(1, width - 2 * gutter) / item.page.getViewport({ scale: 1 }).width);
    item.viewport = item.page.getViewport({ scale });
    item.width = Math.ceil(item.viewport.width * pixels);
    item.height = Math.ceil(item.viewport.height * pixels);
    item.box.style.width = item.width / pixels + "px";
    item.box.style.height = item.height / pixels + "px";
    // Whole device pixels keep the canvas unscaled on screen.
    item.box.style.marginLeft = Math.max(0, Math.round((width * pixels - item.width) / 2)) / pixels + "px";
    item.drawing = undefined;
  }
}

const visible = (height = innerHeight * pixels) => pages.filter(({ box }) => {
  const { top, bottom } = box.getBoundingClientRect();
  return bottom > 0 && top * pixels < height;
});

function drawNear() {
  for (const item of pages) {
    const { top, bottom } = item.box.getBoundingClientRect();
    if (bottom > -innerHeight && top < 2 * innerHeight) {
      if (!item.drawing) draw(item);
    } else if (item.drawing || item.canvas) {
      item.task?.cancel();
      item.task = item.drawing = item.canvas = undefined;
      item.drawn = false;
      item.box.replaceChildren();
    }
  }
}

function draw(item) {
  item.task?.cancel();
  item.drawn = false;
  item.error = undefined;
  const canvas = document.createElement("canvas");
  canvas.width = item.width;
  canvas.height = item.height;
  const task = item.task = item.page.render({
    canvas,
    viewport: item.viewport,
    transform: [pixels, 0, 0, pixels, 0, 0],
  });
  item.drawing = task.promise.then(() => {
    if (item.task !== task) return;
    item.canvas = canvas;
    item.drawn = true;
    item.box.replaceChildren(canvas);
  }, (error) => {
    if (item.task !== task) return;
    item.error = error;
    item.box.textContent = String(error);
  });
}

async function drawVisible() {
  await Promise.all(visible().map(({ drawing }) => drawing));
  const failed = visible().find(({ error }) => error);
  if (failed) throw failed.error;
}

window.presentPDF = (requested) => {
  scrollbarCover = requested.scrollbar;
  layout(requested.width, requested.pixels);
  return drawVisible();
};

// What the pane must be showing now: the darkest and lightest pixel in each
// cell of the viewport, taken from the drawn pages. Undefined until all are drawn.
// Takes the pane's and the captured frame's sizes in device pixels. They differ
// when the pane's size is fractional, because Chromium then stretches the frame.
window.pdfPaint = async (pane, frame) => {
  // A frame already on screen can be ahead of this thread's scroll position.
  await new Promise(requestAnimationFrame);
  const shown = visible(pane.height);
  const failed = shown.find(({ error }) => error);
  if (failed) throw failed.error;
  if (!shown.every(({ drawn }) => drawn)) return;
  let view = new OffscreenCanvas(pane.width, pane.height).getContext("2d", { willReadFrequently: true });
  view.fillStyle = getComputedStyle(document.documentElement).backgroundColor;
  view.fillRect(0, 0, pane.width, pane.height);
  // Match the browser's snapping to whole device pixels, which rounds halves up.
  const snap = (value) => Math.round(value * pixels + 0.001);
  for (const { box, canvas } of shown) {
    const { left, top, right, bottom } = box.getBoundingClientRect();
    view.drawImage(canvas, snap(left), snap(top), snap(right) - snap(left), snap(bottom) - snap(top));
  }
  if (frame.width !== pane.width || frame.height !== pane.height) {
    const stretched = new OffscreenCanvas(frame.width, frame.height).getContext("2d", { willReadFrequently: true });
    stretched.imageSmoothingQuality = "high";
    stretched.drawImage(view.canvas, 0, 0, frame.width, frame.height);
    view = stretched;
  }
  const width = Math.max(1, Math.round(frame.width - scrollbarCover * pixels));
  const height = frame.height;
  const { data } = view.getImageData(0, 0, width, height);
  const cell = Math.max(16, Math.ceil(Math.sqrt(width * height / 4096)));
  const points = [];
  const colors = [];
  for (let top = 0; top < height; top += cell) {
    for (let left = 0; left < width; left += cell) {
      let darkest, lightest, low = Infinity, high = -1;
      for (let y = top; y < Math.min(top + cell, height); y++) {
        for (let x = left; x < Math.min(left + cell, width); x++) {
          const offset = (y * width + x) * 4;
          const light = data[offset] + data[offset + 1] + data[offset + 2];
          if (light < low) { low = light; darkest = [x, y, offset]; }
          if (light > high) { high = light; lightest = [x, y, offset]; }
        }
      }
      for (const [x, y, offset] of [darkest, lightest]) {
        points.push(x, y);
        colors.push(data[offset], data[offset + 1], data[offset + 2]);
      }
    }
  }
  return { width, height, stretched: view.canvas.width !== pane.width || view.canvas.height !== pane.height, points, colors };
};

// Reads an image's pixels as sRGB, converting from its embedded color profile.
window.pdfColors = async (png) => {
  const image = await createImageBitmap(await (await fetch("data:image/png;base64," + png)).blob());
  const view = new OffscreenCanvas(image.width, image.height).getContext("2d", { willReadFrequently: true });
  view.drawImage(image, 0, 0);
  return Array.from(view.getImageData(0, 0, image.width, image.height).data).filter((_, index) => index % 4 !== 3);
};

try {
  const worker = new Worker(resource("/pdfjs/pdf.worker.mjs"), { type: "module" });
  worker.addEventListener("error", () => window.pdfResult.reject(new Error("PDF worker failed to load")), { once: true });
  GlobalWorkerOptions.workerPort = worker;
  const pdf = await getDocument({
    data: await fetch(resource("/assets/" + encodeURIComponent(docId))).then((response) => {
      if (!response.ok) throw new Error("Saved PDF unavailable");
      return response.arrayBuffer();
    }),
    standardFontDataUrl: resource("/fonts/"),
    cMapUrl: resource("/cmaps/"),
    cMapPacked: true,
    wasmUrl: resource("/wasm/"),
  }).promise;
  const loaded = await Promise.all(Array.from({ length: pdf.numPages }, (_, index) => pdf.getPage(index + 1)));
  pages = loaded.map((page) => {
    const box = document.createElement("div");
    box.className = "page";
    return { page, box };
  });
  sheet.removeAttribute("role");
  sheet.replaceChildren(...pages.map(({ box }) => box));
  layout(innerWidth, devicePixelRatio);
  addEventListener("scroll", drawNear, { passive: true });
  // A taller pane can bring pages into view without a scroll or a new page size.
  addEventListener("resize", drawNear);
  await drawVisible();
  window.pdfResult.resolve();
} catch (error) {
  sheet.textContent = String(error);
  window.pdfResult.reject(error);
}
