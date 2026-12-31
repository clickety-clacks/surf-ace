// The floating controls of one pane. Main renders state into them and sizes the
// view to the measured content, so the rest of the pane stays content.
const root = document.querySelector("#root");
root.className = "controls";

// Lucide icons (ISC License, https://lucide.dev), bundled inline.
const icons = {
  sheet: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v6h6"/>',
  notebook: '<path d="M2 6h4"/><path d="M2 10h4"/><path d="M2 14h4"/><path d="M2 18h4"/><rect x="4" y="2" width="16" height="20" rx="2"/><path d="M16 2v20"/>',

  dock: '<path d="M3 5h18"/><path d="M3 19h18"/><path d="M3 5v14"/><path d="M21 5v14"/><path d="M8 14h8"/><path d="M8 14l4-4 4 4"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  forward: '<path d="m9 18 6-6-6-6"/>',
  reload: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  text: '<path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/>',
  minus: '<path d="M5 12h14"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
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

// Composite provenance (DESIGN.md 15.3): "{chat} — {provider}", each end-truncated on its own,
// "…" when only that fits, and nothing below that.
const strings = {
  en: { pushedBy: (chat, provider) => `Pushed by ${chat}, using ${provider}`, chat: "Unknown chat", provider: "Unknown provider" },
  es: { pushedBy: (chat, provider) => `Enviado por ${chat}, usando ${provider}`, chat: "Chat desconocido", provider: "Proveedor desconocido" },
  fr: { pushedBy: (chat, provider) => `Envoyé par ${chat}, avec ${provider}`, chat: "Discussion inconnue", provider: "Fournisseur inconnu" },
  de: { pushedBy: (chat, provider) => `Gesendet von ${chat}, mit ${provider}`, chat: "Unbekannter Chat", provider: "Unbekannter Anbieter" },
  ja: { pushedBy: (chat, provider) => `${chat} が ${provider} を使用して送信`, chat: "不明なチャット", provider: "不明なプロバイダー" },
};
const language = (document.documentElement.lang || navigator.language || "en").toLowerCase().slice(0, 2);
const text = strings[language] ?? strings.en;
const trim = (value) => (value ?? "").replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
const isolate = (value) => `\u2068${value}\u2069`;

const measure = document.createElement("canvas").getContext("2d");
function textWidth(node, value) {
  const style = getComputedStyle(node);
  measure.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return measure.measureText(value).width;
}

function fitProvenance() {
  const label = parts.provenance;
  label.classList.remove("composite", "collapsed", "zero");
  for (const part of [parts.chat, parts.provider]) part.style.removeProperty("max-inline-size");
  if (label.hidden) return;
  const style = getComputedStyle(label);
  const width = label.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const ellipsis = textWidth(label, "…");
  const separator = textWidth(label, " — ");
  if (width < ellipsis) return label.classList.add("zero");
  if (width < ellipsis * 2 + separator) return label.classList.add("collapsed");
  label.classList.add("composite");
  const room = Math.max(0, width - separator);
  const half = room / 2;
  const chat = textWidth(label, parts.chat.textContent);
  const provider = textWidth(label, parts.provider.textContent);
  let shares = [half, half];
  if (chat < half && provider < half) shares = [chat, provider];
  else if (chat < half) shares = [chat, room - chat];
  else if (provider < half) shares = [room - provider, provider];
  parts.chat.style.maxInlineSize = `${shares[0]}px`;
  parts.provider.style.maxInlineSize = `${shares[1]}px`;
}

const parts = {};
parts.dock = button(root, "restore");
parts.dock.className = "dock";
icon(parts.dock, "dock", "Restore toolbar");
parts.browser = element("div", "pill browser", root);
parts.browserBack = button(parts.browser, "browserBack");
icon(parts.browserBack, "back", "Browser Back");
parts.browserForward = button(parts.browser, "browserForward");
icon(parts.browserForward, "forward", "Browser Forward");
parts.browserReload = button(parts.browser, "browserReload");
icon(parts.browserReload, "reload", "Browser Reload");
parts.nav = element("div", "pill nav", root);
parts.back = button(parts.nav, "back");
icon(parts.back, "back", "Back");
parts.forward = button(parts.nav, "forward");
icon(parts.forward, "forward", "Forward");
parts.reload = button(parts.nav, "reload");
icon(parts.reload, "reload", "Reload");
parts.provenance = element("span", "provenance", parts.nav);
parts.provenance.setAttribute("role", "group");
parts.chat = element("bdi", "", parts.provenance);
element("span", "separator", parts.provenance).textContent = " — ";
parts.provider = element("bdi", "", parts.provenance);
for (const node of parts.provenance.children) node.setAttribute("aria-hidden", "true");
parts.chat.dir = parts.provider.dir = "auto";
parts.announcer = element("div", "announcer", root);
parts.announcer.setAttribute("aria-live", "polite");
parts.font = element("div", "font", root);
parts.popover = element("div", "pill popover", parts.font);
parts.smaller = button(parts.popover, "smaller");
icon(parts.smaller, "minus", "Decrease font size");
parts.actualSize = button(parts.popover, "actualSize");
parts.actualSize.title = "Reset font size";
parts.larger = button(parts.popover, "larger");
icon(parts.larger, "plus", "Increase font size");
parts.fontPill = element("div", "pill", parts.font);
parts.fontSize = button(parts.fontPill, "fontSize");
icon(parts.fontSize, "text", "Font Size");
parts.annotate = element("div", "pill annotation-pill", root);
parts.draw = button(parts.annotate, "draw");
parts.blankNote = button(parts.annotate, "blankNote");
parts.blankNote.classList.add("named-action");
icon(parts.blankNote, "sheet", "Blank sheet");
element("span", "action-name", parts.blankNote).textContent = "Blank sheet";
parts.recentNotes = button(parts.annotate, "recentNotes");
parts.recentNotes.classList.add("named-action");
icon(parts.recentNotes, "notebook", "Recent notes");
element("span", "action-name", parts.recentNotes).textContent = "Recent notes";
parts.marker = button(parts.annotate, "paneNotes");
parts.marker.textContent = "Notes";
parts.marker.title = "Open saved notes for this view";
parts.done = button(parts.annotate, "draw");
parts.done.textContent = "Done";
parts.send = button(parts.annotate, "send");
parts.send.textContent = "Send";
parts.noteStatus = button(parts.annotate, "retryNotes");
parts.noteStatus.setAttribute("aria-live", "polite");
parts.noteStatus.classList.add("note-status");
parts.noteReplies = element("div", "note-replies pill", root);
parts.noteReplies.setAttribute("aria-live", "polite");
parts.pop = element("div", "pill pop", root);
parts.toggle = button(parts.pop, "popOut");

let announced;
function renderControls(state) {
  parts.dock.hidden = !state.minimized;
  parts.annotate.hidden = state.minimized;
  parts.browser.hidden = state.minimized || !state.browser;
  parts.browserBack.disabled = !state.browser?.back;
  parts.browserForward.disabled = !state.browser?.forward;
  parts.nav.hidden = state.minimized || (!state.back && !state.forward && !state.reload && !state.provenance);
  parts.back.hidden = !state.back;
  parts.forward.hidden = !state.forward;
  // Only content shown from a file the display can read again (DESIGN.md surf_ace_push sourcePath).
  parts.reload.hidden = !state.reload;
  parts.provenance.hidden = !state.provenance;
  if (!state.provenance) parts.nav.title = "";
  if (state.provenance) {
    const chat = trim(state.provenance.chat) || text.chat;
    const provider = trim(state.provenance.provider) || text.provider;
    parts.chat.textContent = chat;
    parts.provider.textContent = provider;
    const name = text.pushedBy(isolate(chat), isolate(provider));
    parts.provenance.setAttribute("aria-label", name);
    parts.nav.title = text.pushedBy(chat, provider);
    // Back and Forward announce the provenance they reach, also between entries with the same names.
    if (announced !== undefined && announced !== state.provenance.entry) {
      parts.announcer.textContent = "";
      setTimeout(() => { parts.announcer.textContent = name; }, 50);
    }
    announced = state.provenance.entry;
  }
  parts.font.hidden = state.minimized;
  parts.popover.hidden = !state.fontSize;
  parts.fontSize.setAttribute("aria-expanded", String(!!state.fontSize));
  parts.actualSize.textContent = String(Math.round(state.scale * 100));
  parts.actualSize.setAttribute("aria-label", `Reset font size, ${Math.round(state.scale * 100)}%`);
  icon(parts.draw, "draw", "New note on this view");
  parts.marker.hidden = !state.hasNotes;
  parts.draw.title = "New note on this view";
  parts.draw.setAttribute("aria-pressed", String(state.drawing));
  parts.done.hidden = !state.drawing;
  parts.send.hidden = !state.drawing;
  parts.annotate.style.maxWidth = `${Math.max(44, state.room)}px`;
  parts.noteReplies.style.maxWidth = `${Math.max(44, state.room)}px`;
  parts.noteStatus.hidden = !state.annotation;
  parts.noteStatus.textContent = state.annotation || "";
  parts.noteStatus.title = "Retry Notes sync";
  parts.noteReplies.hidden = !state.noteReplies?.length || state.minimized;
  parts.noteReplies.textContent = (state.noteReplies || []).join("\n\n");
  parts.pop.hidden = state.minimized || !state.canPop;
  icon(parts.toggle, state.popped ? "restore" : "expand", state.popped ? "Restore pane layout" : "Expand pane");
  parts.toggle.setAttribute("aria-pressed", String(state.popped));
  // Give provenance only the room left by the other controls before flex decides to wrap a pill.
  root.classList.remove("compact-notes");
  root.style.maxWidth = "none";
  parts.nav.style.maxWidth = "none";
  const pills = [...root.children].filter((node) => node.offsetParent);
  const navWidth = parts.nav.getBoundingClientRect().width -
    (!parts.provenance.hidden ? parts.provenance.getBoundingClientRect().width : 0);
  const neighborWidth = () => pills.filter((node) => node !== parts.nav).reduce((sum, node) => sum + node.getBoundingClientRect().width, 0);
  let neighbors = neighborWidth();
  const gap = parseFloat(getComputedStyle(root).columnGap);
  // Prefer full Notes labels where they fit. Before wrapping fixed controls,
  // use their named icon targets; provenance still yields its width first.
  if (navWidth + neighbors + gap * (pills.length - 1) > state.room) {
    root.classList.add("compact-notes");
    neighbors = neighborWidth();
  }
  parts.nav.style.maxWidth = `${Math.max(navWidth, state.room - neighbors - gap * (pills.length - 1))}px`;
  // Below the buttons' combined width, retain the existing wrap at whole-pill boundaries.
  root.style.maxWidth = `${Math.max(state.room, widestPill())}px`;
  fitProvenance();
}

// Only the provenance gives up width, so the navigation pill counts without it. Measured at their natural
// widths: under the last width the navigation pill can be squeezed.
function widestPill() {
  root.style.maxWidth = "none";
  return Math.max(0, ...[...root.children].filter((node) => node.offsetParent).map((node) => node.getBoundingClientRect().width -
    (node === parts.nav && !parts.provenance.hidden ? parts.provenance.getBoundingClientRect().width : 0)));
}

let overlayState;
let reported = "";
function report() {
  // Measure the popover as part of the view, above every row of controls. Keep it near Font Size,
  // but inside the view even when there is no navigation pill to its left.
  const open = !parts.font.hidden && !parts.popover.hidden;
  const popover = parts.popover.getBoundingClientRect();
  root.style.minWidth = open ? `${popover.width}px` : "";
  root.style.paddingTop = open ? `${popover.height + parseFloat(getComputedStyle(root).rowGap)}px` : "";
  if (open) {
    const outer = root.getBoundingClientRect();
    const font = parts.fontPill.getBoundingClientRect();
    parts.popover.style.left = `${Math.max(0, Math.min(outer.width - popover.width, font.x - outer.x + (font.width - popover.width) / 2))}px`;
  }
  const { width, height } = root.getBoundingClientRect();
  const minimized = !parts.dock.hidden;
  const size = `${Math.ceil(width)}x${Math.ceil(height)} ${minimized}`;
  if (size === reported) return;
  reported = size;
  window.overlaySize({ width, height, minimized });
}
new ResizeObserver(() => {
  fitProvenance();
  report();
}).observe(root);
document.fonts.addEventListener("loadingdone", () => {
  if (overlayState) renderControls(overlayState);
  else fitProvenance();
  report();
});

window.renderOverlay = (state) => {
  overlayState = state;
  document.title = state.title;
  renderControls(state);
  report();
};
