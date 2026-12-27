// Drives the real app with the system's own mouse: what is under the window and pane label gets
// every event (DESIGN.md 15.1), the pane controls minimize while the content is in use, and the
// pane controls dropped in the redesign work again: Font Size and its shortcuts, Browser Back,
// Forward and Reload, and the visible provenance (DESIGN.md 15.3).
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import electron from "electron";
import pixelEvidence from "../../../scripts/release/png-pixel-evidence.cjs";

const exec = promisify(execFile);
const mac = process.platform === "darwin";
const { SURF_ACE_TEST_SERVICE: serviceEntry, SURF_ACE_TEST_CLI: cli, SURF_ACE_TEST_MOUSE: mouseTool,
  SURF_ACE_TEST_COMPOSITOR: compositor, SURF_ACE_TEST_NATIVE: nativeProgram } = process.env;
assert(serviceEntry && cli && mouseTool && process.env.DATABASE_URL && process.env.WITNESS_DATABASE_URL,
  "Set the real service and CLI paths, the mouse tool and the isolated store and witness URLs.");
const out = resolve(process.argv[2] ?? "pointer-output");
await mkdir(out);
const runtime = join(out, "run");
await mkdir(runtime, { mode: 0o700 });
const control = join(runtime, "compositor");
const config = join(runtime, "compositor.json");
const rotation = Number(process.env.SURF_ACE_TEST_ROTATION ?? 0);
const scale = Number(process.env.SURF_ACE_TEST_SCALE ?? 1);
const children = new Set();
// Read-only: where the controls are, and what a page shows. Input always comes from the system's mouse and keyboard.
const debugPort = 9339;

async function until(what, read, seconds = 30) {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (value) return value;
    assert(performance.now() < deadline, `${what}: not seen in ${seconds} seconds`);
    await pause(40);
  }
}

function start(binary, args, env, log) {
  const file = openSync(join(out, log), "a");
  const child = spawn(binary, args, { env, stdio: ["ignore", file, "pipe"], detached: true });
  child.stderr.on("data", (data) => writeFile(join(out, log), data, { flag: "a" }));
  child.once("exit", () => children.delete(child));
  closeSync(file);
  children.add(child);
  return child;
}

async function stop(child) {
  if (!children.has(child)) return;
  const done = once(child, "exit");
  process.kill(-child.pid, "SIGTERM");
  const timer = setTimeout(() => process.kill(-child.pid, "SIGKILL"), 10_000);
  await done;
  clearTimeout(timer);
}

// Each page reports the events that reach it, and where the mouse was on the screen.
const events = [];
const sizes = new Map();
const loads = [];
const site = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const name = url.searchParams.get("name");
  if (request.method === "POST") {
    let body = "";
    request.on("data", (data) => body += data);
    request.on("end", () => {
      const event = JSON.parse(body);
      if (event.type === "size") sizes.set(name, event);
      else events.push({ name, ...event });
      response.writeHead(204).end();
    });
    return;
  }
  loads.push(url.search);
  response.writeHead(200, { "content-type": "text/html" });
  const next = new URLSearchParams(url.searchParams);
  next.set("step", String(Number(url.searchParams.get("step") ?? 1) + 1));
  response.end(`<!doctype html><title>${name}</title><body style="margin:0;height:6000px;background:#${url.searchParams.get("color")}">
    <a href="?${next}" style="position:fixed;left:20px;top:20px;width:120px;height:50px;background:#fff">next</a><script>
    let last = Promise.resolve();
    const send = (body) => last = last.then(() => fetch(location.href, { method: "POST", body: JSON.stringify(body) }));
    const size = () => send({ type: "size", width: innerWidth, height: innerHeight });
    addEventListener("resize", size); size();
    const place = (event) => ({ type: event.type, x: event.clientX, y: event.clientY, left: event.screenX - event.clientX, top: event.screenY - event.clientY });
    addEventListener("pointermove", (event) => { for (const each of event.getCoalescedEvents()) send({ ...place(each), buttons: event.buttons }); });
    for (const type of ["pointerdown", "pointerup", "click", "wheel"]) addEventListener(type, (event) => send(place(event)), { passive: true });
    addEventListener("scroll", () => send({ type: "scroll", y: scrollY }));
  </script>`);
});
site.listen(0, "127.0.0.1");
await once(site, "listening");
const page = (name, color) => `http://127.0.0.1:${site.address().port}/?name=${name}&color=${color}`;

function pdf() {
  const draw = "0.12 0.42 0.62 rg 0 0 612 792 re f";
  const kids = [0, 1, 2, 3].map((index) => `${3 + index} 0 R`).join(" ");
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${kids}] /Count 4 >>`,
    ...Array(4).fill("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R >>"),
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`];
  let data = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = data.length;
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  return data + `xref\n0 8\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}` +
    `trailer\n<< /Root 1 0 R /Size 8 >>\nstartxref\n${data.length}\n%%EOF\n`;
}

