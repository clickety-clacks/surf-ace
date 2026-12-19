const { ipcRenderer } = require("electron");

// "used" is a press, a scroll, a selection or a followed link in the page.
function observe(used) {
  ipcRenderer.send("surf-ace-guest-state", {
    selection: String(window.getSelection() ?? ""),
    scrollOffset: { x: window.scrollX, y: window.scrollY },
    used,
  });
}

window.addEventListener("DOMContentLoaded", () => observe(false));
window.addEventListener("scroll", () => observe(true), { passive: true });
document.addEventListener("selectionchange", () => observe(true));
window.addEventListener("pointerdown", () => observe(true), { capture: true, passive: true });
window.addEventListener("submit", () => observe(true), { capture: true });
window.addEventListener("click", ({ target }) => {
  if (target instanceof Element && target.closest("a[href]")) observe(true);
}, { capture: true });
window.addEventListener("surf-ace-scale-mode", ({ detail }) => {
  ipcRenderer.send("surf-ace-terminal-scale", { revision: detail.revision, mode: detail.mode });
});
