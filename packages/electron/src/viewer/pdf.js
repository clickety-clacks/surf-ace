import { getDocument, GlobalWorkerOptions } from "/pdfjs/pdf.mjs";

const resource = (path) => new URL(path, location.href).href;
const docId = new URL(location.href).searchParams.get("id");
const status = document.querySelector("#page");
const previous = document.querySelector("#previous");
const next = document.querySelector("#next");
const sheet = document.querySelector("#document");
const paint = document.querySelector("#paint");
let pageNumber = 1;
let revision = 0;
let pageCount = 0;
let presentation;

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
  pageCount = pdf.numPages;

  async function render() {
    const ticket = ++revision;
    const requested = presentation;
    const page = await pdf.getPage(pageNumber);
    const width = requested?.width ?? innerWidth;
    const pixels = requested?.pixels ?? devicePixelRatio;
    const scale = Math.min(2, Math.max(1, width - 24) / page.getViewport({ scale: 1 }).width);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width * pixels);
    canvas.height = Math.ceil(viewport.height * pixels);
    canvas.style.width = viewport.width + "px";
    await page.render({
      canvas,
      viewport,
      transform: [pixels, 0, 0, pixels, 0, 0],
    }).promise;
    if (ticket !== revision) return;
    sheet.replaceChildren(canvas);
    if (requested) {
      status.textContent = `${pageNumber} / ${pageCount}`;
      const { value, columns, rows } = requested.marker;
      paint.width = columns;
      paint.height = rows;
      const mark = paint.getContext("2d");
      for (let index = 0; index < columns * rows; index++) {
        mark.fillStyle = value & (1 << index) ? "#fff" : "#000";
        mark.fillRect(index % columns, Math.floor(index / columns), 1, 1);
      }
      paint.style.width = requested.markSize * columns + "px";
      paint.style.height = requested.markSize * rows + "px";
      document.body.classList.add("ready");
    }
    previous.disabled = pageNumber <= 1;
    next.disabled = pageNumber >= pdf.numPages;
    window.pdfResult.resolve();
  }

  window.presentPDF = (requested) => {
    presentation = requested;
    return render();
  };
  await render();
  const update = () => void render().catch((error) => { status.textContent = String(error); });
  previous.onclick = () => { if (pageNumber > 1) { pageNumber--; update(); } };
  next.onclick = () => { if (pageNumber < pdf.numPages) { pageNumber++; update(); } };
} catch (error) {
  status.textContent = String(error);
  window.pdfResult.reject(error);
}
