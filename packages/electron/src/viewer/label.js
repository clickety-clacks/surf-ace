// The window and pane label of each pane. It is laid out here, beneath the pane
// views, where assistive technology can read it. Main shows its picture above them.
const labels = new Map();

async function dataUrl(path) {
  const blob = await (await fetch(path)).blob();
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

// A picture cannot load files, so its style carries the fonts.
async function loadLabelStyle() {
  let css = await (await fetch("/label.css")).text();
  for (const [quoted, path] of css.matchAll(/"(\/fonts\/[^"]+)"/g)) css = css.replace(quoted, JSON.stringify(await dataUrl(path)));
  return css;
}
let labelStyle;
const labelFonts = Promise.allSettled([document.fonts.load("400 16px Rajdhani"), document.fonts.load("700 16px Rajdhani")]);

function addLabel(ref) {
  const node = document.createElement("div");
  node.className = "label";
  node.innerHTML = `<div class="notice" role="status"></div>
    <div class="mark"><span class="window"></span><span class="pane-number"></span><span class="pending">Pending name</span></div>`;
  document.querySelector("#labels").append(node);
  const label = { node, ...Object.fromEntries(["notice", "window", "pane-number", "pending"].map((name) => [name, node.querySelector("." + name)])) };
  labels.set(ref, label);
  return label;
}

function layoutLabel(label, state) {
  const size = state.fontSize;
  label.node.style.setProperty("--state", `var(--${state.connection})`);
  // Any text can be in a notice, but not every character can be in the picture's XML.
  const notice = state.notice.toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "\ufffd");
  if (label.notice.textContent !== notice) label.notice.textContent = notice;
  label.notice.hidden = !state.notice;
  const box = label.window.style;
  box.height = box.lineHeight = `${size * 0.4}px`;
  box.fontSize = `${size * 0.28}px`;
  box.padding = `0 ${size * 0.05}px`;
  box.minWidth = `${size * 0.4}px`;
  box.borderWidth = `${Math.max(1, size * 0.025)}px`;
  box.borderRadius = `${size * 0.08}px`;
  box.marginRight = `${size * 0.04}px`;
  label.window.textContent = state.windowLabel ?? "";
  label["pane-number"].style.fontSize = `${size}px`;
  label["pane-number"].textContent = state.windowLabel === undefined ? "" : state.paneLabel ?? "";
  label.pending.hidden = state.windowLabel !== undefined && state.paneLabel !== undefined;
  label.pending.style.fontSize = `${Math.max(13, size * 0.14)}px`;
}

async function drawLabel(node, width, height, scale) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const mark = node.cloneNode(true);
  mark.style.right = mark.style.bottom = "0";
  const frame = document.createElement("div");
  frame.style.cssText = `position: relative; overflow: hidden; width: ${width}px; height: ${height}px; zoom: ${scale}`;
  frame.append(mark);
  const style = await (labelStyle ??= loadLabelStyle().catch((error) => {
    labelStyle = undefined;
    throw error;
  }));
  const picture = new Image();
  picture.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${canvas.width}" height="${canvas.height}">` +
    `<style>${style}</style><foreignObject width="100%" height="100%">` +
    `${new XMLSerializer().serializeToString(frame)}</foreignObject></svg>`);
  await picture.decode();
  canvas.getContext("2d").drawImage(picture, 0, 0);
  return canvas.toDataURL("image/png").split(",")[1];
}

window.renderLabels = async (panes, inset) => {
  for (const [ref, { node }] of labels) {
    if (panes.some((pane) => pane.ref === ref)) continue;
    node.remove();
    labels.delete(ref);
  }
  await labelFonts;
  const pictures = await Promise.all(panes.map(async ({ ref, rect, hidden, label: state }) => {
    const label = labels.get(ref) ?? addLabel(ref);
    layoutLabel(label, state);
    label.node.hidden = false;
    const natural = label.node.getBoundingClientRect();
    label.node.hidden = hidden;
    label.node.style.right = `${innerWidth - rect.x - rect.width + inset}px`;
    label.node.style.bottom = `${innerHeight - rect.y - rect.height + inset}px`;
    const width = Math.min(Math.ceil(natural.width), Math.max(0, rect.width - 2 * inset));
    const height = Math.min(Math.ceil(natural.height), Math.max(0, rect.height - 2 * inset));
    if (!width || !height) return;
    const scale = devicePixelRatio;
    const key = JSON.stringify([state, width, height, scale]);
    if (label.key !== key) {
      label.key = key;
      label.picture = drawLabel(label.node, width, height, scale);
    }
    try {
      return { ref, width, height, scale, image: await label.picture };
    } catch (error) {
      // The pane keeps its last picture, and the next update draws it again.
      if (label.key === key) label.key = undefined;
      console.error("Pane label:", error);
    }
  }));
  return pictures.filter(Boolean);
};
