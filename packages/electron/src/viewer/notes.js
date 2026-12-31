const $ = id => document.getElementById(id);
let state, active, selected, viewIndex = 0, picture, strokes = [], stroke, undo = [], sequence = Promise.resolve(), rendering = 0;
const canvas = $("sheet"), text = $("text");
function report(error) { $("error").textContent = String(error.message || error); }
function command(input) {
  const result = sequence.then(() => window.notes.command(input));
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
  return { action, id: active.id, text: text.value, strokes: structuredClone(strokes), preview: canvas.toDataURL("image/png").split(",")[1] };
}
function persist() { $("status").textContent = "Saving private draft…"; return command(payload()).then(() => { $("status").textContent = "Private draft saved on device"; }); }
function remember() { undo.push({ text: text.value, strokes: structuredClone(strokes) }); }
async function display(data, force = false) {
  state = data;
  if (selected) selected = data.notes.find(note => note.id === selected.id) || selected;
  $("drafts").replaceChildren(); $("recent").replaceChildren();
  for (const draft of data.drafts) button($("drafts"), draft.text || "Untitled private draft", async () => { selected = undefined; await display(await command({ action: "resume", id: draft.id })); });
  for (const note of data.notes) button($("recent"), `${note.revision.text || "Saved view"} · ${note.status}`, async () => {
    if (active) await command(payload("park"));
    active = undefined; selected = note; viewIndex = 0; await display(await command({ action: "read" }), true);
  });
  $("new-view").hidden = !data.active || !data.newView;
  if (!force && data.active?.id === active?.id && active) return;
  const version = ++rendering;
  active = data.active; undo = []; stroke = undefined;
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
  $("status").textContent = active ? "Private draft saved on device" : selected?.status || "Select a saved note or resume a private draft";
  text.value = active?.text ?? selected?.revision.text ?? "";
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
    await command({ action: "blankImage", id: active.id, preview: clean }); active.frame.image = clean;
  }
}
text.onbeforeinput = remember;
text.oninput = () => { if (active) void persist().catch(report); };
function point(event) {
  const rect = canvas.getBoundingClientRect(), viewport = active.frame.viewport;
  return { x: (event.clientX - rect.left) / rect.width * viewport.width, y: (event.clientY - rect.top) / rect.height * viewport.height, pressure: event.pressure };
}
canvas.onpointerdown = event => { if (!active) return; remember(); canvas.setPointerCapture(event.pointerId); stroke = { strokeId: crypto.randomUUID(), points: [point(event)], startedAt: Date.now() }; paint(); };
canvas.onpointermove = event => { if (stroke) { stroke.points.push(point(event)); paint(); } };
function finish() {
  if (!stroke) return;
  const xs = stroke.points.map(p => p.x), ys = stroke.points.map(p => p.y);
  stroke.bbox = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  stroke.endedAt = Date.now(); strokes.push(stroke); stroke = undefined; paint(); void persist().catch(report);
}
canvas.onpointerup = canvas.onpointercancel = finish;
$("undo").onclick = () => { const previous = undo.pop(); if (!previous) return; text.value = previous.text; strokes = previous.strokes; paint(); void persist().catch(report); };
$("erase").onclick = () => { remember(); strokes = []; paint(); void persist().catch(report); };
for (const action of ["park", "cancel", "done", "send"]) $(action).onclick = async () => {
  try { finish(); const next = await command(payload(action)); selected = undefined; await display(next, true); $("error").textContent = ""; } catch (error) { report(error); }
};
$("capture").onclick = async () => { try { finish(); await command(payload("park")); await display(await command({ action: "currentView", id: active.id }), true); } catch (error) { report(error); } };
$("edit").onclick = async () => { try { await display(await command({ action: "edit", id: selected.id, viewIndex }), true); selected = undefined; } catch (error) { report(error); } };
$("send-saved").onclick = async () => { try { await display(await command({ action: "sendSaved", id: selected.id, viewIndex })); } catch (error) { report(error); } };
$("retry").onclick = () => command({ action: "retry" }).then(data => display(data)).catch(report);
window.notes.changed(data => { if (selected) selected = data.notes.find(note => note.id === selected.id) || selected; void display(data).catch(report); });
command({ action: "read" }).then(data => display(data)).catch(report);

window.notes.closing(async () => {
  try {
    finish();
    if (active) await command(payload("park"));
    await command({ action: "close" });
  } catch (error) { report(error); }
});
