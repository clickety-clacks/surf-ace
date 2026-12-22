// The floating controls of one pane. Main renders state into them and sizes the
// view to the measured content, so the rest of the pane stays content.
const root = document.querySelector("#root");
root.className = "controls";

// Lucide icons (ISC License, https://lucide.dev), bundled inline.
const icons = {
  dock: '<path d="M3 5h18"/><path d="M3 19h18"/><path d="M3 5v14"/><path d="M21 5v14"/><path d="M8 14h8"/><path d="M8 14l4-4 4 4"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  forward: '<path d="m9 18 6-6-6-6"/>',
  reload: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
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
parts.dock = button(root, "restore");
parts.dock.className = "dock";
icon(parts.dock, "dock", "Restore toolbar");
parts.nav = element("div", "pill nav", root);
parts.back = button(parts.nav, "back");
icon(parts.back, "back", "Back");
parts.forward = button(parts.nav, "forward");
icon(parts.forward, "forward", "Forward");
parts.reload = button(parts.nav, "reload");
icon(parts.reload, "reload", "Reload");
parts.annotate = element("div", "pill annotation-pill", root);
parts.draw = button(parts.annotate, "draw");
parts.done = button(parts.annotate, "draw");
parts.done.textContent = "Done";
parts.pop = element("div", "pill pop", root);
parts.toggle = button(parts.pop, "popOut");

function renderControls(state) {
  parts.dock.hidden = !state.minimized;
  parts.annotate.hidden = state.minimized;
  parts.nav.hidden = state.minimized || (!state.back && !state.forward && !state.reload);
  parts.nav.title = state.provenanceName;
  parts.back.hidden = !state.back;
  parts.forward.hidden = !state.forward;
  // Only content shown from a file the display can read again (DESIGN.md surf_ace_push sourcePath).
  parts.reload.hidden = !state.reload;
  icon(parts.draw, "draw", "Draw on pane");
  parts.draw.title = state.annotation || "Draw on pane";
  parts.draw.setAttribute("aria-pressed", String(state.drawing));
  parts.done.hidden = !state.drawing;
  parts.pop.hidden = state.minimized || !state.canPop;
  icon(parts.toggle, state.popped ? "restore" : "expand", state.popped ? "Restore pane layout" : "Expand pane");
  parts.toggle.setAttribute("aria-pressed", String(state.popped));
}

let reported = "";
function report() {
  const { width, height } = root.getBoundingClientRect();
  const minimized = !parts.dock.hidden;
  const size = `${Math.ceil(width)}x${Math.ceil(height)} ${minimized}`;
  if (size === reported) return;
  reported = size;
  window.overlaySize({ width, height, minimized });
}
new ResizeObserver(report).observe(root);
document.fonts.addEventListener("loadingdone", report);

window.renderOverlay = (state) => {
  document.title = state.title;
  renderControls(state);
  report();
};
