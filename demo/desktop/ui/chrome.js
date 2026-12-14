const strip = document.querySelector("#panes");
const controls = new Map();
let windowRef;

function edit(action, paneRef, url) {
  return window.localEdit({ action, windowRef, paneRef, url });
}

document.querySelector("#open").onclick = () => edit("open");

function button(text, title, action, ref) {
  const control = document.createElement("button");
  control.textContent = text;
  control.title = title;
  control.setAttribute("aria-label", title);
  control.onclick = () => edit(action, ref);
  return control;
}

function addPane(ref) {
  const row = document.createElement("section");
  row.className = "pane";
  const badge = document.createElement("span");
  badge.className = "badge";
  const back = button("‹", "Back", "back", ref);
  const forward = button("›", "Forward", "forward", ref);
  const form = document.createElement("form");
  const address = document.createElement("input");
  address.setAttribute("aria-label", "Website address");
  address.placeholder = "Open a URL";
  address.type = "url";
  form.append(address);
  form.onsubmit = (event) => {
    event.preventDefault();
    void edit("url", ref, address.value);
    address.blur();
  };
  row.append(badge, back, forward, form, button("PDF", "Open PDF", "pdf", ref),
    button("Split", "Split pane", "split", ref), button("×", "Close pane", "close", ref));
  strip.append(row);
  const control = { row, badge, back, forward, address };
  controls.set(ref, control);
  return control;
}

window.renderChrome = async (state) => {
  windowRef = state.windowRef;
  document.querySelector("#status").textContent = state.status;
  document.querySelector("#indicator").textContent = state.indicator ?? "";
  for (const [ref, control] of controls) {
    if (state.panes.some((pane) => pane.ref === ref)) continue;
    control.row.remove();
    controls.delete(ref);
  }
  for (const pane of state.panes) {
    const { row, badge, back, forward, address } = controls.get(pane.ref) ?? addPane(pane.ref);
    row.style.cssText = `left:${pane.rect.x}px;top:${pane.rect.y}px;width:${pane.rect.width}px`;
    badge.textContent = pane.label;
    back.disabled = !pane.back;
    forward.disabled = !pane.forward;
    if (document.activeElement !== address) {
      address.value = pane.source === "PDF" ? "" : pane.source;
      address.placeholder = pane.phase || (pane.source === "PDF" ? "PDF" : "Open a URL");
    }
    row.title = pane.phase;
  }
  // Resolve after the updated chrome has had a rendering opportunity.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
};
