// A pane's open controls stay at its bottom however narrow or short the pane is (DESIGN.md 15.3), beside
// its always-shown label (DESIGN.md 15.1), and the page above them keeps the mouse. Drives the real app,
// on the desktop or under the appliance compositor at any scale, with the system's own mouse.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import electron from "electron";

const exec = promisify(execFile);
const { SURF_ACE_TEST_SERVICE: serviceEntry, SURF_ACE_TEST_CLI: cli, SURF_ACE_TEST_MOUSE: mouseTool,
  SURF_ACE_TEST_COMPOSITOR: compositor } = process.env;
assert(serviceEntry && cli && mouseTool && process.env.DATABASE_URL && process.env.WITNESS_DATABASE_URL,
  "Set the real service and CLI paths, the mouse tool and the isolated store and witness URLs.");
assert(process.platform === "linux", "The mouse tool here is xdotool on an isolated X11 display.");
const out = resolve(process.argv[2] ?? "narrow-output");
await mkdir(out);
const runtime = join(out, "run");
await mkdir(runtime, { mode: 0o700 });
const control = join(runtime, "compositor");
const scale = Number(process.env.SURF_ACE_TEST_SCALE ?? 1);
const inset = 8;
const debugPort = 9341;
const children = new Set();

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

// Each page reports its size and where the mouse is in it.
const events = [];
const sizes = new Map();
const site = createServer((request, response) => {
  const name = new URL(request.url, "http://127.0.0.1").searchParams.get("name");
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
  response.writeHead(200, { "content-type": "text/html" });
  response.end(`<!doctype html><title>${name}</title><body style="margin:0;height:3000px;background:#206c9e"><script>
    let last = Promise.resolve();
    const send = (body) => last = last.then(() => fetch(location.href, { method: "POST", body: JSON.stringify(body) }));
    const size = () => send({ type: "size", width: innerWidth, height: innerHeight });
    addEventListener("resize", size); size();
    addEventListener("pointermove", (event) => send({ type: event.type, x: event.clientX, y: event.clientY,
      left: event.screenX - event.clientX, top: event.screenY - event.clientY }));
  </script>`);
});
site.listen(0, "127.0.0.1");
await once(site, "listening");

