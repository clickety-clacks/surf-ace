import { markdownToHtml } from "../renderer/markdown.js";

declare global {
  interface Window { fileResult: { resolve: () => void; reject: (error: unknown) => void }; }
}

const host = document.querySelector<HTMLElement>("#content")!;
const args = new URL(location.href).searchParams;
const kind = args.get("kind");
const url = "/assets/" + encodeURIComponent(args.get("id") ?? "");
host.classList.add("content-" + kind);
// The pane's content scale (Font Size): larger text and pictures, as before the redesign.
(window as unknown as { surfAceScale: (scale: number) => void }).surfAceScale = (scale) => {
  document.documentElement.style.setProperty("--surf-ace-content-scale", String(scale));
};

async function response() {
  const result = await fetch(url);
  if (!result.ok) throw new Error("Saved content unavailable");
  return result;
}

async function render() {
  if (kind === "markdown") {
    const article = document.createElement("article");
    article.innerHTML = markdownToHtml(await (await response()).text());
    host.append(article);
    return;
  }
  if (kind === "image") {
    const image = new Image();
    image.src = url;
    await image.decode();
    host.append(image);
    return;
  }
  if (kind === "video") {
    const video = document.createElement("video");
    video.controls = true;
    video.src = url;
    host.append(video);
    await new Promise<void>((resolve, reject) => {
      video.addEventListener("loadeddata", () => resolve(), { once: true });
      video.addEventListener("error", () => reject(new Error(video.error?.message ?? "Could not load video")), { once: true });
    });
    return;
  }
  const body = await (await response()).text();
  if (!body.trim()) return;
  const style = JSON.parse(body) as { color?: string; grid?: boolean };
  if (style.color) host.style.backgroundColor = style.color;
  if (style.grid) host.classList.add("grid");
}

void render().then(window.fileResult.resolve, (error) => {
  host.textContent = String(error);
  window.fileResult.reject(error);
});
