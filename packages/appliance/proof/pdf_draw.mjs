// Drive a real packaged appliance Draw draft and compare the two CLI captures.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";

const [cli, address, profile, pdf, evidence] = process.argv.slice(2);
await mkdir(evidence);
const exec = promisify(execFile);

async function until(description, operation) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const value = await operation();
    if (value) return value;
    await pause(80);
  }
  throw new Error(description);
}

async function command(...args) {
  const { stdout } = await exec(cli, args, { timeout: 20_000 }).catch((error) => {
    if (error.stdout) return error;
    throw error;
  });
  const receipt = JSON.parse(stdout);
  await appendFile(join(evidence, "receipts.jsonl"), JSON.stringify({ args, receipt }) + "\n");
  assert.notEqual(receipt.type, "error", JSON.stringify(receipt));
  return receipt;
}

async function follow(original, ready) {
  const check = (receipt) => {
    assert.equal(receipt.requestId, original.requestId);
    assert.ok(!["failed", "superseded", "not_committed"].includes(receipt.state), JSON.stringify(receipt));
    return ready(receipt) && receipt;
  };
  return check(original) || await until("original receipt stayed incomplete", async () =>
    check(await command("status", original.requestId)));
}

await until("the packaged PDF pane did not enroll", async () => {
  const directory = await command("list");
  return directory.windows?.some((window) => window.online &&
    window.panes.some((pane) => `${window.windowLabel}${pane.paneLabel}` === address));
});
const entry = await follow(await command("show", address, "--pdf", pdf), (receipt) =>
  ["loaded", "displayed"].includes(receipt.state) && receipt.entryId);

// The pane's controls float in their own overlay page, titled with the pane address.
const target = (matches, description) => until(description, async () => {
  try {
    const [port] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n");
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const target = targets.find(matches);
    if (!target) return undefined;
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket, "open");
    return socket;
  } catch {
    return undefined;
  }
});
const chrome = await target(({ url }) => url.endsWith("/chrome.html"),
  "packaged appliance chrome did not expose its disposable test target");
const controls = await target(({ url, title }) => url.includes("/overlay.html?part=controls") && title === address,
  "the pane controls did not expose their disposable test target");

let nextId = 0;
function cdp(method, params = {}, socket = chrome) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    function receive({ data }) {
      const response = JSON.parse(data);
      if (response.id !== id) return;
      socket.removeEventListener("message", receive);
      if (response.error) reject(new Error(response.error.message));
      else resolve(response.result);
    }
    socket.addEventListener("message", receive);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression, socket = chrome) {
  const reply = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, socket);
  assert.ok(!reply.exceptionDetails, JSON.stringify(reply.exceptionDetails));
  return reply.result.value;
}

const mouse = (type, x, y, buttons, socket = chrome) =>
  cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1 }, socket);

try {
  const draw = await until("the Draw button is unavailable", () => evaluate(`(() => {
    const button = document.querySelector('button[aria-label="Draw on pane"]');
    const rect = button?.getBoundingClientRect();
    return rect?.width ? [rect.x + rect.width / 2, rect.y + rect.height / 2] : null;
  })()`, controls));
  await mouse("mousePressed", ...draw, 1, controls);
  await mouse("mouseReleased", ...draw, 0, controls);
  const stroke = await until("the frozen PDF draft did not appear", () => evaluate(`(() => {
    const rect = document.querySelector('canvas.drawing')?.getBoundingClientRect();
    return rect?.width ? [rect.x + rect.width / 3, rect.y + rect.height / 3] : null;
  })()`));
  await mouse("mousePressed", ...stroke, 1);
  await mouse("mouseMoved", stroke[0] + 80, stroke[1] + 30, 1);
  await mouse("mouseReleased", stroke[0] + 80, stroke[1] + 30, 0);
  await until("the Draw draft did not accept the test stroke", () =>
    evaluate("[...drawings.values()].some(({strokes}) => strokes.length === 1)"));

  const plainPath = join(evidence, "pdf-draft-base.png");
  const drawnPath = join(evidence, "pdf-draft-ink.png");
  const plain = await follow(await command("capture", address, "--out", plainPath), ({ state }) => state === "displayed");
  const drawn = await follow(await command("capture", address, "--out", drawnPath, "--include-drawings"),
    ({ state }) => state === "displayed");
  assert.equal(plain.entryId, entry.entryId);
  assert.equal(drawn.entryId, entry.entryId);
  assert.equal(drawn.presentationRevision, plain.presentationRevision);
  assert.deepEqual(drawn.viewport, plain.viewport);
  assert.deepEqual(drawn.composition, plain.composition);
  assert.ok(plain.composition?.outputId?.startsWith("drm:"));
  assert.deepEqual([drawn.width, drawn.height], [plain.width, plain.height]);
  const { pixelRect, rotation } = plain.composition;
  assert.deepEqual([plain.width, plain.height],
    rotation % 180 ? [pixelRect.height, pixelRect.width] : [pixelRect.width, pixelRect.height]);

  const files = await Promise.all([plainPath, drawnPath].map(async (file) => (await readFile(file)).toString("base64")));
  const colors = await evaluate(`Promise.all(${JSON.stringify(files)}.map(async (data) => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + data;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const rgba = context.getImageData(0, 0, image.width, image.height).data;
    let pdf = 0, ink = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      const [r, g, b] = [rgba[i], rgba[i + 1], rgba[i + 2]];
      if (Math.abs(r - 23) <= 2 && Math.abs(g - 51) <= 2 && Math.abs(b - 89) <= 2) pdf++;
      if (r === 242 && g === 101 && b === 76) ink++;
    }
    return { pdf, ink };
  }))`);
  assert.ok(colors[0].pdf > 50 && colors[1].pdf > 50, JSON.stringify(colors));
  assert.equal(colors[0].ink, 0);
  assert.ok(colors[1].ink > 0, JSON.stringify(colors));
  console.log(JSON.stringify({ entryId: plain.entryId, presentationRevision: plain.presentationRevision,
    composition: plain.composition, colors }));
} finally {
  chrome.close();
  controls.close();
}
