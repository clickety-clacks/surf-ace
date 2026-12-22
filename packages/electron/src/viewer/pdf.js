import { getDocument, GlobalWorkerOptions } from "/pdfjs/pdf.mjs";

const resource = (path) => new URL(path, location.href).href;
const docId = new URL(location.href).searchParams.get("id");
const sheet = document.querySelector("#document");
const gutter = 12;
let pages = [];
let geometry;
let height = innerHeight;
let pixels = devicePixelRatio;
// The pane's content scale (Font Size): pages wider than the pane scroll sideways.
let contentScale = 1;
window.surfAceScale = (scale) => {
  if (scale === contentScale) return;
  contentScale = scale;
  if (geometry === undefined) return;
  geometry = undefined;
  layout(innerWidth, height, pixels);
};

// The pages form one vertical scroll. Only those near the viewport keep a canvas.
function layout(width, nextHeight, nextPixels) {
  height = nextHeight;
  const next = `${width}/${nextPixels}/${contentScale}`;
  if (geometry === next) return drawNear();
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
    const scale = contentScale * Math.min(2, Math.max(1, width - 2 * gutter) / item.size.getViewport({ scale: 1 }).width);
    item.viewport = item.size.getViewport({ scale });
    item.width = Math.ceil(item.viewport.width * pixels);
    item.height = Math.ceil(item.viewport.height * pixels);
    item.box.style.width = item.width / pixels + "px";
    item.box.style.height = item.height / pixels + "px";
    // Whole device pixels keep the canvas unscaled on screen.
    item.box.style.marginLeft = Math.max(0, Math.round((width * pixels - item.width) / 2)) / pixels + "px";
    item.drawing = undefined;
  }
}

// The requested height can arrive before the page itself is resized.
const viewHeight = () => Math.max(innerHeight, height);

const visible = () => pages.filter(({ box }) => {
  const { top, bottom } = box.getBoundingClientRect();
  return bottom > 0 && top < viewHeight();
});

function drawNear() {
  for (const item of pages) {
    const { top, bottom } = item.box.getBoundingClientRect();
    if (bottom > -viewHeight() && top < 2 * viewHeight()) {
      if (!item.drawing) draw(item);
    } else if (item.task) {
      item.task.cancel();
      item.task = item.drawing = undefined;
      item.box.replaceChildren();
    }
  }
}

function draw(item) {
  if (!item.page) return item.drawing = Promise.resolve();
  item.task?.cancel();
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
    item.box.replaceChildren(canvas);
  }, (error) => {
    if (item.task !== task) return;
    item.box.textContent = String(error);
  });
}

async function drawVisible() {
  const drawings = visible().map(({ drawing }) => drawing);
  await Promise.all(drawings);
  return drawings;
}

// Resolves once every page visible at this size and scroll position is drawn
// and the browser has had a chance to paint it.
window.presentPDF = async (requested) => {
  layout(requested.width, requested.height, requested.pixels);
  let drawings;
  do {
    drawings = await drawVisible();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    // Scrolling or resizing meanwhile can bring in other pages.
  } while (!visible().every(({ drawing }) => drawing && drawings.includes(drawing)));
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
  const loaded = await Promise.all(Array.from({ length: pdf.numPages }, (_, index) => pdf.getPage(index + 1).catch((error) => ({ error }))));
  const readable = loaded.find(({ error }) => !error);
  if (loaded.length && !readable) throw loaded[0].error;
  pages = loaded.map((page) => {
    const box = document.createElement("div");
    box.className = "page";
    if (!page.error) return { page, size: page, box };
    // An unreadable page shows its error, in a box the size of a readable page.
    box.textContent = String(page.error);
    return { size: readable, box };
  });
  sheet.removeAttribute("role");
  sheet.replaceChildren(...pages.map(({ box }) => box));
  layout(innerWidth, innerHeight, devicePixelRatio);
  addEventListener("scroll", drawNear, { passive: true });
  // A taller pane can bring pages into view without a scroll or a new page size.
  addEventListener("resize", drawNear);
  await drawVisible();
  window.pdfResult.resolve();
} catch (error) {
  sheet.textContent = String(error);
  // PDF.js errors are not plain Errors and lose their message on the way to the app.
  window.pdfResult.reject(new Error(error.message));
}
