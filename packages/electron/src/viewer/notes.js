const $ = id => document.getElementById(id);
let state, active, selected, viewIndex = 0, picture, strokes = [], stroke, undo = [], sequence = Promise.resolve(), rendering = 0;
const canvas = $("sheet"), text = $("text");
let renderReady = Promise.resolve(), ready = false;
const pendingCommands = new Set();
const settleCommands = () => Promise.all([...pendingCommands]);
function setReady(value) {
  ready = value;
  for (const id of ["undo", "erase", "park", "cancel", "done", "send", "capture", "edit", "send-saved"]) $(id).disabled = !value;
  text.disabled = !value;
  canvas.style.pointerEvents = value ? "auto" : "none";
}
async function awaitReady() {
  const version = rendering, id = active?.id;
  await renderReady;
  if (!ready || version !== rendering || id !== active?.id) throw new Error("The saved view changed. Try the action again on the displayed view.");
}
setReady(false);
function report(error) { $("error").textContent = String(error.message || error); }
function command(input) {
  const result = sequence.then(() => window.notes.command(input));
  pendingCommands.add(result);
  result.then(() => pendingCommands.delete(result), () => pendingCommands.delete(result));
  sequence = result.catch(report);
  return result;
}
function button(parent, label, action) {
  const node = document.createElement("button"); node.textContent = label; node.onclick = () => Promise.resolve(action()).catch(report); parent.append(node);
}
function paint() {
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "white"; ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (picture) ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
  const viewport = active?.frame.viewport || selected?.revision.views[viewIndex]?.viewport || (selected?.legacy?.formatVersion === 1 ? selected.legacy.viewport : { width: 1, height: 1 });
  ctx.save(); ctx.scale(canvas.width / viewport.width, canvas.height / viewport.height);
  ctx.strokeStyle = ctx.fillStyle = "#f2654c"; ctx.lineCap = ctx.lineJoin = "round";
  for (const item of stroke ? [...strokes, stroke] : strokes) {
    const [first, ...rest] = item.points; if (!first) continue;
    ctx.lineWidth = Math.max(2, (first.pressure || .5) * 6); ctx.beginPath();
    if (!rest.length) { ctx.arc(first.x, first.y, ctx.lineWidth / 2, 0, 2 * Math.PI); ctx.fill(); }
    else { ctx.moveTo(first.x, first.y); for (const p of rest) ctx.lineTo(p.x, p.y); ctx.stroke(); }
  }
  ctx.restore();
}
function payload(action = "update") {
  if (!ready) throw new Error("The captured view is still loading. Retry loading the view before saving.");
  return { action, id: active.id, text: text.value, strokes: structuredClone(strokes), preview: canvas.toDataURL("image/png").split(",")[1] };
}
function persist() { $("status").textContent = "Saving private draft…"; return command(payload()).then(() => { $("status").textContent = "Private draft saved on device"; }); }
function remember() { undo.push({ text: text.value, strokes: structuredClone(strokes) }); }
let navigationLock;
window.prepareNotesNavigation = async () => {
  await settleCommands();
  await renderReady.catch(() => {});
  const lock = { id: active?.id, version: rendering, ready };
  if (active && ready) {
    finish();
    const input = payload();
    setReady(false);
    try { await command(input); }
    catch (error) { setReady(true); report(error); throw error; }
  } else setReady(false);
  navigationLock = lock;
};
window.releaseNotesNavigation = opened => {
  const lock = navigationLock;
  navigationLock = undefined;
  if (!opened && lock && lock.id === active?.id && lock.version === rendering) setReady(lock.ready);
};
async function parkCurrent() {
  await settleCommands();
  await renderReady.catch(() => {});
  if (!active) return;
  if (ready) finish();
  await command(ready ? payload("park") : { action: "park", id: active.id });
}
async function display(data, force = false) {
  state = data;
  if (selected) selected = data.notes.find(note => note.id === selected.id) || selected;
  $("drafts").replaceChildren(); $("recent").replaceChildren();
  for (const draft of data.drafts) button($("drafts"), draft.text || "Untitled private draft", async () => { await parkCurrent(); selected = undefined; await display(await command({ action: "resume", id: draft.id })); });
  for (const note of data.notes) button($("recent"), `${note.revision.text || "Saved view"} · ${note.status}`, async () => {
    await parkCurrent();
    active = undefined; selected = note; viewIndex = 0; await display(await command({ action: "read" }), true);
  });
  $("new-view").hidden = !data.active || !data.newView;
  if (!force && data.active?.id === active?.id && active) return;
  const version = ++rendering;
  active = data.active; undo = []; stroke = undefined;
  setReady(false);
  $("tools").hidden = !active; $("saved-actions").hidden = !selected || !!active;
  canvas.hidden = text.hidden = !active && !selected; text.readOnly = !active;
  $("replies").textContent = selected?.replies.map(reply => reply.text).join("\n\n") || "";
  $("views").replaceChildren();
  if (selected && !active && selected.revision.views.length > 1) {
    selected.revision.views.forEach((_view, index) => button($("views"), `View ${index + 1}`, () => { viewIndex = index; return display(state, true); }));
  }
  const context = selected?.revision.views[viewIndex]?.context ?? selected?.legacy?.notesContext;
  $("context").textContent = selected ? [new Date(selected.revision.savedAt).toLocaleString(),
    context?.url ?? selected?.legacy?.url, context?.page !== undefined ? `Page ${context.page}` : "", context?.selection].filter(Boolean).join("\n") : "";
  $("status").textContent = active ? "Loading captured view…" : selected ? "Opening saved view…" : "Select a saved note or resume a private draft";
  text.value = active?.text ?? selected?.revision.text ?? "";
  const displayedDraft = active;
  const prepare = async () => {
    const view = selected?.revision.views[viewIndex];
    let image = active?.frame.image ?? (view && selected.assets[view.cleanImage.sha256]) ?? selected?.legacy?.image;
    strokes = structuredClone(active?.frame.strokes ?? view?.strokes ?? selected?.legacy?.strokes ?? []);
    picture = undefined;
    if (selected && !active && !image) throw new Error("The original saved image is unavailable locally. Retry sync; the saved record is retained.");
    if (image) {
      const loaded = new Image(); loaded.src = "data:image/png;base64," + image; await loaded.decode();
      if (rendering !== version) return;
      picture = loaded; canvas.width = loaded.naturalWidth; canvas.height = loaded.naturalHeight;
    } else { canvas.width = active?.frame.viewport.width ?? 800; canvas.height = active?.frame.viewport.height ?? 600; }
    paint();
    // Blank clean image must be stored before the first ink stroke, separately from the marked preview.
    if (active && !active.frame.image) {
      const clean = canvas.toDataURL("image/png").split(",")[1];
      await command({ action: "blankImage", id: displayedDraft.id, preview: clean });
      if (rendering !== version) return;
      displayedDraft.frame.image = clean;
    }
    if (rendering !== version) return;
    setReady(true);
    $("status").textContent = active ? "Private draft saved on device" : selected?.status || "Select a saved note or resume a private draft";
  };
  renderReady = prepare();
  // Keep asynchronous failure visible even when no user action is awaiting it.
  renderReady.catch(error => {
    if (rendering !== version) return;
    // Failed preparation never writes a stale preview. Stored originals can still be parked/cancelled.
    if (active) { $("park").disabled = false; $("cancel").disabled = false; }
    report(error);
  });
  await renderReady;
}
text.onbeforeinput = event => { if (!ready) { event.preventDefault(); return; } remember(); };
text.oninput = () => { if (active && ready) void persist().catch(report); };
function point(event) {
  const rect = canvas.getBoundingClientRect(), viewport = active.frame.viewport;
  return { x: (event.clientX - rect.left) / rect.width * viewport.width, y: (event.clientY - rect.top) / rect.height * viewport.height, pressure: event.pressure };
}
canvas.onpointerdown = event => { if (!active || !ready) return; remember(); canvas.setPointerCapture(event.pointerId); stroke = { strokeId: crypto.randomUUID(), points: [point(event)], startedAt: Date.now() }; paint(); };
canvas.onpointermove = event => { if (stroke) { stroke.points.push(point(event)); paint(); } };
function finish() {
  if (!stroke) return;
  const xs = stroke.points.map(p => p.x), ys = stroke.points.map(p => p.y);
  stroke.bbox = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  stroke.endedAt = Date.now(); strokes.push(stroke); stroke = undefined; paint(); void persist().catch(report);
}
canvas.onpointerup = canvas.onpointercancel = finish;
$("undo").onclick = () => { if (!ready) return; const previous = undo.pop(); if (!previous) return; text.value = previous.text; strokes = previous.strokes; paint(); void persist().catch(report); };
$("erase").onclick = () => { if (!ready) return; remember(); strokes = []; paint(); void persist().catch(report); };
for (const action of ["park", "cancel", "done", "send"]) $(action).onclick = async () => {
  const id = active?.id, version = rendering;
  let prepared = false;
  try {
    if ((action === "park" || action === "cancel") && !ready) {
      await renderReady.catch(() => {});
      const next = await command({ action, id }); selected = undefined; await display(next, true); return;
    }
    await awaitReady(); prepared = true; finish();
    const input = payload(action);
    setReady(false);
    const next = await command(input); selected = undefined; await display(next, true); $("error").textContent = "";
  } catch (error) { if (prepared && active?.id === id && rendering === version) setReady(true); report(error); }
};
$("capture").onclick = async () => {
  try {
    await awaitReady(); finish();
    const id = active.id, version = rendering;
    await persist();
    setReady(false);
    // The original remains active until capture and local creation of the replacement succeed.
    try {
      const next = await command({ action: "currentView", id });
      await display(next);
    } catch (error) {
      if (active?.id === id && rendering === version) setReady(true);
      throw error;
    }
  } catch (error) { report(error); }
};
$("edit").onclick = async () => { try { await awaitReady(); await display(await command({ action: "edit", id: selected.id, viewIndex }), true); selected = undefined; } catch (error) { report(error); } };
$("send-saved").onclick = async () => { try { await awaitReady(); await display(await command({ action: "sendSaved", id: selected.id, viewIndex })); } catch (error) { report(error); } };
$("retry").onclick = () => settleCommands().then(() => command({ action: "retry" })).then(data => display(data, !ready)).catch(report);
window.notes.changed(data => { if (selected) selected = data.notes.find(note => note.id === selected.id) || selected; void display(data).catch(report); });
command({ action: "read" }).then(data => display(data)).catch(report);

window.notes.closing(async () => {
  try {
    await parkCurrent();
    await command({ action: "close" });
  } catch (error) { report(error); }
});
