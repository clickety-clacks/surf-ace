// One floating overlay of one pane: either the bottom-right identity mark or
// the bottom-center control pills. Main renders state into it and sizes the
// view to the measured content, so the rest of the pane stays content.
const part = new URLSearchParams(location.search).get("part");
const root = document.querySelector("#root");
root.className = part;

// Lucide icons (ISC License, https://lucide.dev), bundled inline.
const icons = {
  back: '<path d="m15 18-6-6 6-6"/>',
  forward: '<path d="m9 18 6-6-6-6"/>',
  draw: '<path d="M22 14a8 8 0 0 1-8 8"/><path d="M18 11v-1a2 2 0 0 0-2-2a2 2 0 0 0-2 2"/><path d="M14 10V9a2 2 0 0 0-2-2a2 2 0 0 0-2 2v1"/><path d="M10 9.5V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v10"/><path d="M18 11a2 2 0 1 1 4 0v3a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
  expand: '<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/>',
  restore: '<polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" x2="21" y1="10" y2="3"/><line x1="3" x2="10" y1="21" y2="14"/>',
};

function element(tag, className, parent) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  parent?.append(node);
  return node;
}

function button(parent, action) {
  const control = element("button", "", parent);
  control.type = "button";
  control.onclick = () => window.overlayAction(action);
  return control;
}

function icon(control, name, label) {
  control.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`;
  control.setAttribute("aria-label", label);
  control.title = label;
}

const parts = {};
if (part === "identity") {
  parts.notice = element("div", "notice", root);
  parts.notice.setAttribute("role", "status");
  const mark = element("div", "mark", root);
  parts.window = element("span", "window", mark);
  parts.number = element("span", "pane-number", mark);
  parts.pending = element("span", "pending", mark);
} else {
  parts.nav = element("div", "pill nav", root);
  parts.back = button(parts.nav, "back");
  icon(parts.back, "back", "Back");
  parts.forward = button(parts.nav, "forward");
  icon(parts.forward, "forward", "Forward");
  const annotate = element("div", "pill annotation-pill", root);
  parts.draw = button(annotate, "draw");
  parts.done = button(annotate, "draw");
  parts.done.textContent = "Done";
  parts.pop = element("div", "pill pop", root);
  parts.toggle = button(parts.pop, "popOut");
}

function renderIdentity(state) {
  const size = state.fontSize;
  root.style.setProperty("--state", `var(--${state.connection})`);
  parts.notice.textContent = state.notice;
  parts.notice.hidden = !state.notice;
  const box = parts.window.style;
  box.height = box.lineHeight = `${size * 0.4}px`;
  box.fontSize = `${size * 0.28}px`;
  box.padding = `0 ${size * 0.05}px`;
  box.minWidth = `${size * 0.4}px`;
  box.borderWidth = `${Math.max(1, size * 0.025)}px`;
  box.borderRadius = `${size * 0.08}px`;
  box.marginRight = `${size * 0.04}px`;
  parts.window.textContent = state.windowLabel ?? "";
  parts.number.style.fontSize = `${size}px`;
  parts.number.textContent = state.windowLabel === undefined ? "" : state.paneLabel ?? "";
  const pending = state.windowLabel === undefined || state.paneLabel === undefined;
  parts.pending.hidden = !pending;
  parts.pending.textContent = "Pending name";
  parts.pending.style.fontSize = `${Math.max(13, size * 0.14)}px`;
}

function renderControls(state) {
  parts.nav.hidden = !state.back && !state.forward;
  parts.nav.title = state.provenance;
  parts.back.hidden = !state.back;
  parts.forward.hidden = !state.forward;
  icon(parts.draw, "draw", "Draw on pane");
  parts.draw.title = state.annotation || "Draw on pane";
  parts.draw.setAttribute("aria-pressed", String(state.drawing));
  parts.done.hidden = !state.drawing;
  parts.pop.hidden = !state.canPop;
  icon(parts.toggle, state.popped ? "restore" : "expand", state.popped ? "Restore pane layout" : "Expand pane");
  parts.toggle.setAttribute("aria-pressed", String(state.popped));
}

let reported = "";
function report() {
  const { width, height } = root.getBoundingClientRect();
  const size = `${Math.ceil(width)}x${Math.ceil(height)}`;
  if (size === reported) return;
  reported = size;
  window.overlaySize({ width, height });
}
new ResizeObserver(report).observe(root);
document.fonts.addEventListener("loadingdone", report);

window.renderOverlay = (state) => {
  document.title = state.title;
  if (part === "identity") renderIdentity(state);
  else renderControls(state);
  report();
};
