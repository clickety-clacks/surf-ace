// The window and pane label of each pane. It is laid out here, beneath the pane
// views, where assistive technology can read it. Main shows its picture above them.
const labels = new Map();

const labelFonts = Promise.allSettled([document.fonts.load("400 16px Rajdhani"), document.fonts.load("700 16px Rajdhani")]);

function addLabel(ref) {
  const node = document.createElement("div");
  node.className = "label";
  node.innerHTML = `<div class="notice" role="status"></div>
    <div class="mark"><span class="window"></span><span class="pane-number"></span><span class="pending">Pending name</span></div>`;
  document.querySelector("#labels").append(node);
  const label = { node, ...Object.fromEntries(["notice", "mark", "window", "pane-number", "pending"].map((name) => [name, node.querySelector("." + name)])) };
  labels.set(ref, label);
  return label;
}

function layoutLabel(label, state) {
  const size = state.fontSize;
  label.node.style.setProperty("--state", `var(--${state.connection})`);
  const notice = state.notice.replace(/\s+/g, " ").trim();
  if (label.notice.textContent !== notice) label.notice.textContent = notice;
  label.notice.hidden = !state.notice;
  // Directly above the controls when they would cover it.
  label.notice.style.marginBottom = `${state.noticeLift ?? 0}px`;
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

// One canvas, with the page's own fonts: a picture that carried its fonts would stay in memory.
const canvas = document.createElement("canvas");
const context = canvas.getContext("2d", { willReadFrequently: true });

// The start of a text that fits the room, with an ellipsis, as the page shows it.
function fit(text, room) {
  if (context.measureText(text).width <= room) return text;
  const letters = Array.from(new Intl.Segmenter().segment(text), ({ segment }) => segment);
  let [low, high] = [0, letters.length - 1];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (context.measureText(letters.slice(0, middle).join("") + "…").width <= room) low = middle;
    else high = middle - 1;
  }
  return letters.slice(0, low).join("") + "…";
}

// Draws the label as it is laid out, from its bottom right corner, in the screen's own pixels.
function drawLabel(label, width, height, scale) {
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const outer = label.node.getBoundingClientRect();
  const x = (value) => canvas.width + (value - outer.right) * scale;
  const y = (value) => canvas.height + (value - outer.bottom) * scale;
  for (const name of ["notice", "window", "pane-number", "pending"]) {
    const node = label[name];
    if (!node.getClientRects().length) continue;
    const style = getComputedStyle(node);
    const px = (property) => (parseFloat(style[property]) || 0) * scale;
    const box = node.getBoundingClientRect();
    context.save();
    context.globalAlpha = Number(style.opacity);
    const [border, radius] = [px("borderTopWidth"), px("borderTopLeftRadius")];
    if (radius) {
      const [left, top, right, bottom] = [x(box.left), y(box.top), x(box.right), y(box.bottom)].map(Math.round);
      const inside = new Path2D();
      inside.roundRect(left + border, top + border, right - left - 2 * border, bottom - top - 2 * border, Math.max(0, radius - border));
      context.fillStyle = style.backgroundColor;
      context.fill(inside);
      if (border) {
        const ring = new Path2D(inside);
        ring.roundRect(left, top, right - left, bottom - top, radius);
        context.fillStyle = style.borderTopColor;
        context.fill(ring, "evenodd");
      }
      context.clip(inside);
    }
    if (node.textContent) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      context.font = `${style.fontWeight} ${px("fontSize")}px ${style.fontFamily}`;
      context.letterSpacing = `${px("letterSpacing")}px`;
      context.fillStyle = style.color;
      const baseline = y(text.top) + Math.round(context.measureText("").fontBoundingBoxAscent);
      if (node === label.notice) {
        const room = box.width * scale - px("paddingLeft") - px("paddingRight");
        context.fillText(fit(node.textContent, room + 0.1), x(box.left) + px("paddingLeft"), baseline);
      } else {
        context.fillText(style.textTransform === "uppercase" ? node.textContent.toUpperCase() : node.textContent, x(text.left), baseline);
      }
    }
    context.restore();
  }
  return canvas.toDataURL("image/png").split(",")[1];
}

window.renderLabels = async (panes, inset) => {
  for (const [ref, { node }] of labels) {
    if (panes.some((pane) => pane.ref === ref)) continue;
    node.remove();
    labels.delete(ref);
  }
  await labelFonts;
  return panes.map(({ ref, rect, hidden, label: state }) => {
    const label = labels.get(ref) ?? addLabel(ref);
    layoutLabel(label, state);
    label.node.hidden = false;
    label.node.style.right = `${innerWidth - rect.x - rect.width + inset}px`;
    label.node.style.bottom = `${innerHeight - rect.y - rect.height + inset}px`;
    try {
      const natural = label.node.getBoundingClientRect();
      const width = Math.min(Math.ceil(natural.width), Math.max(0, rect.width - 2 * inset));
      const height = Math.min(Math.ceil(natural.height), Math.max(0, rect.height - 2 * inset));
      if (!width || !height) return;
      const scale = devicePixelRatio;
      const key = JSON.stringify([state, width, height, scale]);
      if (label.key !== key) {
        label.image = drawLabel(label, width, height, scale);
        label.key = key;
      }
      const mark = label.mark.getBoundingClientRect();
      const notice = label.notice.hidden ? 0 : Math.ceil(label.notice.getBoundingClientRect().height);
      return { ref, width, height, mark: { width: Math.ceil(mark.width), height: Math.ceil(mark.height) }, notice, scale, image: label.image };
    } catch (error) {
      // The pane keeps its last picture, and the next update draws it again.
      console.error("Pane label:", error);
    } finally {
      label.node.hidden = hidden;
    }
  }).filter(Boolean);
};
