const strip = document.querySelector("#panes");
const dividers = document.querySelector("#dividers");
const controls = new Map();
const splits = new Map();
let windowRef;

function edit(action, paneRef, fields = {}) {
  return window.localEdit({ action, windowRef, paneRef, ...fields });
}

document.querySelector("#open").onclick = () => edit("open");

function button(text, title, onClick) {
  const control = document.createElement("button");
  control.textContent = text;
  control.title = title;
  control.setAttribute("aria-label", title);
  control.onclick = onClick;
  return control;
}

function addPane(ref) {
  const row = document.createElement("section");
  row.className = "pane";
  const badge = document.createElement("span");
  badge.className = "badge";
  const back = button("‹", "Back", () => edit("back", ref));
  const forward = button("›", "Forward", () => edit("forward", ref));
  const form = document.createElement("form");
  const address = document.createElement("input");
  address.setAttribute("aria-label", "Website address");
  address.placeholder = "Open a URL";
  address.type = "url";
  form.append(address);
  form.onsubmit = (event) => {
    event.preventDefault();
    void edit("url", ref, { url: address.value });
    address.blur();
  };
  const zoomOut = button("−", "Decrease content size", () => edit("scale", ref, { scale: scale * 0.9 }));
  const zoomIn = button("+", "Increase content size", () => edit("scale", ref, { scale: scale / 0.9 }));
  const zoom = button("100%", "Reset content size", () => edit("scale", ref, { scale: 1 }));
  let scale = 1;
  const draw = button("Draw", "Draw or save annotation", () => toggleDrawing(ref));
  const expand = button("⤢", "Expand pane", () => window.popOut({ windowRef, paneRef: ref }));
  row.append(badge, back, forward, form, zoomOut, zoom, zoomIn, draw,
    button("PDF", "Open PDF", () => edit("pdf", ref)),
    button("Split", "Split pane", (event) => edit("split", ref, { direction: event.shiftKey ? "vertical" : "horizontal" })),
    expand, button("×", "Close pane", () => edit("close", ref)));
  strip.append(row);
  const control = { row, badge, back, forward, address, draw, expand, setScale(value) {
    scale = value;
    zoom.textContent = Math.round(value * 100) + "%";
  } };
  controls.set(ref, control);
  return control;
}

function position(element, { x, y, width, height }) {
  element.style.left = x + "px";
  element.style.top = y + "px";
  element.style.width = width + "px";
  element.style.height = height + "px";
}

function addDivider(key) {
  const divider = document.createElement("div");
  divider.className = "divider";
  divider.setAttribute("role", "separator");
  dividers.append(divider);
  const control = { divider };
  splits.set(key, control);
  divider.onpointerdown = (event) => {
    const snapshot = control.snapshot;
    if (!snapshot.extent) return;
    divider.setPointerCapture(event.pointerId);
    const horizontal = snapshot.direction === "horizontal";
    const start = horizontal ? event.clientX : event.clientY;
    divider.onpointermove = (move) => {
      const delta = (horizontal ? move.clientX : move.clientY) - start;
      divider.style.transform = horizontal ? `translateX(${delta}px)` : `translateY(${delta}px)`;
    };
    const reset = () => {
      divider.onpointermove = null;
      divider.style.transform = "";
    };
    divider.onpointercancel = reset;
    divider.onpointerup = (end) => {
      reset();
      const delta = (horizontal ? end.clientX : end.clientY) - start;
      const weights = [...snapshot.weights];
      const total = weights.reduce((a, b) => a + b, 0);
      const amount = delta * total / snapshot.extent;
      if (weights[snapshot.index] + amount > 0 && weights[snapshot.index + 1] - amount > 0) {
        weights[snapshot.index] += amount;
        weights[snapshot.index + 1] -= amount;
        void edit("resize", snapshot.paneRef, { weights, splitId: snapshot.splitId });
      }
    };
  };
  return control;
}

window.renderChrome = async (state) => {
  windowRef = state.windowRef;
  document.querySelector("#status").textContent = state.status;
  document.querySelector("#indicator").textContent = state.indicator ?? "";
  for (const [ref, control] of controls) {
    if (state.panes.some((pane) => pane.ref === ref)) continue;
    control.row.remove();
    drawings.get(ref)?.canvas.remove();
    drawings.delete(ref);
    controls.delete(ref);
  }
  const activeDividers = new Set();
  for (const snapshot of state.dividers) {
    const key = snapshot.splitId + ":" + snapshot.index;
    const control = splits.get(key) ?? addDivider(key);
    activeDividers.add(key);
    control.snapshot = snapshot;
    control.divider.dataset.direction = snapshot.direction;
    control.divider.setAttribute("aria-orientation", snapshot.direction === "horizontal" ? "vertical" : "horizontal");
    position(control.divider, snapshot.rect);
  }
  for (const [key, control] of splits) {
    if (activeDividers.has(key)) continue;
    control.divider.remove();
    splits.delete(key);
  }
  for (const pane of state.panes) {
    const control = controls.get(pane.ref) ?? addPane(pane.ref);
    const { row, badge, back, forward, address } = control;
    control.rect = pane.rect;
    row.hidden = pane.hidden;
    control.expand.hidden = !pane.canPop;
    control.expand.textContent = pane.popped ? "⤡" : "⤢";
    control.expand.title = pane.popped ? "Restore pane layout" : "Expand pane";
    control.expand.setAttribute("aria-label", control.expand.title);
    position(row, { ...pane.rect, height: 42 });
    const drawing = drawings.get(pane.ref);
    if (drawing && pane.drawing !== drawing.frameId) {
      drawing.canvas.remove();
      drawings.delete(pane.ref);
      control.draw.textContent = "Draw";
    } else if (drawing) {
      drawing.canvas.hidden = pane.hidden;
      position(drawing.canvas, { ...pane.rect, y: pane.rect.y + 42, height: Math.max(0, pane.rect.height - 42) });
    }
    control.draw.title = pane.annotation || "Draw or save annotation";
    badge.textContent = pane.label;
    back.disabled = !pane.back;
    forward.disabled = !pane.forward;
    control.setScale(pane.scale);
    if (document.activeElement !== address) {
      address.value = pane.source;
      address.placeholder = pane.phase || pane.name || "Open a URL";
    }
    row.title = [pane.phase, pane.name, pane.provenance].filter(Boolean).join(" · ");
  }
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
};

