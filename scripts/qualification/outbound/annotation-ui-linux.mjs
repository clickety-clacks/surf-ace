#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const phases = new Set(["seed-first", "save-first-offline", "observe-upgrade-offline"]);

// The deadline bounds each read too: a read still pending when it passes
// ends the wait (CDP calls are separately bounded and release their listeners).
async function observeWhen(description, read, timeout = 30_000) {
  const deadline = AbortSignal.timeout(timeout);
  const expired = new Promise(resolve => deadline.addEventListener("abort", () => resolve(undefined), { once: true }));
  while (!deadline.aborted) {
    const value = await Promise.race([Promise.resolve().then(() => read(deadline)), expired]);
    if (value) return value;
    if (deadline.aborted) break;
    await Promise.race([delay(75), expired]);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

// Diagnostic reads never throw and never outlast their bound.
const bounded = (work, ms = 5_000) => Promise.race([Promise.resolve().then(work),
  delay(ms).then(() => `unavailable: no result within ${ms}ms`)]).catch(error => `unavailable: ${error}`);

function findPane(tree, ref) {
  if ("ref" in tree) return tree.ref === ref ? tree : undefined;
  for (const child of tree.children) {
    const found = findPane(child, ref);
    if (found) return found;
  }
}

function findSource(state, target) {
  const binding = state.names.find(window => window.windowId === target.windowId);
  const name = binding?.panes.find(pane => pane.paneId === target.paneId);
  const window = state.windows.find(item => item.ref === binding?.ref);
  if (!name || !window) return;
  const pane = findPane(window.tree, name.ref);
  if (pane && (pane.history[pane.index]?.entryId ?? pane.blankEntryId) === target.entryId) {
    return { pane, windowRef: window.ref, windowViewId: window.viewId ?? window.ref, paneViewId: pane.blankEntryId };
  }
}

async function installation(profile) {
  try {
    return (await readJson(join(profile, "outbound", "installation.json"))).state;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function openDevtools(url) {
  const socket = new WebSocket(url);
  let nextId = 0;
  const target = {
    close: () => socket.close(),
    opened: new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    }),
    // Each call has its own ID and a bound; its listeners are removed on
    // reply, close or timeout, so a late reply cannot answer a later call.
    async call(method, params = {}, timeout = 15_000) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const controller = new AbortController();
        const options = { signal: controller.signal };
        const timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Chromium DevTools did not answer ${method} within ${timeout}ms`));
        }, timeout);
        controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
        const fail = () => {
          controller.abort();
          reject(new Error(`Chromium DevTools closed during ${method}`));
        };
        socket.addEventListener("error", fail, options);
        socket.addEventListener("close", fail, options);
        socket.addEventListener("message", ({ data }) => {
          const reply = JSON.parse(data);
          if (reply.id !== id) return;
          controller.abort();
          if (reply.error) reject(new Error(reply.error.message));
          else resolve(reply.result);
        }, options);
        try {
          socket.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          controller.abort();
          reject(error);
        }
      });
    },
  };
  return target;
}

async function targetList(profile, signal) {
  try {
    const [port] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n");
    return await fetch(`http://127.0.0.1:${port}/json/list`, { signal }).then(reply => reply.json());
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof TypeError) return;
    throw error;
  }
}

async function connectChrome(profile, selection) {
  return observeWhen("the target Chromium chrome", async signal => {
    const list = await targetList(profile, signal);
    for (const target of (list ?? []).filter(item => item.url.endsWith("/chrome.html"))) {
      const chrome = openDevtools(target.webSocketDebuggerUrl);
      try {
        await chrome.opened;
        const present = await evaluate(chrome, paneInChrome(selection));
        if (present) {
          chrome.legacy = await evaluate(chrome, `typeof rects === "undefined"`);
          return chrome;
        }
      } catch (error) {
        chrome.close();
        throw error;
      }
      chrome.close();
    }
  });
}

// Pane controls float in a per-pane overlay view above the content (DESIGN.md 15.3).
async function connectControls(profile, { paneViewId }) {
  return observeWhen("the pane control overlay", async signal => {
    const list = await targetList(profile, signal);
    const target = (list ?? []).find(item => item.url.includes("/overlay.html?part=controls&pane=" + encodeURIComponent(paneViewId)));
    if (!target) return;
    const overlay = openDevtools(target.webSocketDebuggerUrl);
    await overlay.opened;
    return overlay;
  });
}

async function evaluate(chrome, expression) {
  const reply = await chrome.call("Runtime.evaluate", { expression, returnByValue: true });
  if (reply.exceptionDetails) throw new Error("Chromium could not read the drawing controls");
  return reply.result.value;
}

function paneInChrome({ windowViewId, paneViewId }) {
  // Chrome uses stable view IDs while the inventory refs and public names can change.
  return `(() => {
    if (typeof windowRef === "undefined" || windowRef !== ${JSON.stringify(windowViewId)}) return false;
    if (typeof rects !== "undefined") return rects.has(${JSON.stringify(paneViewId)});
    const control = controls.get(${JSON.stringify(paneViewId)});
    return Boolean(control?.row.isConnected && !control.row.hidden && control.draw.getClientRects().length);
  })()`;
}

function drawingControl({ windowViewId, paneViewId }) {
  // Earlier builds kept pane controls in a header row of the chrome page.
  return `(() => {
    if (typeof windowRef === "undefined" || windowRef !== ${JSON.stringify(windowViewId)}) return;
    const control = controls.get(${JSON.stringify(paneViewId)});
    if (control?.row.isConnected && !control.row.hidden && control.draw.getClientRects().length) return control;
  })()`;
}

async function clickDrawButton(chrome, xdo, window, selection, caption, profile, failure) {
  let point;
  if (chrome.legacy) {
    point = await observeWhen(`the ${caption} drawing control`, () => evaluate(chrome, `(() => {
      const button = (${drawingControl(selection)})?.draw;
      if (button?.textContent !== ${JSON.stringify(caption)} || button.disabled) return null;
      const rect = button.getBoundingClientRect();
      return [Math.round((rect.x + rect.width / 2) * devicePixelRatio),
              Math.round((rect.y + rect.height / 2) * devicePixelRatio)];
    })()`));
  } else {
    const overlay = await connectControls(profile, selection);
    try {
      point = await observeWhen(`the ${caption} drawing control`, async () => {
        const pane = await evaluate(chrome, `(() => {
          const rect = rects.get(${JSON.stringify(selection.paneViewId)});
          return rect && [rect.x, rect.y, rect.width, rect.height, devicePixelRatio];
        })()`);
        const control = await evaluate(overlay, `(() => {
          const button = [...document.querySelectorAll("button")].find(item => item.offsetParent && !item.disabled &&
            (${JSON.stringify(caption)} === "Draw" ? item.getAttribute("aria-label") === "Draw on pane" : item.textContent === "Done"));
          if (!button) return null;
          const rect = button.getBoundingClientRect();
          return [rect.x + rect.width / 2, rect.y + rect.height / 2, innerWidth, innerHeight];
        })()`);
        if (!pane || !control) return null;
        return { pane, control };
      });
      point = await locateOverlayButton(overlay, xdo, window, point, caption, failure);
      await pressOverlayButton(overlay, xdo, window, point, caption, failure);
    } finally {
      overlay.close();
    }
    return;
  }
  await exec(xdo, ["mousemove", "--window", window, ...point.map(String), "click", "1"]);
}

// Test-side observation of the overlay page's own input events; product code is unchanged.
const overlayButton = caption => `[...document.querySelectorAll("button")].find(item => item.offsetParent && !item.disabled &&
  (${JSON.stringify(caption)} === "Draw" ? item.getAttribute("aria-label") === "Draw on pane" : item.textContent === "Done"))`;

// The desktop places the controls at the pane bottom with an 8px inset,
// centered, but moves them left (never right, never below the pane's left
// inset) when they would reach the pane's identity mark. The mark's width is
// not observable here, so the offset is measured: the left end of the
// centered placement lies inside the controls for every allowed shift, the
// host pointer is moved there, and the overlay's own pointer coordinates give
// its actual origin. The button is then aimed at from that origin.
async function locateOverlayButton(overlay, xdo, window, { pane, control }, caption, failure) {
  const [x, y, width, height, scale] = pane;
  const [buttonX, buttonY, overlayWidth, overlayHeight] = control;
  const inset = 8;
  const centered = Math.round(x + (width - overlayWidth) / 2);
  const top = y + height - inset - overlayHeight;
  // The probe is inside for every allowed shift only while the controls are
  // wider than the shift range (centered origin down to the pane inset).
  const range = centered - (x + inset);
  const probe = [Math.round((centered + 4) * scale), Math.round((top + overlayHeight / 2) * scale)];
  const approach = [probe[0] + Math.round(3 * scale), probe[1] + Math.round(2 * scale)];
  const geometry = { pane, control, centered, top, range, approach, probe };
  if (!(overlayWidth > range + 8 && overlayWidth > 8)) {
    await failure(`${caption}-locate`, { ...geometry, reason: "controls narrower than their possible shift" });
    throw new Error(`The ${caption} controls (${overlayWidth}px) are too narrow to locate inside a ${range}px shift range`);
  }
  const pointerEvents = async () => (await evaluate(overlay, "window.qualificationInput"))
    .filter(event => event.type === "pointerover" || event.type === "pointermove");
  // Each host move is made alone on a freshly cleared log, so its events can
  // only come from that move; the second must differ from the first by the
  // exact host displacement (host pixels / device scale), which ties both to
  // the requested host positions before the origin is derived.
  const moveTo = async (position, name) => {
    await recordOverlayInput(overlay, caption);
    await exec(xdo, ["mousemove", "--window", window, ...position.map(String)]);
    return observeWhen(`the host pointer at the ${caption} ${name}`, async () => (await pointerEvents()).at(-1), 5_000);
  };
  let arrived, approached;
  try {
    approached = await moveTo(approach, "approach");
    const expected = [(probe[0] - approach[0]) / scale, (probe[1] - approach[1]) / scale];
    await recordOverlayInput(overlay, caption);
    await exec(xdo, ["mousemove", "--window", window, ...probe.map(String)]);
    arrived = await observeWhen(`the host pointer at the ${caption} probe`, async () =>
      (await pointerEvents()).find(event => Math.abs(event.x - approached.x - expected[0]) <= 1 &&
        Math.abs(event.y - approached.y - expected[1]) <= 1), 5_000);
  } catch (error) {
    await failure(`${caption}-locate`, { ...geometry, approached,
      input: await bounded(() => evaluate(overlay, "window.qualificationInput")), geometry: await bounded(() => overlayGeometry(overlay, caption)) });
    throw error;
  }
  const origin = [probe[0] / scale - arrived.x, probe[1] / scale - arrived.y];
  const point = [Math.round((origin[0] + buttonX) * scale), Math.round((origin[1] + buttonY) * scale)];
  const measured = { ...geometry, approached, arrived, origin, shift: centered - origin[0], point };
  // Kept on success too: the measured placement of each control pressed.
  if (failure.evidence) await bounded(() => writeFile(join(failure.evidence, `overlay-${caption}-geometry.json`),
    JSON.stringify(measured, null, 2) + "\n"));
  return Object.assign(point, { measured });
}

const overlayGeometry = (overlay, caption) => evaluate(overlay, `(() => {
  const button = ${overlayButton(caption)};
  const rect = button?.getBoundingClientRect();
  return { innerWidth, innerHeight, devicePixelRatio, button: rect && [rect.x, rect.y, rect.width, rect.height],
    buttons: [...document.querySelectorAll("button")].filter(item => item.offsetParent)
      .map(item => item.getAttribute("aria-label") ?? item.textContent) };
})()`);

async function recordOverlayInput(overlay, caption) {
  // The listeners stay on the overlay page across presses, so the intended
  // button is replaced on every press rather than captured once.
  await evaluate(overlay, `(() => {
    window.qualificationInput = [];
    window.qualificationTarget = () => ${overlayButton(caption)};
    if (window.qualificationListening) return true;
    window.qualificationListening = true;
    for (const type of ["pointerover", "pointermove", "pointerdown", "pointerup", "click"]) {
      addEventListener(type, event => {
        if (type === "pointermove" && window.qualificationInput.at(-1)?.type === "pointermove") window.qualificationInput.pop();
        const button = event.target.closest?.("button");
        window.qualificationInput.push({ type, x: event.clientX, y: event.clientY,
          button: button ? button.getAttribute("aria-label") ?? button.textContent : null,
          onTarget: !!button && button === window.qualificationTarget?.() });
      }, { capture: true });
    }
    return true;
  })()`);
}

async function pressOverlayButton(overlay, xdo, window, point, caption, failure) {
  const label = `${caption} control`;
  await recordOverlayInput(overlay, caption);
  const input = () => evaluate(overlay, "window.qualificationInput");
  const geometry = () => overlayGeometry(overlay, caption);
  // Move first and require the host pointer to reach the intended button, so
  // a wrong target is reported with its measured geometry instead of clicking
  // blind. A pointer already resting there produces no motion event, so the
  // button's hover state also counts.
  await exec(xdo, ["mousemove", "--window", window, ...point.map(String)]);
  try {
    await observeWhen(`the host pointer over the ${label}`, async () =>
      await evaluate(overlay, `!!(${overlayButton(caption)})?.matches(":hover")`) ||
      (await input()).some(event => event.onTarget && (event.type === "pointerover" || event.type === "pointermove")), 5_000);
  } catch (error) {
    await failure(`${caption}-pointer`, { point, measured: point.measured, input: await bounded(input), geometry: await bounded(geometry) });
    throw error;
  }
  await exec(xdo, ["click", "1"]);
  try {
    await observeWhen(`the ${label} to receive the host click`, async () => (await input())
      .some(event => event.onTarget && event.type === "click"), 5_000);
  } catch (error) {
    await failure(`${caption}-click`, { point, measured: point.measured, input: await bounded(input), geometry: await bounded(geometry) });
    throw error;
  }
}

async function screenshot(chrome, path) {
  const { data } = await chrome.call("Page.captureScreenshot", { format: "png" });
  await writeFile(path, Buffer.from(data, "base64"));
}

// The chrome's own drawing record for the pane: completed strokes and the
// stroke still in progress (completed only on pointerup or pointercancel).
const drawingState = ({ paneViewId }) => `(() => {
  const drawing = drawings.get(${JSON.stringify(paneViewId)});
  return drawing ? { strokes: drawing.strokes.map(stroke => stroke.points.length),
    inProgress: drawing.stroke ? drawing.stroke.points.length : 0 } : { closed: true };
})()`;

async function draw(chrome, xdo, window, selection, phase, evidence, profile, failure) {
  await clickDrawButton(chrome, xdo, window, selection, "Draw", profile, failure);
  const offset = phase === "seed-first" ? 0 : 1;
  const points = await observeWhen("the actual drawing canvas", () => evaluate(chrome, `(() => {
    const canvas = document.querySelector(".drawing");
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return [[0.20, 0.29], [0.36, 0.39], [0.50, 0.34]].map(([x, y]) => [
      Math.round((rect.x + rect.width * x) * devicePixelRatio),
      Math.round((rect.y + rect.height * (y + ${offset} * 0.18)) * devicePixelRatio)
    ]);
  })()`));
  if (chrome.legacy) {
    await exec(xdo, ["mousemove", "--window", window, ...points[0].map(String), "mousedown", "1",
      "mousemove", "--window", window, ...points[1].map(String),
      "mousemove", "--window", window, ...points[2].map(String), "mouseup", "1"]);
  } else {
    // The same host gesture, paced by what the pane's drawing has received:
    // Done sends only completed strokes, so the stroke must be completed first.
    const state = () => evaluate(chrome, drawingState(selection));
    const before = await observeWhen("the open drawing for the intended pane", async () => {
      const value = await state();
      return !value.closed && value;
    }, 10_000);
    const step = async (name, args, reached) => {
      await exec(xdo, args);
      try {
        return await observeWhen(`the drawing to receive ${name}`, async () => {
          const value = await state();
          return reached(value) && value;
        }, 10_000);
      } catch (error) {
        await failure(`gesture-${name}`, { points, before, drawing: await bounded(state) });
        throw error;
      }
    };
    await step("pointerdown", ["mousemove", "--window", window, ...points[0].map(String), "mousedown", "1"],
      value => value.inProgress >= 1);
    await step("pointer moves", ["mousemove", "--window", window, ...points[1].map(String),
      "mousemove", "--window", window, ...points[2].map(String)], value => value.inProgress >= 2);
    await step("pointerup", ["mouseup", "1"], value => !value.inProgress &&
      value.strokes.length === before.strokes.length + 1 && value.strokes.at(-1) >= 2);
  }
  await screenshot(chrome, join(evidence, "drawing-gesture.png"));
  await clickDrawButton(chrome, xdo, window, selection, "Done", profile, failure);
  if (!chrome.legacy) {
    try {
      await observeWhen("Done to close the drawing in the intended pane",
        async () => (await evaluate(chrome, drawingState(selection))).closed, 10_000);
    } catch (error) {
      await failure("done-closure", { drawing: await bounded(() => evaluate(chrome, drawingState(selection))) });
      throw error;
    }
  }
}

async function main(phase, contextPath) {
  assert.ok(phases.has(phase) && contextPath, "usage: annotation-ui-linux.mjs PHASE CONTEXT_JSON");
  const context = await readJson(contextPath);
  assert.ok(Array.isArray(context.profiles) && context.profiles.length === context.profilePids?.length,
    "A profile PID is required for each isolated Electron profile");
  const evidence = resolve(context.evidenceDir, `outbound-${phase}`);
  const target = await readJson(join(evidence, "drawing-target.json"));
  const selection = await observeWhen("the original saved pane and entry", async () => {
    for (const [index, profile] of context.profiles.entries()) {
      const state = await installation(profile);
      const located = state && findSource(state, target);
      if (located) return { index, profile, ...located };
    }
  });
  const xdo = process.env.SURF_ACE_QUALIFICATION_XDOTOOL || "xdotool";
  const pid = context.profilePids[selection.index];
  assert.ok(Number.isSafeInteger(pid) && pid > 0, "Invalid desktop process PID");
  const window = await observeWhen("the isolated Surf Ace window", async () => {
    let output;
    try {
      output = (await exec(xdo, ["search", "--onlyvisible", "--all", "--pid", String(pid), "--name", "^Surf Ace"])).stdout;
    } catch (error) {
      if (error.code === 1) return;
      throw error;
    }
    const ids = output.trim().split("\n").filter(Boolean);
    assert.equal(ids.length, 1, "The drawing profile must have one visible Surf Ace window");
    return ids[0];
  });
  await exec(xdo, ["windowraise", window, "windowfocus", "--sync", window]);

  const chrome = await connectChrome(selection.profile, selection);
  // Bounded fixture evidence for a failed step: what the driver observed, a
  // chrome screenshot and the profile's installation file at that moment.
  // Never throws, so the caller's named failure is the one reported.
  const failure = async (name, details) => {
    const base = join(evidence, `input-failure-${name}`);
    await bounded(() => writeFile(`${base}.json`, JSON.stringify({ phase, step: name, ...details }, null, 2) + "\n"));
    await bounded(() => screenshot(chrome, `${base}.png`));
    await bounded(() => copyFile(join(selection.profile, "outbound", "installation.json"), `${base}-installation.json`));
  };
  failure.evidence = evidence;
  try {
    const savedBefore = selection.pane.drawings?.[target.entryId]?.eventId;
    if (phase !== "observe-upgrade-offline") await draw(chrome, xdo, window, selection, phase, evidence, selection.profile, failure);
    const saved = await observeWhen("Done to commit the drawing in the original pane", async () => {
      const state = await installation(selection.profile);
      const located = state && findSource(state, target);
      const drawing = located?.pane.drawings?.[target.entryId];
      if (!drawing || (phase !== "observe-upgrade-offline" && drawing.eventId === savedBefore)) return;
      const pending = state.annotations.windows.some(window => window.windowRef === selection.windowRef &&
        window.pending.some(item => item.kind === "frame_commit" && item.paneRef === selection.pane.ref &&
          item.sourceEventId === drawing.eventId));
      return { frame: drawing.frame, pending };
    }).catch(async error => {
      await failure("commit", { savedBefore,
        drawing: chrome.legacy ? "legacy" : await bounded(() => evaluate(chrome, drawingState(selection))) });
      throw error;
    });
    assert.ok(saved.frame.strokes.some(stroke => stroke.points.length >= 2), "Committed drawing has no pointer stroke");
    if (phase !== "seed-first") assert.ok(saved.pending, "The offline frame is missing its pending delivery intent");
    const offlineObservation = phase === "observe-upgrade-offline";
    await observeWhen(offlineObservation ? "the restored Draw control with Pending name" : "the drawing tool to close",
      async () => {
        if (chrome.legacy) return evaluate(chrome, `(() => {
          const control = ${drawingControl(selection)};
          return control?.draw.textContent === "Draw" &&
            (${!offlineObservation} || control.badge.textContent === "Pending name");
        })()`);
        if (!await evaluate(chrome, `!drawings.has(${JSON.stringify(selection.paneViewId)})`)) return false;
        if (!offlineObservation) return true;
        const overlay = await connectControls(selection.profile, selection);
        try {
          return await evaluate(overlay, `document.title === "Pending name"`);
        } finally {
          overlay.close();
        }
      });
    const screenshotPath = join(evidence, "annotation-ui.png");
    await screenshot(chrome, screenshotPath);
    const { frame } = saved;
    assert.equal(frame.entryId, target.entryId);
    console.log(JSON.stringify({
      windowId: target.windowId, paneId: target.paneId, entryId: frame.entryId, frameId: frame.frameId,
      viewport: frame.viewport, strokes: frame.strokes,
      imageSha256: createHash("sha256").update(Buffer.from(frame.image, "base64")).digest("hex"),
      screenshot: screenshotPath, delivery: phase === "seed-first" ? "drawn" : "pending",
    }));
  } finally {
    chrome.close();
  }
}

await main(...process.argv.slice(2));