const failures = [];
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
    const { requestId } = await call(...args);
    assert(requestId, args.join(" "));
    return until(args.join(" "), async () => {
      const receipt = await call("status", requestId);
      assert.notEqual(receipt.state, "failed", JSON.stringify(receipt));
      return receipt.state === "displayed" && receipt;
    });
  };

  const app = process.env.SURF_ACE_TEST_ELECTRON_A ?? electron;
  const appArgs = [...(process.env.SURF_ACE_TEST_UNSANDBOXED === "1" ? ["--no-sandbox"] : []),
    "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(out, "display")}`,
    ...(app === electron ? [resolve(import.meta.dirname, "..")] : [])];
  const env = { ...process.env, SURF_ACE_URL: address };
  if (compositor) {
    env.XDG_RUNTIME_DIR = runtime;
    const config = join(runtime, "compositor.json");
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
    start(app, [...appArgs, "--disable-gpu"], env, "display.log");
  }
  const window = await until("the display joined", async () => (await call("list")).windows?.find((item) => item.online), 60);
  const label = `${window.windowLabel}${window.panes[0].paneLabel}`;

  // A compositor's output is an X window. On the screen, a point is scaled by the display scale.
  let output;
  if (compositor) {
    const id = (await exec(mouseTool, ["search", "--onlyvisible", "--class", ""])).stdout.trim().split("\n").at(-1);
    const { stdout } = await exec(mouseTool, ["getwindowgeometry", "--shell", id]);
    const [x, y] = ["X", "Y"].map((key) => Number(stdout.match(new RegExp(`^${key}=(.*)$`, "m"))[1]));
    output = { x, y };
  }
  const move = ({ x, y }) => exec(mouseTool, ["mousemove", ...(output
    ? [output.x + x * scale, output.y + y * scale] : [x * scale, y * scale]).map((value) => String(Math.round(value)))]);

  // The screen as shown, for the record.
  async function screen(name) {
    const file = join(out, `${name}.png`);
    if (!compositor) return exec("import", ["-window", "root", "-depth", "8", `png24:${file}`]);
    const request = JSON.stringify({ type: "capture_screen", output_path: file });
    await exec(process.execPath, ["-e", `const s = require("net").connect(process.argv[1], () => s.write(process.argv[2] + "\\n"));
      s.on("data", (d) => { if (d.includes(10)) s.destroy(); });`, control, request]);
  }
  async function inspect(match, expression) {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const target = list.find((item) => item.type === "page" && match(item));
    if (!target) return undefined;
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
    const reply = new Promise((done) => { socket.onmessage = ({ data }) => done(JSON.parse(data)); });
    socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    const { result } = await reply;
    socket.close();
    return result?.result?.value;
  }
  const controls = (expression) => inspect((item) => item.url.includes("/overlay.html") && item.title === label, expression);

  await settled("show", label, `http://127.0.0.1:${site.address().port}/?name=web`);
  // Where the page is on the screen, from where the mouse is seen in it.
  await until("the page", () => sizes.get("web"));
  const seen = events.length;
  const probe = { x: 40, y: 40 };
  const first = await until("the mouse over the page", async () => {
    probe.x += 1;
    await move(probe);
    await pause(40);
    return events.slice(seen).find((event) => event.type === "pointermove");
  });
  const origin = compositor ? { x: 0, y: 0 } : { x: first.left, y: first.top };

  /** Whether the page has this point of itself: the mouse there is seen by the page. */
  async function pageHas(point) {
    const since = events.length;
    await move({ x: origin.x + point.x, y: origin.y + point.y });
    await pause(250);
    return events.slice(since).some((event) => Math.abs(event.x - point.x) <= 1.5 && Math.abs(event.y - point.y) <= 1.5);
  }

  async function bottom(what, screenshot) {
    try {
      // The pane's size, once the page reports a new one and it holds still.
      let pane;
      await until(`${what}: the pane's size`, async () => {
        const now = JSON.stringify(sizes.get("web"));
        const same = now === pane;
        pane = now;
        if (!same) await pause(300);
        return same;
      });
      pane = JSON.parse(pane);
      const [labelBox, box] = await until(`${what}: the open controls`, async () => {
        const read = () => Promise.all([
          inspect((item) => item.url.includes("/chrome.html"), `(() => {
            const node = [...document.querySelectorAll("#labels .label")].find((item) => !item.hidden &&
              item.querySelector(".pane-number").textContent === ${JSON.stringify(String(window.panes[0].paneLabel))});
            const box = node?.getBoundingClientRect();
            return box && { width: Math.ceil(box.width), height: Math.ceil(box.height) };
          })()`),
          controls(`(() => {
            const button = [...document.querySelectorAll("button")].find((item) => item.offsetParent && item.getAttribute("aria-label") === "Draw on pane");
            const box = button?.getBoundingClientRect();
            return box && innerWidth > 0 && { width: innerWidth, height: innerHeight, x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
          })()`),
        ]);
        const one = JSON.stringify(await read());
        await pause(300);
        const two = JSON.stringify(await read());
        return one === two && JSON.parse(two).every(Boolean) && JSON.parse(two);
      });
      await move({ x: origin.x + pane.width * 0.3, y: origin.y + pane.height * 0.2 });
      await screen(screenshot);
      // DESIGN.md 15.3: the controls' bottom edge is the pane's, less the inset. They are centered, or left of
      // the label (DESIGN.md 15.1) when centered they would reach it.
      const labelLeft = pane.width - inset - labelBox.width;
      const center = Math.round((pane.width - box.width) / 2);
      const place = { x: center + box.width > labelLeft - inset ? Math.max(inset, labelLeft - inset - box.width) : center,
        y: pane.height - inset - box.height };
      await controls(`addEventListener("pointermove", (event) => { window.surfAceSeen = [event.clientX, event.clientY]; }, true);
        window.surfAceSeen = null; 1`);
      const button = { x: place.x + box.x, y: place.y + box.y };
      await move({ x: origin.x + pane.width * 0.3, y: origin.y + pane.height * 0.2 });
      await move({ x: origin.x + button.x, y: origin.y + button.y });
      await pause(250);
      const where = await controls("window.surfAceSeen");
      assert(where && Math.abs(where[0] - box.x) <= 2 && Math.abs(where[1] - box.y) <= 2,
        `Draw on pane is not at the bottom of the ${pane.width}x${pane.height} pane: at ${button.x},${button.y} the controls saw ${JSON.stringify(where)}`);
      // Everything above the controls is the page's: just above them, and halfway up the pane. A pane shorter
      // than the wrapped controls has none of that: they fill it from its bottom.
      const full = place.y <= inset;
      if (!full) {
        const above = { x: Math.round(place.x + box.width / 2), y: place.y - 12 };
        assert(await pageHas(above), `the page does not have ${above.x},${above.y}, just above the controls`);
        const middle = { x: Math.round(pane.width / 2), y: Math.round(pane.height / 2) };
        if (middle.y < place.y) assert(await pageHas(middle), `the page does not have the middle of the pane`);
      }
      // The label stays clear whenever the pane has room for the controls beside it.
      if (box.width <= labelLeft - 2 * inset) assert(place.x + box.width <= labelLeft - inset, "the controls reach the label");
      console.log(`ok ${what}: ${pane.width}x${pane.height} pane, controls ${box.width}x${box.height} at its bottom, ${place.x},${place.y}${full ? ", filling it" : ""}`);
    } catch (error) {
      failures.push(`${what}: ${error.message}`);
      console.log(`FAILED ${what}: ${error.message}`);
    }
  }

  await bottom("a whole window", "whole");
  const panes = (count) => until(`${count} panes`, async () =>
    (await call("list")).windows.find((item) => item.windowId === window.windowId).panes.length === count);
  await call("split", label, "--direction", "horizontal");
  await panes(2);
  await bottom("a half-width pane", "half");
  // A quarter-width pane: the controls wrap and stay at its bottom.
  await call("split", label, "--direction", "horizontal");
  await panes(3);
  await bottom("a quarter-width pane", "quarter");
  // Narrow and short.
  await call("split", label, "--direction", "vertical");
  await panes(4);
  await bottom("a quarter-width, half-height pane", "short");
  assert.deepEqual(failures, []);
  console.log("All narrow pane checks passed");
} finally {
  await Promise.all([...children].map(async (child) => {
    const done = once(child, "exit");
    process.kill(-child.pid, "SIGTERM");
    const timer = setTimeout(() => process.kill(-child.pid, "SIGKILL"), 10_000);
    await done;
    clearTimeout(timer);
  }));
  site.close();
  site.closeAllConnections();
}