try {
  const service = start(process.execPath, [serviceEntry], { ...process.env, HOST: "127.0.0.1", PORT: "0" }, "service.log");
  let port;
  for await (const line of createInterface({ input: service.stderr })) {
    if (line.startsWith("{") && JSON.parse(line).type === "listening") {
      port = JSON.parse(line).port;
      break;
    }
  }
  assert(port, "Service did not reach its listening state");
  service.stderr.resume();
  const address = `ws://127.0.0.1:${port}/ws`;
  const call = async (...args) => {
    const { stdout } = await exec(cli, ["--service", address, "--state-root", join(out, "controller"), ...args])
      .catch((error) => error.stdout ? error : Promise.reject(error));
    await writeFile(join(out, "cli.jsonl"), JSON.stringify({ args, response: JSON.parse(stdout) }) + "\n", { flag: "a" });
    return JSON.parse(stdout);
  };
  const settled = async (...args) => {
    const first = await call(...args);
    const { requestId } = first;
    assert(requestId, JSON.stringify(first));
    const result = await until(args.join(" "), async () => {
      const receipt = await call("status", requestId);
      assert.notEqual(receipt.state, "failed", JSON.stringify(receipt));
      return receipt.state === "displayed" && receipt;
    });
    return result;
  };

  const app = process.env.SURF_ACE_TEST_ELECTRON_A ?? electron;
  const appArgs = [...(process.env.SURF_ACE_TEST_UNSANDBOXED === "1" ? ["--no-sandbox"] : []),
    "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(out, "display")}`, ...(app === electron ? [resolve(import.meta.dirname, "..")] : [])];
  const env = { ...process.env, SURF_ACE_URL: address };
  if (compositor) {
    env.XDG_RUNTIME_DIR = runtime;
    await writeFile(config, JSON.stringify({ root4: { display_scale_factor: scale } }));
    const intent = {
      process: { command: app, args: [...appArgs, "--ozone-platform=wayland"], env: {
        SURF_ACE_COMPOSITOR_SOCKET: control, SURF_ACE_WAYLAND_APP_ID: "surf-ace-electron", SURF_ACE_URL: address,
      } },
      binding: { kind: "app_id", app_id: "surf-ace-electron" },
    };
    start(compositor, ["serve", "--runtime", "winit", "--socket-path", control, "--config", config, "--main-app-launch-intent-json", JSON.stringify(intent)],
      { ...env, WINIT_UNIX_BACKEND: "x11" }, "display.log");
  } else {
    start(app, [...appArgs, ...(process.platform === "linux" ? ["--disable-gpu"] : [])], env, "display.log");
  }
  const window = (await until("the display joined", async () => (await call("list")).windows?.find((item) => item.online), 60));
  const label = `${window.windowLabel}${window.panes[0].paneLabel}`;

  /** Asks the compositor. */
  const rpc = async (request) => {
    const { stdout } = await exec(process.execPath, ["-e", `const s = require("net").connect(process.argv[1], () => s.write(process.argv[2] + "\\n"));
      s.on("data", (d) => { process.stdout.write(d); if (d.includes(10)) s.destroy(); });`, control, JSON.stringify(request)], { maxBuffer: 1 << 26 });
    return JSON.parse(stdout);
  };

  // The mouse. A compositor's output is an X window, which can be scaled and rotated.
  let output;
  if (compositor) {
    const id = (await exec(mouseTool, ["search", "--onlyvisible", "--class", ""])).stdout.trim().split("\n").at(-1);
    const { stdout } = await exec(mouseTool, ["getwindowgeometry", "--shell", id]);
    const [x, y, width, height] = ["X", "Y", "WIDTH", "HEIGHT"].map((key) => Number(stdout.match(new RegExp(`^${key}=(.*)$`, "m"))[1]));
    output = { x, y, width, height };
  }
  const device = ({ x, y }) => {
    if (!output) return [Math.round(x), Math.round(y)];
    const { width, height } = output;
    const [dx, dy] = { 0: [x * scale, y * scale], 90: [y * scale, height - x * scale],
      180: [width - x * scale, height - y * scale], 270: [width - y * scale, x * scale] }[rotation];
    return [Math.round(output.x + dx), Math.round(output.y + dy)];
  };
  let held = false;
  const tool = (...args) => exec(mouseTool, args.map(String));
  const mouse = {
    move: (point) => mac ? tool(held ? "drag" : "move", ...device(point)) : tool("mousemove", ...device(point)),
    down: (point) => { held = true; return mac ? tool("down", ...device(point)) : tool("mousedown", 1); },
    up: (point) => { held = false; return mac ? tool("up", ...device(point)) : tool("mouseup", 1); },
    wheel: (point) => mac ? tool("scroll", ...device(point)) : tool("click", 5),
    async press(point) {
      await this.move(point);
      await this.down(point);
      await this.up(point);
    },
  };

  /** Evaluates in the first page that matches; the result as a value. */
  async function inspect(match, expression) {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const target = list.find((item) => item.type === "page" && match(item));
    if (!target) return undefined;
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    const reply = new Promise((resolve) => { socket.onmessage = ({ data }) => resolve(JSON.parse(data)); });
    socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    const { result } = await reply;
    socket.close();
    return result?.result?.value;
  }
  const titles = new Map();
  const controls = (pane, expression) => inspect((item) => item.url.includes("/overlay.html") && item.title === titles.get(pane.name), expression);
  /** A pane control on the screen, found by its accessible name. */
  async function controlAt(pane, name) {
    // The controls are found once they have settled: two readings a moment apart agree.
    let last;
    const found = await until(`${pane.name}: ${name}`, async () => {
      const now = await reading();
      const same = now && JSON.stringify(now) === JSON.stringify(last);
      last = now;
      if (!same) await pause(150);
      return same && now;
    }, 10);
    async function reading() { return controls(pane, `(() => {
      const button = [...document.querySelectorAll("button")].find((item) => item.offsetParent && (item.getAttribute("aria-label") ?? item.textContent) === ${JSON.stringify(name)});
      if (!button) return null;
      const box = button.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: innerWidth, height: innerHeight, disabled: button.disabled };
    })()`); }
    // The guess comes from the label's size; where the mouse lands in the controls corrects it.
    const place = await controlsAt(pane, found);
    const guess = { x: Math.round(place.x + found.x), y: Math.round(place.y + found.y) };
    await controls(pane, `if (!window.surfAceProof) { window.surfAceProof = true;
      addEventListener("pointermove", (event) => { window.surfAceSeen = [event.clientX, event.clientY]; }, true); }
      window.surfAceSeen = null; 1`);
    await mouse.move(pane.free.screen);
    await mouse.move(pane.at(guess.x, guess.y).screen);
    await pause(150);
    const seen = await controls(pane, "window.surfAceSeen");
    const point = seen ? { x: Math.round(guess.x + found.x - seen[0]), y: Math.round(guess.y + found.y - seen[1]) } : guess;
    return { ...pane.at(point.x, point.y), disabled: found.disabled };
  }
  /** The pane's label, from the window page that lays it out: the left or only one, or the right one. */
  async function labelBox(pane) {
    const boxes = await inspect((item) => item.url.includes("/chrome.html"), `[...document.querySelectorAll("#labels .label")]
      .filter((node) => !node.hidden).map((node) => [node.getBoundingClientRect(), node.querySelector(".mark").getBoundingClientRect()])
      .sort(([a], [b]) => a.x - b.x).map(([box, mark]) => ({ width: Math.ceil(box.width), height: Math.ceil(box.height), mark: Math.ceil(mark.width) }))`);
    const { width, height, mark } = titles.get(pane.name) === titles.get("sibling") ? boxes.at(-1) : boxes[0];
    // markX: where the window letter and pane number begin; a notice above them can be wider.
    return { x: pane.width - 8 - width, y: pane.height - 8 - height, width, height, markX: pane.width - 8 - mark };
  }
  /** Where the controls are in the pane: bottom center, or at the bottom left of the pane number when they would reach it. */
  async function controlsAt(pane, { width, height }) {
    const label = await labelBox(pane);
    const center = Math.round((pane.width - width) / 2);
    return { x: center + width > label.markX - 8 ? Math.max(8, label.markX - 8 - width) : center, y: pane.height - 8 - height };
  }
  /** Where an element of the controls is on the screen. */
  async function placeOf(pane, selector) {
    const found = await controls(pane, `(() => {
      const box = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();
      return box && { x: box.x + box.width / 2, y: box.y + box.height / 2, width: innerWidth, height: innerHeight };
    })()`);
    assert(found, `${pane.name}: ${selector} is not in the controls`);
    const place = await controlsAt(pane, found);
    return pane.at(Math.round(place.x + found.x), Math.round(place.y + found.y));
  }
  const shown = (pane, selector) => controls(pane, `!!document.querySelector(${JSON.stringify(selector)})?.offsetParent`);
  const key = (name) => mac ? tool("key", name) : tool("key", `ctrl+${name}`);
  /** A key with no modifier. */
  const type = (name) => mac ? tool("type", name) : tool("key", name);
  /** A key with Meta: Command on macOS, Super elsewhere. */
  const meta = (name) => mac ? tool("key", name) : tool("key", `super+${name}`);
  /** Back by Cmd (macOS) or Ctrl with Alt and the left arrow. */
  const altBack = () => mac ? tool("altkey", "left") : tool("key", "ctrl+alt+Left");

  // Finds the page on the screen by moving over it.
  async function locate(name) {
    const wide = output && (rotation % 180 ? output.height : output.width) / scale;
    const size = await until(`${name} loaded`, () => (!wide || sizes.get(name)?.width === wide) && sizes.get(name))
      .catch((error) => { throw new Error(`${error.message}: wanted ${wide}, has ${JSON.stringify(sizes.get(name))} on ${JSON.stringify(output)}`); });
    const seen = events.length;
    const probe = compositor ? { x: 60, y: 60 } : { x: 400, y: 300 };
    const event = await until(`the mouse over ${name}`, async () => {
      probe.x += 1;
      await mouse.move(probe);
      await pause(40);
      return events.slice(seen).find((item) => item.name === name && item.type === "pointermove");
    });
    const origin = { x: compositor ? 0 : event.left, y: compositor ? 0 : event.top };
    return paneAt(name, origin, size);
  }
  function paneAt(name, origin, { width, height }) {
    const digit = Math.min(width, height) / 4;
    const at = (x, y) => ({ x, y, name, screen: { x: origin.x + x, y: origin.y + y } });
    return {
      name, origin, width, height, digit, at,
      // Clear of the link at the top left and of the open controls at the bottom.
      free: at(Math.round(width * 0.3), Math.round(height * 0.2)),
      underLabel: at(Math.round(width - 8 - digit * 0.25), Math.round(height - 8 - digit * 0.45)),
      bar: at(Math.round(width / 2), height - 33),
      dock: at(44, height - 44),
    };
  }
  const near = (event, point) => Math.abs(event.x - point.x) <= 1.5 && Math.abs(event.y - point.y) <= 1.5;
  const reached = (since, point, type) => events.slice(since).some((event) =>
    event.name === point.name && event.type === type && (type === "scroll" || near(event, point)));
  const arrives = (since, point, type, what) => until(`${type} ${what}`, () => reached(since, point, type), 5);
  /** Whether the page has this point, judged by where the mouse is seen next. */
  async function pageHas(pane, point) {
    await mouse.move(pane.free.screen);
    const since = events.length;
    await mouse.move(point.screen);
    await pause(250);
    await mouse.move(pane.free.screen);
    await arrives(since, pane.free, "pointermove", "over the open page");
    return reached(since, point, "pointermove");
  }
  // Minimized, the bar's place belongs to the page and Restore toolbar is shown; open, the controls cover it.
  // In a narrow pane the open controls can reach the Restore toolbar's corner, so its state comes from the controls.
  // Minimized, the page also has the place above the label.
  const barState = (pane) => async () => {
    const above = pane.at(pane.bar.x, (await labelBox(pane)).y - 8 - 40);
    const [bar, dock] = [await pageHas(pane, pane.bar) && await pageHas(pane, above), await shown(pane, ".dock")];
    return bar && dock ? "minimized" : !bar && !dock ? "open" : `page under the bar ${bar}, Restore toolbar shown ${dock}`;
  };
  async function bar(pane, expected, what) {
    const read = barState(pane);
    let state;
    for (let attempt = 0; attempt < 10 && state !== expected; attempt += 1) state = await read();
    assert.equal(state, expected, `${pane.name}: the pane controls ${what}`);
    console.log(`ok ${pane.name}: controls ${expected} ${what}`);
  }
  async function screen(name) {
    const file = join(out, name + ".png");
    if (compositor) assert.equal((await rpc({ type: "capture_screen", output_path: file })).ok, true);
    else if (mac) await exec("screencapture", ["-x", file]);
    else await exec("import", ["-window", "root", "-depth", "8", "png24:" + file]);
    return pixelEvidence.decodePng(await readFile(file));
  }
  // A picture of the label is a plain page with something on it. The pointer is in the picture too.
  const plain = (picture, points) => new Set(points.map(([x, y]) => picture.rgb(x, y))).size === 1;
  const spread = ({ x, y }, reach) => Array.from({ length: 2 * reach + 1 }, (_, index) => index - reach)
    .flatMap((step) => [{ x: x + step, y }, { x, y: y + step }]);
  async function labelShown(pane, name) {
    await mouse.move(pane.free.screen);
    await pause(300);
    await until(`${pane.name}: the label on the screen`, async () =>
      !plain(await screen(name), spread(pane.underLabel.screen, Math.round(pane.digit * 0.2)).map(device)), 10);
  }
  /** A point inside the notice, near its right end, from the window page that lays it out. Above the pane number,
   * or directly above the controls when they would cover it. */
  async function noticeAt(pane) {
    const found = await until(`${pane.name}: the notice laid out`, () => inspect((item) => item.url.includes("/chrome.html"), `(() => {
      const nodes = [...document.querySelectorAll("#labels .label")].filter((node) => !node.hidden)
        .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
      const node = ${titles.get(pane.name) === titles.get("sibling")} ? nodes.at(-1) : nodes[0];
      const notice = node?.querySelector(".notice");
      if (!notice || notice.hidden || !notice.textContent) return null;
      const [outer, box] = [node.getBoundingClientRect(), notice.getBoundingClientRect()];
      return { right: outer.right - box.right, middle: outer.bottom - (box.top + box.bottom) / 2 };
    })()`), 10);
    return pane.at(Math.round(pane.width - 8 - found.right - 30), Math.round(pane.height - 8 - found.middle));
  }
  // Straight down through the notice, clear of the scrollbar beside it.
  async function noticeShown(pane, name) {
    await mouse.move(pane.free.screen);
    await pause(300);
    await until(`${pane.name}: the notice on the screen`, async () => {
      // Read again each time: the notice can move above the controls a moment after it appears.
      const { x, y } = (await noticeAt(pane)).screen;
      return !plain(await screen(name), Array.from({ length: 33 }, (_, index) => ({ x, y: y + index - 16 })).map(device));
    }, 10);
  }
  async function underLabel(pane, what = "label", point = pane.underLabel) {
    await mouse.move(pane.free.screen);
    const since = events.length;
    await mouse.move(point.screen);
    await arrives(since, point, "pointermove", `under the ${what}`);
    await mouse.press(point.screen);
    for (const type of ["pointerdown", "pointerup", "click"]) await arrives(since, point, type, `under the ${what}`);
    await mouse.wheel(point.screen);
    await arrives(since, point, "wheel", `under the ${what}`);
    await arrives(since, point, "scroll", `from a wheel under the ${what}`);
    const dragged = events.length;
    await mouse.down(point.screen);
    const end = pane.at(pane.free.x + 20, pane.free.y + 20);
    await mouse.move(end.screen);
    await arrives(dragged, point, "pointerdown", `that starts a drag under the ${what}`);
    await until("the drag's movement", () => events.slice(dragged).some((event) => event.type === "pointermove" && event.buttons === 1), 5);
    await mouse.up(end.screen);
    await arrives(dragged, end, "pointerup", `that ends a drag from under the ${what}`);
    const across = events.length;
    await mouse.move(pane.free.screen);
    await mouse.down(pane.free.screen);
    await mouse.move(point.screen);
    await mouse.up(point.screen);
    await arrives(across, point, "pointerup", `that ends a drag under the ${what}`);
    console.log(`ok ${pane.name}: hover, press, scroll and drags under the ${what}`);
  }

  if (compositor) {
    if (rotation) {
      const reply = await rpc({ type: "set_output_rotation", rotation: `deg${rotation}` });
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
    }
  }

  titles.set("web", label);
  await settled("show", label, page("web", "206c9e"));
  const web = await locate("web");
  console.log(`web pane ${web.width}x${web.height} at ${web.origin.x},${web.origin.y}`);
  const failures = [];
  const check = async (what, work) => {
    try {
      await work();
    } catch (error) {
      failures.push(`${what}: ${error.message}`);
      console.log(`FAILED ${what}: ${error.message}`);
      await screen("failed " + what);
      held = false;
      if (!mac) await tool("mouseup", 1);
    }
  };
  const restore = async (pane) => {
    if (await barState(pane)() === "minimized") await mouse.press(pane.dock.screen);
    await bar(pane, "open", "after Restore toolbar");
  };

  await check("controls", async () => {
    await labelShown(web, "open");
    await bar(web, "open", "before the page is used");
    await mouse.press(web.free.screen);
    await bar(web, "minimized", "after a press in the page");
    await screen("minimized");
    await restore(web);
    await mouse.move(web.free.screen);
    await mouse.wheel(web.free.screen);
    await bar(web, "minimized", "after a scroll in the page");
    await restore(web);
  });
  await check("label", () => underLabel(web));

  // The page's scale as drawn: its 6000px tall body on the screen.
  const sitePage = (item) => item.url.startsWith(`http://127.0.0.1:${site.address().port}/?name=web`);
  const webScale = async () => Math.round(await inspect(sitePage, "document.body.getBoundingClientRect().height") / 60) / 100;
  const scaleIs = (read, expected, what) => until(`${what}: scale ${expected}`, async () => await read() === expected, 5);
  const resetText = () => controls(web, `document.querySelector('[aria-label^="Reset font size"]').textContent`);

  // DESIGN.md 15.3: the navigation pill shows the visible entry's "{chat} — {provider}", named
  // "Pushed by {chat}, using {provider}". Pushes carry neither name, so both fall back.
  await check("provenance", async () => {
    await restore(web);
    const seen = await controls(web, `(() => {
      const label = document.querySelector(".provenance");
      return { text: label.textContent, name: label.getAttribute("aria-label"), width: label.getBoundingClientRect().width, visible: !!label.offsetParent };
    })()`);
    assert(seen.visible && seen.width > 20, `the provenance is not shown: ${JSON.stringify(seen)}`);
    assert.equal(seen.text, "Unknown chat — Unknown provider");
    assert.equal(seen.name, "Pushed by \u2068Unknown chat\u2069, using \u2068Unknown provider\u2069");
    const at = await placeOf(web, ".provenance");
    await mouse.move(web.free.screen);
    assert(!plain(await screen("provenance"), spread(at.screen, 12).map(device)), "the provenance is not on the screen");
    console.log(`ok web: the navigation pill shows "${seen.text}"`);
  });

  // The Font Size control scales the pane's content: its popover's Increase, Decrease and Reset.
  await check("font size", async () => {
    await restore(web);
    await mouse.press((await controlAt(web, "Font Size")).screen);
    await until("the Font Size popover", () => shown(web, ".popover"), 5);
    assert.equal(await resetText(), "100");
    await mouse.press((await controlAt(web, "Increase font size")).screen);
    await scaleIs(webScale, 1.1, "Increase font size");
    await until("Reset showing 110", async () => await resetText() === "110", 5);
    await screen("font size");
    const decrease = await controlAt(web, "Decrease font size");
    await mouse.press(decrease.screen);
    await scaleIs(webScale, 1, "Decrease font size");
    await mouse.press(decrease.screen);
    await scaleIs(webScale, 0.9, "Decrease font size again");
    await until("Reset showing 90", async () => await resetText() === "90", 5);
    await mouse.press((await controlAt(web, "Reset font size, 90%")).screen);
    await scaleIs(webScale, 1, "Reset font size");
    await mouse.press((await controlAt(web, "Font Size")).screen);
    await until("the popover closed", async () => !await shown(web, ".popover"), 5);
    console.log("ok web: Font Size opens its popover, and Increase, Decrease and Reset scale the page");
  });

  // Cmd (macOS) or Ctrl with +, - and 0 scale the pane that has the keyboard. Minimizing closes the popover.
  await check("font size shortcuts", async () => {
    await restore(web);
    await mouse.press((await controlAt(web, "Font Size")).screen);
    await until("the Font Size popover", () => shown(web, ".popover"), 5);
    await mouse.press(web.free.screen);
    await bar(web, "minimized", "after a press with the popover open");
    for (const [name, expected] of [["equal", 1.1], ["equal", 1.2], ["minus", 1.1], ["0", 1]]) {
      await key(name);
      await scaleIs(webScale, expected, `${mac ? "Cmd" : "Ctrl"} ${name}`);
    }
    await restore(web);
    assert(!await shown(web, ".popover"), "the popover stayed open through minimizing");
    console.log("ok web: the font size shortcuts scale the page; minimizing closed the popover");
  });

  // Browser Back, Forward and Reload follow the web page's own history.
  await check("browser navigation", async () => {
    await restore(web);
    const where = async () => (await inspect(sitePage, "location.search")) ?? "";
    assert((await controlAt(web, "Browser Back")).disabled, "Browser Back is enabled before the page has history");
    assert((await controlAt(web, "Browser Forward")).disabled, "Browser Forward is enabled before the page has history");
    await mouse.press(web.at(80, 45).screen);
    await until("the linked page", async () => (await where()).includes("step=2"), 10);
    await restore(web);
    // A page that restores its scroll position on Back or Forward has been scrolled, which minimizes the controls, as it did before the redesign.
    const enabled = async (name) => {
      await restore(web);
      return until(`${name} enabled`, async () => { const found = await controlAt(web, name); return !found.disabled && found; }, 10);
    };
    await mouse.press((await enabled("Browser Back")).screen);
    await until("Browser Back", async () => !(await where()).includes("step=2"), 10);
    await mouse.press((await enabled("Browser Forward")).screen);
    await until("Browser Forward", async () => (await where()).includes("step=2"), 10);
    const before = loads.filter((search) => search.includes("step=2")).length;
    await restore(web);
    await mouse.press((await controlAt(web, "Browser Reload")).screen);
    await until("Browser Reload", () => loads.filter((search) => search.includes("step=2")).length > before, 10);
    console.log("ok web: Browser Back, Forward and Reload");
  });

  await check("drawing", async () => {
    await restore(web).catch(() => {});
    await mouse.press((await controlAt(web, "Draw on pane")).screen);
    const since = events.length;
    // The drawing has the pane once the page stops seeing the mouse.
    await until("drawing opened", async () => {
      const from = events.length;
      await mouse.move(web.at(web.free.x, web.free.y + 30).screen);
      await mouse.move(web.free.screen);
      await pause(200);
      return events.length === from;
    });
    assert(!reached(since, web.free, "pointerdown"));
    await mouse.move(web.free.screen);
    await mouse.down(web.free.screen);
    await mouse.move(web.underLabel.screen);
    await mouse.up(web.underLabel.screen);
    await labelShown(web, "drawing");
    // Draw, then Done beside it.
    await mouse.press((await controlAt(web, "Done")).screen);
    const { annotation } = await until("the drawing was delivered", async () => {
      const read = await call("read", label);
      return read.annotation?.delivery === "delivered" && read;
    });
    assert(annotation);
    await bar(web, "open", "after drawing");
    const file = join(out, "drawing-capture.png");
    const { width } = await settled("capture", label, "--out", file, "--include-drawings");
    const picture = pixelEvidence.decodePng(await readFile(file));
    const [x, y] = [web.underLabel.x, web.underLabel.y].map((value) => Math.round(value * width / web.width));
    assert(!plain(picture, spread({ x, y }, 6).map((point) => [point.x, point.y])), "the stroke under the label is missing");
    console.log("ok web: drew under the label");
  });

  await check("capture", async () => {
    const file = join(out, "capture.png");
    const { width } = await settled("capture", label, "--out", file);
    const picture = pixelEvidence.decodePng(await readFile(file));
    const [x, y] = [web.underLabel.x, web.underLabel.y].map((value) => Math.round(value * width / web.width));
    const clean = plain(picture, spread({ x, y }, Math.round(web.digit * 0.2)).map((point) => [point.x, point.y]));
    // The compositor's capture is the composed screen.
    if (!compositor) assert(clean, "the label is in the page's capture");
    console.log(`ok web: captured ${clean ? "without" : "with"} the label`);
  });

  await check("split", async () => {
    await call("split", label, "--direction", "horizontal");
    const panes = await until("two panes", async () => {
      const found = (await call("list")).windows.find((item) => item.windowId === window.windowId).panes;
      return found.length === 2 && found;
    });
    const sibling = `${window.windowLabel}${panes.find((pane) => pane.paneId !== window.panes[0].paneId).paneLabel}`;
    titles.set("sibling", sibling);
    await settled("show", sibling, page("sibling", "7a4a20"));
    const narrow = await until("the split page", () => sizes.get("web").width < web.width && sizes.get("web"));
    const left = paneAt("web", web.origin, narrow);
    const right = paneAt("sibling", { x: web.origin.x + narrow.width + 4, y: web.origin.y }, await until("the sibling", () => sizes.get("sibling")));
    await check("label in a split", async () => {
      await underLabel(left);
      await underLabel(right);
      await labelShown(left, "split-left");
      await labelShown(right, "split-right");
    });
    await check("controls in a split", async () => {
      await restore(left);
      await restore(right);
      await mouse.press(left.free.screen);
      await bar(left, "minimized", "after a press in this pane");
      await bar(right, "open", "after a press in the other pane");
    });
    await check("pop-out", async () => {
      await restore(left);
      await mouse.press((await controlAt(left, "Expand pane")).screen);
      await until("the pane popped out", () => sizes.get("web").width === web.width);
      const expand = await controlAt(web, "Restore pane layout");
      await mouse.press(web.free.screen);
      await mouse.wheel(web.free.screen);
      await until("the wheel in the expanded pane", () => events.at(-1)?.type === "scroll", 5);
      await pause(500);
      const kept = !await pageHas(web, expand);
      await check("label when popped out", () => underLabel(web));
      await mouse.press(expand.screen);
      await until("the pane returned", () => sizes.get("web").width === left.width);
      assert(kept, "the expanded pane's controls minimized");
      console.log("ok web: popped out and returned, with its controls in reach");
    });
    // In a narrow pane the open controls cover part of the label.
    await mouse.press(right.free.screen);

    // Other content: what its own reader sees.
    const scrolled = async (what, pane, point) => {
      const offset = async () => (await call("read", sibling)).viewport.scrollOffset.y;
      const before = await offset();
      await mouse.move(point.screen);
      await mouse.wheel(point.screen);
      await until(`${what}: a scroll under the ${point === pane.underLabel ? "label" : "minimized controls"}`, async () => await offset() > before, 5);
      console.log(`ok ${what}: scrolled under the ${point === pane.underLabel ? "label" : "minimized controls"}`);
    };
    await writeFile(join(out, "long.pdf"), pdf());
    await writeFile(join(out, "long.md"), Array.from({ length: 200 }, (_, index) => `Paragraph ${index}\n`).join("\n"));
    await writeFile(join(out, "long.html"), "<!doctype html><body style='height:6000px'>A long page");
    for (const kind of ["pdf", "markdown", "html"]) {
      await check(kind, async () => {
        // The HTML is pushed with a provider and chat name, which its pane names (DESIGN.md 15.8).
        const names = kind === "html" ? ["--provider", "Research Desk"] : [];
        await settled(...names, "show", sibling, "--" + kind, join(out, "long." + { pdf: "pdf", markdown: "md", html: "html" }[kind]),
          ...(kind === "html" ? ["--chat", "Quarterly numbers"] : []));
        if (kind === "html") {
          if (await shown(right, ".dock")) await mouse.press(right.dock.screen);
          await until("html: the controls open", () => shown(right, ".provenance"), 5);
          const seen = await controls(right, `(() => { const label = document.querySelector(".provenance");
            return { text: label.textContent, visible: !!label.offsetParent && label.getBoundingClientRect().width > 20 }; })()`);
          assert.deepEqual(seen, { text: "Quarterly numbers — Research Desk", visible: true });
          await controlAt(right, "Font Size");
          await screen("provenance names");
          console.log(`ok html: the navigation pill shows "${seen.text}"`);
        }
        await scrolled(kind, right, right.underLabel);
        await pause(300);
        await scrolled(kind, right, right.bar);
        // Each pane has its own scale: the shortcut scales this one and leaves the other.
        const [match, measure] = {
          pdf: [(item) => item.url.includes("/pdf.html"), "document.querySelector('.page').getBoundingClientRect().width"],
          markdown: [(item) => item.url.includes("kind=markdown"), "parseFloat(getComputedStyle(document.querySelector('article')).fontSize)"],
          html: [(item) => item.url.startsWith("surf-view://document/"), "document.body.getBoundingClientRect().height"],
        }[kind];
        const size = () => inspect(match, measure);
        const normal = await until(`${kind} measured`, size, 10);
        await mouse.press(right.free.screen);
        await key("equal");
        await until(`${kind}: ${mac ? "Cmd" : "Ctrl"} + scales it`, async () => Math.abs(await size() / normal - 1.1) < 0.02, 10);
        assert.equal(await webScale(), 1, "the other pane's scale changed");
        await key("0");
        await until(`${kind}: back to its normal size`, async () => await size() === normal, 10);
        console.log(`ok ${kind}: scaled by the shortcut, alone`);
        // Leave the mouse elsewhere: the next check moves to where it pressed.
        await mouse.move(left.free.screen);
      });
    }
    // DESIGN.md 15.3, 15.8: with real names, the pill's accessible name is "Pushed by {chat}, using {provider}", a long
    // name is truncated rather than wrapped, and Back and Forward show each entry's own names.
    await check("provenance names", async () => {
      const long = "A very long chat name that goes on about the quarterly numbers for every region and every product line";
      await settled("--provider", "Research Desk", "show", sibling, "--html", join(out, "long.html"), "--chat", long);
      const open = async () => {
        if (await shown(right, ".dock")) await mouse.press(right.dock.screen);
        return shown(right, ".provenance");
      };
      const label = () => controls(right, `(() => { const label = document.querySelector(".provenance"), chat = label.querySelector("bdi");
        return { text: label.textContent, name: label.getAttribute("aria-label"), visible: !!label.offsetParent,
          truncated: label.classList.contains("collapsed") || chat.scrollWidth > chat.clientWidth }; })()`);
      const shows = (text) => until(`the pill shows "${text}"`, async () => (await label()).text === text, 10);
      await until("the controls open", open, 10);
      await shows(`${long} — Research Desk`);
      const seen = await label();
      assert(seen.visible, "the provenance is not shown");
      assert.equal(seen.name, `Pushed by \u2068${long}\u2069, using \u2068Research Desk\u2069`);
      assert(seen.truncated, "the long chat name is not truncated");
      for (const [button, text] of [["Back", "Quarterly numbers — Research Desk"], ["Back", "Unknown chat — Unknown provider"],
        ["Forward", "Quarterly numbers — Research Desk"]]) {
        await until("the controls open", open, 10);
        await mouse.press((await controlAt(right, button)).screen);
        await shows(text);
        assert.equal((await label()).name, text.startsWith("Unknown") ? "Pushed by \u2068Unknown chat\u2069, using \u2068Unknown provider\u2069"
          : "Pushed by \u2068Quarterly numbers\u2069, using \u2068Research Desk\u2069");
      }
      await mouse.move(left.free.screen);
      console.log("ok sibling: real names in the pill, named for assistive technology, truncated when long, and following Back and Forward");
    });

    // DESIGN.md 15.4, 15.6: while a pane is drawn on, Back, Forward, Cmd-[ and the browser controls leave its content
    // and drawing in place and say "Finish annotation (Done) to navigate". DESIGN.md 15.2: A enters annotation and D
    // finishes it. DESIGN.md 15.3, 15.8: Back to another entry with the same names is announced too.
    await check("navigation while drawing", async () => {
      const blocked = "Finish annotation (Done) to navigate";
      const noticeOf = async (pane) => {
        const notices = await inspect((item) => item.url.includes("/chrome.html"), `[...document.querySelectorAll("#labels .label")]
          .filter((node) => !node.hidden).sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x)
          .map((node) => node.querySelector(".notice").textContent)`);
        return titles.get(pane.name) === titles.get("sibling") ? notices.at(-1) : notices[0];
      };
      const drawing = (pane) => controls(pane, `[...document.querySelectorAll("button")].some((item) => item.textContent === "Done" && !!item.offsetParent)`);
      const open = async (pane) => {
        if (await shown(pane, ".dock")) await mouse.press(pane.dock.screen);
        return shown(pane, ".provenance");
      };
      const entryName = () => controls(right, `document.querySelector(".provenance").getAttribute("aria-label")`);
      // A new last entry with the same names as the last one, the long-named HTML.
      const long = "A very long chat name that goes on about the quarterly numbers for every region and every product line";
      const same = `Pushed by \u2068${long}\u2069, using \u2068Research Desk\u2069`;
      await settled("--provider", "Research Desk", "show", sibling, "--markdown", join(out, "long.md"), "--chat", long);
      const isMarkdown = async () => !!(await inspect((item) => item.url.includes("kind=markdown"), "1"));
      await until("the markdown entry", isMarkdown, 10);
      await controls(right, `window.surfAceSpoken = []; new MutationObserver(() => { const text = document.querySelector(".announcer").textContent;
        if (text) surfAceSpoken.push(text); }).observe(document.querySelector(".announcer"), { childList: true, characterData: true, subtree: true }); 1`);

      // Draw, with a stroke, then try every way back.
      const start = right.at(right.free.x, right.free.y + 40), end = right.at(right.free.x + 60, right.free.y + 70);
      // Stroke-coloured pixels on the open drawing.
      const ink = () => inspect((item) => item.url.includes("/chrome.html"), `(() => {
        const canvas = document.querySelector("canvas.drawing");
        if (!canvas) return 0;
        const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
        let count = 0;
        for (let index = 0; index < data.length; index += 4) {
          if (Math.abs(data[index] - 242) < 24 && Math.abs(data[index + 1] - 101) < 24 && Math.abs(data[index + 2] - 76) < 24) count++;
        }
        return count;
      })()`);
      await until("the controls open", () => open(right), 10);
      await mouse.press((await controlAt(right, "Draw on pane")).screen);
      await until("drawing", () => drawing(right), 10);
      await mouse.move(start.screen);
      await mouse.down(start.screen);
      await mouse.move(right.at(right.free.x + 30, right.free.y + 55).screen);
      await mouse.move(end.screen);
      await mouse.up(end.screen);
      const inked = await until("the stroke on the drawing", async () => { const count = await ink(); return count > 20 && count; }, 5);
      // The drawing has the keyboard after the stroke.
      await altBack();
      await until(`the pane says "${blocked}" after Alt+Left`, async () => await noticeOf(right) === blocked, 5);
      await meta("bracketleft");
      await mouse.press((await controlAt(right, "Back")).screen);
      await meta("bracketleft");
      await pause(1000);
      assert(await drawing(right), "the drawing ended");
      assert(await isMarkdown(), "Back replaced the content while drawing");
      assert((await ink()) >= inked, "the stroke was lost");
      console.log("ok sibling: Alt+Left, Cmd-[ and Back while drawing keep the content and the stroke, and say why");

      // D is Done; the stroke is kept. Then Cmd-[ goes Back, and the same names are announced.
      await type("d");
      await until("Done by D", async () => !await drawing(right), 5);
      const file = join(out, "drawn-markdown.png");
      const { width } = await settled("capture", sibling, "--out", file, "--include-drawings");
      const picture = pixelEvidence.decodePng(await readFile(file));
      const [x, y] = [right.free.x + 30, right.free.y + 55].map((value) => Math.round(value * width / right.width));
      assert(!plain(picture, spread({ x, y }, 8).map((point) => [point.x, point.y])), "the saved drawing has no stroke");
      await meta("bracketleft");
      await until("Back after Done", async () => !await isMarkdown(), 10);
      assert.equal(await entryName(), same);
      await until("the same names announced", async () => (await controls(right, "surfAceSpoken")).includes(same), 5);
      console.log("ok sibling: D finished the drawing with its stroke; Cmd-[ then went Back, announced with the same names");

      // A enters annotation from the controls, and D leaves it.
      await until("the controls open", () => open(right), 10);
      await controlAt(right, "Font Size");
      await mouse.press((await controlAt(right, "Font Size")).screen);
      await mouse.press((await controlAt(right, "Font Size")).screen);
      await type("a");
      await until("drawing by A", () => drawing(right), 5);
      await type("d");
      await until("Done by D", async () => !await drawing(right), 5);
      console.log("ok sibling: A entered annotation and D finished it");

      // The web page's own Reload waits too.
      await until("the controls open", () => open(left), 10);
      await mouse.press((await controlAt(left, "Draw on pane")).screen);
      await until("drawing", () => drawing(left), 10);
      const loaded = loads.length;
      await mouse.press((await controlAt(left, "Browser Reload")).screen);
      await until(`the web pane says "${blocked}"`, async () => await noticeOf(left) === blocked, 5);
      await pause(1000);
      assert.equal(loads.length, loaded, "Browser Reload reloaded the page while drawing");
      assert(await drawing(left), "the drawing ended");
      await mouse.press((await controlAt(left, "Done")).screen);
      await until("Done", async () => !await drawing(left), 5);
      await mouse.move(left.free.screen);
      console.log("ok web: Browser Reload while drawing keeps the page and says why");
    });

    if (process.env.SURF_ACE_TEST_TTYD) {
      await check("terminal", async () => {
        start(process.env.SURF_ACE_TEST_TTYD, ["-p", "7682", "-i", "127.0.0.1", "-W", "sh"], process.env, "ttyd.log");
        await settled("show", sibling, "--terminal", "http://127.0.0.1:7682/");
        const terminal = (item) => item.url.startsWith("http://127.0.0.1:7682");
        const size = () => inspect(terminal, "window.term?.options.fontSize");
        const normal = await until("the terminal", size, 20);
        await mouse.press(right.free.screen);
        await key("equal");
        await until(`terminal: ${mac ? "Cmd" : "Ctrl"} + scales its font`, async () => await size() > normal, 10);
        await key("0");
        await until("terminal: back to its normal font", async () => await size() === normal, 10);
        console.log("ok terminal: scaled by the shortcut");
      });
    }

    // Reload for a file-backed pane (DESIGN.md surf_ace_push sourcePath), pressed with the system
    // mouse: the button takes the press through the overlay's hit region, also under the compositor.
    await check("reload", async () => {
      const file = join(out, "reload.html");
      const version = async (name) => (await (await fetch(page(name, "2f6c4a"))).text())
        .replaceAll("location.href", JSON.stringify(page(name, "2f6c4a")));
      await writeFile(file, await version("reload1"));
      await settled("show", sibling, "--html", file);
      const pane = paneAt("reload1", right.origin, await until("the file's page", () => sizes.get("reload1")));
      titles.set("reload1", sibling);
      await until("the controls open", async () => {
        if (await shown(pane, ".dock")) await mouse.press(pane.dock.screen);
        return shown(pane, ".nav");
      }, 10);
      const point = await controlAt(pane, "Reload");
      await writeFile(file, await version("reload2"));
      await mouse.press(point.screen);
      await until("the edited file after Reload", () => sizes.get("reload2"), 10);
      console.log("ok reload: the system mouse pressed Reload and the pane shows the edited file");
      // A press in the page minimizes the controls again, as the next check expects.
      const edited = paneAt("reload2", right.origin, sizes.get("reload2"));
      await mouse.press(edited.free.screen);
      await mouse.move(left.free.screen);
    });

    if (compositor && nativeProgram) {
      await check("native program", async () => {
        const record = join(out, "native.events");
        const lines = async () => (await readFile(record, "utf8").catch(() => "")).split("\n");
        await call("native", "launch", sibling, "--app", nativeProgram, "--confirm",
          "--env", `SURF_ACE_PROOF_EVENTS=${record}`, "--env", "SURF_ACE_PROOF_MOTION=1", "--", "proof-native");
        await until("the native program", async () => (await call("native", "status", sibling)).overlayRegions === "applied");
        await labelShown(right, "native");
        await mouse.move(right.free.screen);
        await until("the native program under the mouse", async () => (await lines()).some((line) => line.startsWith("primary motion")), 10);
        const from = (await lines()).length;
        await mouse.press(right.underLabel.screen);
        await mouse.wheel(right.underLabel.screen);
        const { x, y } = right.underLabel;
        for (const event of [`primary motion ${x} ${y}`, "primary pressed 272", "primary released 272", "primary axis"]) {
          await until(`${event} under the label`, async () => (await lines()).slice(from - 1).some((line) => line.startsWith(event)), 5);
        }
        const before = (await lines()).filter((line) => line.startsWith("primary pressed")).length;
        await mouse.press(right.dock.screen);
        await pause(500);
        await screen("native-open");
        const after = (await lines()).filter((line) => line.startsWith("primary pressed")).length;
        console.log(`ok native program: the mouse under the label; a press on Restore toolbar reached ${after === before ? "the pane" : "the program"}`);
        assert.equal(after, before, "Restore toolbar over a native program");
        await mouse.press((await controlAt(right, "Font Size")).screen);
        await until("the Font Size popover over the native program", () => shown(right, ".popover"), 5);
        await mouse.press((await controlAt(right, "Font Size")).screen);
        await until("the popover closed", async () => !await shown(right, ".popover"), 5);
        const later = (await lines()).filter((line) => line.startsWith("primary pressed")).length;
        assert.equal(later, before, "Font Size over a native program");
        console.log("ok native program: Font Size works over it");
      });
    }
  });

  await check("notice", async () => {
    await stop(service);
    const left = paneAt("web", web.origin, sizes.get("web"));
    await noticeShown(left, "notice");
    await underLabel(left, "notice", await noticeAt(left));
  });
  // The notice can quote any text, such as a file that does not parse.
  for (const [what, text] of [["a control character", '{"color":\u0001 "red"}'], ["half an emoji", `{"a":${"\u{1f600}".repeat(12)}`]]) {
    await check(`a notice with ${what}`, async () => {
      const restart = () => start(process.execPath, [serviceEntry], { ...process.env, HOST: "127.0.0.1", PORT: String(port) }, "service.log");
      const online = async () => (await call("list").catch(() => ({}))).windows?.some((item) => item.online);
      let running = restart();
      await until("the display online", online);
      await writeFile(join(out, "bad.json"), text);
      await call("show", label, "--canvas", join(out, "bad.json"));
      const left = paneAt("web", web.origin, sizes.get("web"));
      await noticeShown(left, "notice with " + what);
      await stop(running);
      running = restart();
      await until("the display online again", online);
      await settled("show", label, page("web", "206c9e"));
      console.log(`ok web: a notice with ${what} and a new connection`);
      await stop(running);
    });
  }
  assert.deepEqual(failures, []);
  console.log("All pointer checks passed");
} finally {
  await Promise.all([...children].map(stop));
  site.close();
  site.closeAllConnections();
}
