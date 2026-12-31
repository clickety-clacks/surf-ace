const strip = document.querySelector("#panes");
const dividers = document.querySelector("#dividers");
const rects = new Map();
const splits = new Map();
let windowRef;

function edit(action, paneRef, fields = {}) {
  return window.localEdit({ action, windowRef, paneRef, ...fields });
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
  for (const ref of rects.keys()) {
    if (state.panes.some((pane) => pane.ref === ref)) continue;
    drawings.get(ref)?.canvas.remove();
    drawings.delete(ref);
    rects.delete(ref);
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
    rects.set(pane.ref, pane.rect);
    const drawing = drawings.get(pane.ref);
    if (drawing && pane.drawing !== drawing.frameId) {
      drawing.canvas.remove();
      drawings.delete(pane.ref);
    } else if (drawing) {
      drawing.canvas.hidden = pane.hidden;
      position(drawing.canvas, pane.rect);
    }
  }
  return renderLabels(state.panes, state.inset);
};

// Settles once the window has drawn the chrome it was last given. A window the desktop is not
// drawing, such as one covered by another, gets no animation frame until it is drawn again.
window.chromeDrawn = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

const drawings = new Map();

function traceStrokes(ctx, strokes, width, height, viewport) {
  if (viewport) { ctx.save(); ctx.scale(width / viewport.width, height / viewport.height); width = 1; height = 1; }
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
  if (viewport) ctx.restore();
}

async function loadFrame(image) {
  const picture = new Image();
  picture.src = "data:image/png;base64," + image;
  await picture.decode();
  return picture;
}

window.renderAnnotatedPng = async ({ image, strokes, viewport }) => {
  const picture = await loadFrame(image);
  const canvas = document.createElement("canvas");
  canvas.width = picture.naturalWidth;
  canvas.height = picture.naturalHeight;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(picture, 0, 0);
  traceStrokes(ctx, strokes, canvas.width, canvas.height, viewport);
  return canvas.toDataURL("image/png").split(",")[1];
};

window.drawingPng = (ref) => {
  const canvas = drawings.get(ref)?.canvas;
  return canvas?.toDataURL("image/png").split(",")[1];
};

function paintDrawing(drawing) {
  const { canvas, picture, strokes, stroke, viewport } = drawing;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
  traceStrokes(ctx, stroke ? [...strokes, stroke] : strokes, canvas.width, canvas.height, viewport);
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
  const drawing = { frameId: result.frameId, canvas, picture, strokes: result.strokes, viewport: result.viewport };
  drawings.set(ref, drawing);
  strip.append(canvas);
  position(canvas, rects.get(ref));
  paintDrawing(drawing);

  const point = (event) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * drawing.viewport.width,
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) * drawing.viewport.height,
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
    }), { left: Infinity, top: Infinity, right: 0, bottom: 0 });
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

const toggling = new Set();

window.toggleDrawing = async function toggleDrawing(ref, send = false) {
  if (toggling.has(ref)) return;
  toggling.add(ref);
  try {
    const drawing = drawings.get(ref);
    if (!drawing) {
      await startDrawing(ref);
      return;
    }
    if (await window.draw({ action: send ? "send" : "done", windowRef, paneRef: ref, strokes: drawing.strokes })) {
      drawing.canvas.remove();
      drawings.delete(ref);
    }
  } finally {
    toggling.delete(ref);
  }
};

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  for (const [ref, drawing] of drawings) {
    void window.draw({ action: "cancel", windowRef, paneRef: ref }).then((closed) => {
      if (!closed) return;
      drawing.canvas.remove();
      drawings.delete(ref);
    });
  }
});

// Bound both the transfer and inline preview before queue admission. Logical points never change.
window.prepareDrawingImages = async ({ image, strokes, viewport }) => {
  const picture = await loadFrame(image);
  let ratio = Math.min(1, 16384 / picture.naturalWidth, 16384 / picture.naturalHeight,
    Math.sqrt(33554432 / (picture.naturalWidth * picture.naturalHeight)));
  for (;;) {
    const clean = document.createElement("canvas");
    clean.width = Math.max(1, Math.floor(picture.naturalWidth * ratio));
    clean.height = Math.max(1, Math.round(clean.width * viewport.height / viewport.width));
    const ctx = clean.getContext("2d");
    ctx.drawImage(picture, 0, 0, clean.width, clean.height);
    const image = clean.toDataURL("image/png").split(",")[1];
    traceStrokes(ctx, strokes, clean.width, clean.height, viewport);
    const markedPreview = clean.toDataURL("image/png").split(",")[1];
    if (image.length * 0.75 <= 10485760 && image.length * 0.75 + markedPreview.length +
        JSON.stringify(strokes).length + 8192 < 16777216) {
      return { image, markedPreview, scale: clean.width / viewport.width };
    }
    if (clean.width === 1 && clean.height === 1) throw new Error("Drawing is too large to save; work retained for retry");
    ratio *= 0.75;
  }
};