const drawings = new Map();

function traceStrokes(ctx, strokes, width, height) {
  ctx.save();
  ctx.strokeStyle = "#f2654c";
  ctx.fillStyle = "#f2654c";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const stroke of strokes) {
    const [first, ...rest] = stroke.points;
    if (!first) continue;
    ctx.lineWidth = Math.max(2, (first.pressure || 0.5) * 6);
    ctx.beginPath();
    if (!rest.length) {
      ctx.arc(first.x * width, first.y * height, ctx.lineWidth / 2, 0, 2 * Math.PI);
      ctx.fill();
      continue;
    }
    ctx.moveTo(first.x * width, first.y * height);
    for (const point of rest) ctx.lineTo(point.x * width, point.y * height);
    ctx.stroke();
  }
  ctx.restore();
}

async function loadFrame(image) {
  const picture = new Image();
  picture.src = "data:image/png;base64," + image;
  await picture.decode();
  return picture;
}

window.renderAnnotatedPng = async ({ image, strokes }) => {
  const picture = await loadFrame(image);
  const canvas = document.createElement("canvas");
  canvas.width = picture.naturalWidth;
  canvas.height = picture.naturalHeight;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(picture, 0, 0);
  traceStrokes(ctx, strokes, canvas.width, canvas.height);
  return canvas.toDataURL("image/png").split(",")[1];
};

window.drawingPng = (ref) => {
  const canvas = drawings.get(ref)?.canvas;
  return canvas?.toDataURL("image/png").split(",")[1];
};

function paintDrawing(drawing) {
  const { canvas, picture, strokes, stroke } = drawing;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
  traceStrokes(ctx, stroke ? [...strokes, stroke] : strokes, canvas.width, canvas.height);
}

async function startDrawing(ref) {
  const result = await window.draw({ action: "begin", windowRef, paneRef: ref });
  if (!result) return;
  const picture = await loadFrame(result.image);
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-label", "Draw on this pane");
  canvas.className = "drawing";
  canvas.width = picture.naturalWidth;
  canvas.height = picture.naturalHeight;
  const drawing = { frameId: result.frameId, canvas, picture, strokes: result.strokes };
  drawings.set(ref, drawing);
  strip.append(canvas);
  const control = controls.get(ref);
  const paneRect = control.rect;
  position(canvas, { ...paneRect, y: paneRect.y + 42, height: Math.max(0, paneRect.height - 42) });
  control.draw.textContent = "Done";
  paintDrawing(drawing);

  const point = (event) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
      pressure: event.pressure,
    };
  };
  canvas.onpointerdown = (event) => {
    canvas.setPointerCapture(event.pointerId);
    drawing.stroke = { strokeId: crypto.randomUUID(), points: [point(event)], startedAt: Date.now() };
    paintDrawing(drawing);
  };
  canvas.onpointermove = (event) => {
    if (!drawing.stroke) return;
    drawing.stroke.points.push(point(event));
    paintDrawing(drawing);
  };
  const finish = (event) => {
    const stroke = drawing.stroke;
    if (!stroke) return;
    if (event.type === "pointerup") stroke.points.push(point(event));
    const { left, top, right, bottom } = stroke.points.reduce((rect, point) => ({
      left: Math.min(rect.left, point.x), top: Math.min(rect.top, point.y),
      right: Math.max(rect.right, point.x), bottom: Math.max(rect.bottom, point.y),
    }), { left: 1, top: 1, right: 0, bottom: 0 });
    stroke.bbox = { x: left, y: top, width: right - left, height: bottom - top };
    stroke.endedAt = Date.now();
    drawing.strokes.push(stroke);
    drawing.stroke = undefined;
    paintDrawing(drawing);
    void window.draw({ action: "stroke", windowRef, paneRef: ref, strokes: [stroke] });
  };
  canvas.onpointerup = finish;
  canvas.onpointercancel = finish;
}

async function toggleDrawing(ref) {
  const drawing = drawings.get(ref);
  if (!drawing) {
    await startDrawing(ref);
    return;
  }
  const button = controls.get(ref).draw;
  button.disabled = true;
  try {
    if (await window.draw({ action: "done", windowRef, paneRef: ref, strokes: drawing.strokes })) {
      drawing.canvas.remove();
      drawings.delete(ref);
      button.textContent = "Draw";
    }
  } finally {
    button.disabled = false;
  }
}

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  for (const [ref, drawing] of drawings) {
    void window.draw({ action: "cancel", windowRef, paneRef: ref }).then((closed) => {
      if (!closed) return;
      drawing.canvas.remove();
      drawings.delete(ref);
      controls.get(ref).draw.textContent = "Draw";
    });
  }
});
