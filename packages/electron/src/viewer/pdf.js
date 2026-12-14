import { getDocument, GlobalWorkerOptions } from "/pdfjs/pdf.mjs";

const resource = (path) => new URL(path, location.href).href;
const docId = new URL(location.href).searchParams.get("id");
const status = document.querySelector("#page");
const previous = document.querySelector("#previous");
const next = document.querySelector("#next");
const sheet = document.querySelector("#document");
let pageNumber = 1;
let revision = 0;
let pageCount = 0;

window.presentPDF = () => {
  status.textContent = `${pageNumber} / ${pageCount}`;
  document.body.classList.add("ready");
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
  pageCount = pdf.numPages;

  async function render() {
    const ticket = ++revision;
    const page = await pdf.getPage(pageNumber);
    const scale = Math.min(2, Math.max(1, innerWidth - 24) / page.getViewport({ scale: 1 }).width);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width * devicePixelRatio);
    canvas.height = Math.ceil(viewport.height * devicePixelRatio);
    canvas.style.width = viewport.width + "px";
    await page.render({
      canvas,
      viewport,
      transform: [devicePixelRatio, 0, 0, devicePixelRatio, 0, 0],
    }).promise;
    if (ticket !== revision) return;
    sheet.replaceChildren(canvas);
    if (document.body.classList.contains("ready")) window.presentPDF();
    previous.disabled = pageNumber <= 1;
    next.disabled = pageNumber >= pdf.numPages;
    window.pdfResult.resolve();
  }

  await render();
  const update = () => void render().catch((error) => { status.textContent = String(error); });
  previous.onclick = () => { if (pageNumber > 1) { pageNumber--; update(); } };
  next.onclick = () => { if (pageNumber < pdf.numPages) { pageNumber++; update(); } };
  window.addEventListener("resize", update);
} catch (error) {
  status.textContent = String(error);
  window.pdfResult.reject(error);
}
