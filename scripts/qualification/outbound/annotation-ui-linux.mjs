#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const phases = new Set(["seed-first", "save-first-offline", "observe-upgrade-offline"]);

async function observeWhen(description, read) {
  const deadline = AbortSignal.timeout(30_000);
  while (!deadline.aborted) {
    const value = await read(deadline);
    if (value) return value;
    await delay(75);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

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
  const target = {
    close: () => socket.close(),
    opened: new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    }),
    async call(method, params = {}) {
      return new Promise((resolve, reject) => {
        const controller = new AbortController();
        const options = { signal: controller.signal };
        const fail = () => {
          controller.abort();
          reject(new Error(`Chromium DevTools closed during ${method}`));
        };
        socket.addEventListener("error", fail, options);
        socket.addEventListener("close", fail, options);
        socket.addEventListener("message", ({ data }) => {
          const reply = JSON.parse(data);
          if (reply.id !== 1) return;
          controller.abort();
          if (reply.error) reject(new Error(reply.error.message));
          else resolve(reply.result);
        }, options);
        socket.send(JSON.stringify({ id: 1, method, params }));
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

async function clickDrawButton(chrome, xdo, window, selection, caption, profile) {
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
        const [x, y, width, height, scale] = pane;
        const [buttonX, buttonY, overlayWidth, overlayHeight] = control;
        // The overlay is centered at the pane bottom with an 8px inset.
        return [Math.round((Math.round(x + (width - overlayWidth) / 2) + buttonX) * scale),
                Math.round((y + height - 8 - overlayHeight + buttonY) * scale)];
      });
    } finally {
      overlay.close();
    }
  }
  await exec(xdo, ["mousemove", "--window", window, ...point.map(String), "click", "1"]);
}

async function screenshot(chrome, path) {
  const { data } = await chrome.call("Page.captureScreenshot", { format: "png" });
  await writeFile(path, Buffer.from(data, "base64"));
}

async function draw(chrome, xdo, window, selection, phase, evidence, profile) {
  await clickDrawButton(chrome, xdo, window, selection, "Draw", profile);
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
  await exec(xdo, ["mousemove", "--window", window, ...points[0].map(String), "mousedown", "1",
    "mousemove", "--window", window, ...points[1].map(String),
    "mousemove", "--window", window, ...points[2].map(String), "mouseup", "1"]);
  await screenshot(chrome, join(evidence, "drawing-gesture.png"));
  await clickDrawButton(chrome, xdo, window, selection, "Done", profile);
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
  try {
    const savedBefore = selection.pane.drawings?.[target.entryId]?.eventId;
    if (phase !== "observe-upgrade-offline") await draw(chrome, xdo, window, selection, phase, evidence, selection.profile);
    const saved = await observeWhen("Done to commit the drawing in the original pane", async () => {
      const state = await installation(selection.profile);
      const located = state && findSource(state, target);
      const drawing = located?.pane.drawings?.[target.entryId];
      if (!drawing || (phase !== "observe-upgrade-offline" && drawing.eventId === savedBefore)) return;
      const pending = state.annotations.windows.some(window => window.windowRef === selection.windowRef &&
        window.pending.some(item => item.kind === "frame_commit" && item.paneRef === selection.pane.ref &&
          item.sourceEventId === drawing.eventId));
      return { frame: drawing.frame, pending };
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
