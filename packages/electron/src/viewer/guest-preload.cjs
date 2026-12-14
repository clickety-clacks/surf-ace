const { ipcRenderer } = require("electron");

function observe() {
  ipcRenderer.send("surf-ace-guest-state", {
    selection: String(window.getSelection() ?? ""),
    scrollOffset: { x: window.scrollX, y: window.scrollY },
  });
}

window.addEventListener("DOMContentLoaded", observe);
window.addEventListener("scroll", observe, { passive: true });
document.addEventListener("selectionchange", observe);
