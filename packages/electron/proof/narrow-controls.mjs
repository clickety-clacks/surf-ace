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
await mkdir(out, { recursive: true });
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

async function stop(child) {
  if (!children.has(child)) return;
  const done = once(child, "exit");
  process.kill(-child.pid, "SIGTERM");
  const timer = setTimeout(() => process.kill(-child.pid, "SIGKILL"), 10_000);
  await done;
  clearTimeout(timer);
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
  // The service, on a fixed port once known, so the display reconnects to it after a restart.
  const launch = async (portSetting) => {
    const child = start(process.execPath, [serviceEntry], { ...process.env, HOST: "127.0.0.1", PORT: portSetting }, "service.log");
    let listening;
    for await (const line of createInterface({ input: child.stderr })) {
      if (line.startsWith("{") && JSON.parse(line).type === "listening") {
        listening = JSON.parse(line).port;
        break;
      }
    }
    assert(listening, "Service did not reach its listening state");
    child.stderr.resume();
    return [child, listening];
  };
  let [service, port] = await launch("0");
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

  if (!compositor) {
    const id = await until("the desktop window", async () =>
      (await exec(mouseTool, ["search", "--onlyvisible", "--name", "^Surf Ace"]).catch(() => ({ stdout: "" }))).stdout.trim().split("\n").filter(Boolean).at(-1));
    await exec(mouseTool, ["windowmove", id, "0", "0"]);
  }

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

  async function fontPopover(what, pane) {
    // Also exercise compact controls without provenance and wrapped controls: the popover must fit the
    // measured view and stay above every button, even when Font Size is on a later row.
    async function toggle() {
      const font = await controls(`(() => { const b = document.querySelector(".font > .pill:not(.popover) button").getBoundingClientRect();
        return { x:b.x+b.width/2, y:b.y+b.height/2, width:innerWidth, height:innerHeight }; })()`);
      const mark = await inspect((item) => item.url.includes("/chrome.html"), `document.querySelector("#labels .label:not([hidden]) .mark").getBoundingClientRect().width`);
      const x = Math.max(inset, Math.min(Math.round((pane.width-font.width)/2), pane.width-inset-Math.ceil(mark)-inset-font.width));
      await move({ x:x+font.x, y:pane.height-inset-font.height+font.y });
      await exec(mouseTool, ["click", "1"]);
    }
    await toggle();
    await until(`${what}: font open`, () => controls(`!document.querySelector(".popover").hidden`));
    await pause(300);
    try {
      const result = await controls(`(() => {
        const root = document.querySelector("#root").getBoundingClientRect();
        const pop = document.querySelector(".popover").getBoundingClientRect();
        const buttons = [...document.querySelectorAll("button")].filter((b) => b.offsetParent && !b.closest(".popover")).map((b) => b.getBoundingClientRect());
        return { inside:pop.left >= root.left && pop.right <= root.right && pop.top >= root.top && pop.bottom <= root.bottom,
          above:buttons.every((b) => pop.bottom < b.top) };
      })()`);
      await screen(what);
      assert(result.inside, `${what}: font popover is clipped`);
      assert(result.above, `${what}: font popover covers controls`);
      console.log(`ok ${what}: whole font popover above controls`);
    } catch (error) { failures.push(error.message); console.log(`FAILED ${error.message}`); }
    await toggle();
    await until(`${what}: font closed`, () => controls(`document.querySelector(".popover").hidden`));
  }
  if (!compositor) {
    const pane = await inspect((item) => item.url.includes("/chrome.html"), `({ width:innerWidth, height:innerHeight })`);
    await fontPopover("blank-font", pane);
  }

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
            const box = node?.querySelector(".mark").getBoundingClientRect();
            return box && { width: Math.ceil(box.width), height: Math.ceil(box.height) };
          })()`),
          controls(`(() => {
            // The pane's note entry control (overlay.js parts.draw), labelled for the Notes composer.
            const button = [...document.querySelectorAll("button")].find((item) => item.offsetParent && item.getAttribute("aria-label") === "New note on this view");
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
      // the window letter and pane number (DESIGN.md 15.1) when centered they would reach them.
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
        `New note on this view is not at the bottom of the ${pane.width}x${pane.height} pane: at ${button.x},${button.y} the controls saw ${JSON.stringify(where)}`);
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
      return { pane, place, box, full };
    } catch (error) {
      failures.push(`${what}: ${error.message}`);
      console.log(`FAILED ${what}: ${error.message}`);
    }
  }

  // Every button of every pill is whole: inside its pill and inside the controls.
  async function wholeButtons(what, screenshot, expected) {
    try {
      const shown = await until(`${what}: ${expected.join(", ")} shown`, async () => {
        const read = () => controls(`[...document.querySelectorAll(".pill")].filter((pill) => pill.offsetParent).flatMap((pill) => {
          const outer = pill.getBoundingClientRect();
          return [...pill.querySelectorAll("button")].filter((button) => button.offsetParent).map((button) => {
            const box = button.getBoundingClientRect();
            return { name: button.getAttribute("aria-label") ?? button.textContent,
              whole: box.left >= outer.left - 0.5 && box.right <= outer.right + 0.5 && box.left >= -0.5 && box.right <= innerWidth + 0.5 };
          });
        })`);
        const one = JSON.stringify(await read());
        await pause(300);
        const two = await read();
        return one === JSON.stringify(two) && expected.every((name) => two.some((item) => item.name === name)) && two;
      });
      await screen(screenshot);
      const cut = shown.filter((item) => !item.whole).map((item) => item.name);
      assert.deepEqual(cut, [], `cut off: ${cut.join(", ")}`);
      console.log(`ok ${what}: ${shown.map((item) => item.name).join(", ")} whole`);
    } catch (error) {
      failures.push(`${what}: ${error.message}`);
      console.log(`FAILED ${what}: ${error.message}`);
    }
  }

  // Blank sheet and Recent notes as the user meets them (DESIGN.md 15.2, 15.3; specs/notes.md): the same
  // named, titled targets of at least 44x44 whether they show their words or, when a row needs the room,
  // only their icons. Every other visible control keeps its 44x44 target too.
  const notesNames = ["Blank sheet", "Recent notes"];
  const notesActions = () => controls(`(() => {
    const box = (node) => { const b = node.getBoundingClientRect(); return { x:b.x, y:b.y, width:b.width, height:b.height }; };
    const visible = [...document.querySelectorAll("button")].filter((b) => b.offsetParent && !b.closest(".popover"));
    return { width: innerWidth, height: innerHeight,
      small: visible.filter((b) => b.getBoundingClientRect().width < 44 || b.getBoundingClientRect().height < 44).map((b) => b.getAttribute("aria-label") ?? b.textContent),
      actions: ${JSON.stringify(notesNames)}.map((name) => {
        const b = visible.find((item) => item.getAttribute("aria-label") === name);
        const icon = b?.querySelector("svg")?.getBoundingClientRect();
        return b && { name, title: b.title, words: b.innerText.trim(), icon: !!icon && icon.width > 0 && icon.height > 0, ...box(b) };
      }) };
  })()`);
  async function notesLabels(what, compact) {
    try {
      const seen = await until(`${what}: Blank sheet and Recent notes`, async () => {
        const one = JSON.stringify(await notesActions());
        await pause(300);
        const two = await notesActions();
        return two?.actions.every(Boolean) && one === JSON.stringify(two) && two;
      });
      for (const action of seen.actions) {
        assert.equal(action.title, action.name, `${what}: ${action.name} lost its tooltip`);
        assert(action.width >= 44 && action.height >= 44, `${what}: ${action.name} target is ${action.width}x${action.height}`);
        if (compact) assert(action.icon && action.words === "", `${what}: ${action.name} kept its words where the row needs room: ${JSON.stringify(action)}`);
        else assert(!action.icon && action.words === action.name, `${what}: ${action.name} did not show its words with room for them: ${JSON.stringify(action)}`);
      }
      assert.deepEqual(seen.small, [], `${what}: targets under 44x44`);
      console.log(`ok ${what}: Blank sheet and Recent notes ${compact ? "as named icons" : "with their words"}, 44x44 or larger`);
      return seen;
    } catch (error) {
      failures.push(`${what}: ${error.message}`);
      console.log(`FAILED ${failures.at(-1)}`);
    }
  }
  const notesPage = (expression) => inspect((item) => item.url.endsWith("/notes.html"), expression);
  // The real mouse on a Notes action where it is drawn, then what the Notes window opened with. Blank sheet
  // opens a new empty draft to write in; Recent notes opens the lists with no draft. Either is then left as found.
  async function pressNotes(what, name, pane) {
    try {
      const { width, height, actions } = await notesActions();
      const action = actions.find((item) => item?.name === name);
      assert(action, `${what}: ${name} is not shown`);
      const mark = await inspect((item) => item.url.includes("/chrome.html"), `document.querySelector("#labels .label:not([hidden]) .mark").getBoundingClientRect().width`);
      const left = Math.max(inset, Math.min(Math.round((pane.width - width) / 2), pane.width - inset - Math.ceil(mark) - inset - width));
      await move({ x: origin.x + left + action.x + action.width / 2, y: origin.y + pane.height - inset - height + action.y + action.height / 2 });
      await exec(mouseTool, ["click", "1"]);
      // The action is complete only once Notes shows its result, not on the page's first load: Blank sheet
      // when its draft accepts writing (disabled while the blank image is prepared), Recent notes when the
      // lists are rendered with no draft: the status, empty until the first display, then names that state.
      // A visible error fails either (a failed preparation keeps Cancel enabled).
      const state = `(() => {
        const text = document.getElementById("text"), tools = document.getElementById("tools");
        if (document.readyState !== "complete" || !document.getElementById("drafts")) return null;
        return { error: document.getElementById("error").textContent, status: document.getElementById("status").textContent,
          draft: !tools.hidden, text: text.value,
          writable: !text.hidden && !text.readOnly && !text.disabled && !document.getElementById("done").disabled };
      })()`;
      const opened = await until(`${what}: ${name} opened Notes`, async () => {
        const one = await notesPage(state);
        if (one?.error) return one;
        if (name === "Blank sheet") return one?.draft && one.writable && one;
        return one?.status === "Select a saved note or resume a private draft" && one;
      });
      await screen(`${what.replaceAll(/\W+/g, "-")}-${name === "Blank sheet" ? "blank" : "recent"}`);
      assert(!opened.error, `${what}: ${name} reported an error: ${opened.error}`);
      if (name === "Blank sheet") {
        assert.equal(opened.text, "", `${what}: the blank draft is not empty`);
        assert(await notesPage(`!document.getElementById("cancel").disabled`), `${what}: the blank draft cannot be cancelled`);
        await notesPage(`document.getElementById("cancel").click(), 1`);
        await until(`${what}: the blank draft cancelled`, () => notesPage(`document.getElementById("tools").hidden`));
      } else assert(!opened.draft && !opened.writable, `${what}: Recent notes opened a draft: ${JSON.stringify(opened)}`);
      console.log(`ok ${what}: the mouse on ${name} opened ${name === "Blank sheet" ? "an empty draft" : "the Notes lists"}`);
    } catch (error) {
      failures.push(`${what}: ${error.message}`);
      console.log(`FAILED ${failures.at(-1)}`);
    }
    await notesPage(`void window.close(), 1`).catch(() => {});
    await until(`${what}: Notes closed`, async () =>
      !(await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).some((item) => item.url.endsWith("/notes.html")));
  }

  const whole = await bottom("a whole window", "whole");
  if (!compositor && whole) await notesLabels("a whole window", false);
  // Content controls share the bottom line with the identity mark at the narrow size, even while
  // the Font Size popover is open. Long provenance yields room to the buttons (DESIGN.md 15.3).
  if (!compositor && whole) {
    const id = (await exec(mouseTool, ["search", "--onlyvisible", "--name", "^Surf Ace"])).stdout.trim().split("\n").at(-1);
    await exec(mouseTool, ["windowsize", id, String(Math.round(512 * scale)), String(Math.round(384 * scale))]);
    await until("the 512x384 pane", () => sizes.get("web")?.width === 512 && sizes.get("web")?.height === 384);
    for (const kind of ["markdown", "html"]) {
      const file = join(out, `bottom-line.${kind === "markdown" ? "md" : "html"}`);
      await writeFile(file, kind === "markdown" ? "# Narrow content\n\nBottom controls beside the label." :
        "<!doctype html><title>Narrow content</title><h1>Bottom controls beside the label</h1>");
      await settled("--provider", "A long provider name", "show", label, `--${kind}`, file, "--chat", "A long conversation title that must make room for the buttons");
      for (const open of [false, true]) {
        try {
          const geometry = await until(`${kind}: stable controls`, async () => {
            const read = () => controls(`(() => {
              const box = (node) => { const b = node.getBoundingClientRect(); return { x:b.x, y:b.y, width:b.width, height:b.height, right:b.right, bottom:b.bottom }; };
              const buttons = [...document.querySelectorAll("button")].filter((b) => b.offsetParent && !b.closest(".popover"));
              const root = document.querySelector("#root");
              return { width: innerWidth, height: innerHeight, root: box(root), buttons: buttons.map((b) => ({ name:b.getAttribute("aria-label"), ...box(b) })),
                font: box(buttons.find((b) => b.getAttribute("aria-label") === "Font Size")),
                popover: document.querySelector(".popover").hidden ? null : box(document.querySelector(".popover")) };
            })()`);
            const one = JSON.stringify(await read());
            await pause(300);
            const two = await read();
            return two?.buttons.length && one === JSON.stringify(two) && two;
          });
          const mark = await inspect((item) => item.url.includes("/chrome.html"), `(() => {
            const b = document.querySelector("#labels .label:not([hidden]) .mark").getBoundingClientRect();
            return { width:b.width, height:b.height };
          })()`);
          const x = Math.min(Math.round((512 - geometry.width) / 2), 512 - inset - Math.ceil(mark.width) - inset - geometry.width);
          const y = 384 - inset - geometry.height;
          await screen(`${kind}-${open ? "font-open" : "bottom-line"}`);
          const bottoms = geometry.buttons.map((b) => b.bottom);
          assert(Math.max(...bottoms) - Math.min(...bottoms) <= 1, `${kind}: buttons wrapped: ${JSON.stringify(geometry)}`);
          assert(Math.abs(y + bottoms[0] - (384 - inset - 3)) <= 1, `${kind}: buttons left the bottom line`);
          assert(x >= inset && x + geometry.width <= 512 - inset - mark.width - inset, `${kind}: controls cover the label`);
          for (const b of geometry.buttons) assert(b.x >= 0 && b.right <= geometry.width, `${kind}: ${b.name} is clipped`);
          if (open) {
            assert(geometry.popover && geometry.popover.bottom < geometry.font.y, `${kind}: font popover is not above its button`);
            assert(geometry.popover.x >= 0 && geometry.popover.right <= geometry.width && y + geometry.popover.y >= inset, `${kind}: font popover is clipped`);
          }
          console.log(`ok ${kind} 512x384 ${open ? "font open" : "closed"}: bottom line beside label`);
        } catch (error) {
          failures.push(`${kind} ${open ? "font open" : "closed"}: ${error.message}`);
          console.log(`FAILED ${failures.at(-1)}`);
        }
        // Use the real mouse to open/close Font Size at its measured location, even on the regressed layout.
        const font = await controls(`(() => { const b = document.querySelector(".font > .pill:not(.popover) button").getBoundingClientRect();
          return { x:b.x+b.width/2, y:b.y+b.height/2, width:innerWidth, height:innerHeight }; })()`);
        const markWidth = await inspect((item) => item.url.includes("/chrome.html"), `document.querySelector("#labels .label:not([hidden]) .mark").getBoundingClientRect().width`);
        const left = Math.max(inset, Math.min(Math.round((512-font.width)/2), 512-inset-Math.ceil(markWidth)-inset-font.width));
        await move({ x:origin.x+left+font.x, y:origin.y+384-inset-font.height+font.y });
        await exec(mouseTool, ["click", "1"]);
        await until(`${kind}: font popover ${open ? "closed" : "open"}`, () => controls(`document.querySelector(".popover").hidden === ${open}`));
      }
      // On that one line, Blank sheet and Recent notes are named icons, and the real mouse on each does what
      // its name says. Afterwards the controls and the label are where they were.
      const narrow = await notesLabels(`${kind} 512x384`, true);
      if (narrow) {
        const markBefore = await inspect((item) => item.url.includes("/chrome.html"), `document.querySelector("#labels .label:not([hidden]) .mark").getBoundingClientRect().width`);
        for (const name of notesNames) await pressNotes(`${kind} 512x384`, name, { width: 512, height: 384 });
        try {
          const after = await until(`${kind}: controls after Notes`, async () => {
            const one = JSON.stringify(await notesActions());
            await pause(300);
            const two = await notesActions();
            return one === JSON.stringify(two) && two;
          });
          assert.deepEqual(after, narrow, `${kind}: the controls moved after Notes opened and closed`);
          assert.equal(await inspect((item) => item.url.includes("/chrome.html"), `document.querySelector("#labels .label:not([hidden]) .mark").getBoundingClientRect().width`),
            markBefore, `${kind}: the label changed after Notes opened and closed`);
          console.log(`ok ${kind} 512x384: controls and label unchanged after Notes`);
        } catch (error) {
          failures.push(`${kind} after Notes: ${error.message}`);
          console.log(`FAILED ${failures.at(-1)}`);
        }
      }
      // A notice in the markdown pane sits directly above its one-line controls (DESIGN.md 15.7): with the
      // fleet gone, the pane says so. The service then comes back on the same port for the rest of the journey.
      if (kind === "markdown") {
        await stop(service);
        try {
          const [geometry, notice] = await until("markdown: the notice and controls", async () => {
            const read = () => Promise.all([
              controls(`(() => { const b = document.querySelector("#root").getBoundingClientRect();
                const bottoms = [...document.querySelectorAll("button")].filter((n) => n.offsetParent && !n.closest(".popover")).map((n) => n.getBoundingClientRect().bottom);
                return { width: innerWidth, height: innerHeight, rows: new Set(bottoms.map(Math.round)).size }; })()`),
              inspect((item) => item.url.includes("/chrome.html"), `(() => {
                const node = [...document.querySelectorAll("#labels .label")].find((item) => !item.hidden &&
                  item.querySelector(".pane-number").textContent === ${JSON.stringify(String(window.panes[0].paneLabel))});
                const notice = node?.querySelector(".notice");
                if (!notice || notice.hidden || !notice.textContent) return null;
                const [outer, box, mark] = [node.getBoundingClientRect(), notice.getBoundingClientRect(), node.querySelector(".mark").getBoundingClientRect()];
                return { text: notice.textContent, right: outer.right - box.right, bottom: outer.bottom - box.bottom, width: box.width, height: box.height,
                  mark: Math.ceil(mark.width), markHeight: Math.ceil(mark.height) };
              })()`),
            ]);
            const one = JSON.stringify(await read());
            await pause(300);
            const two = await read();
            return two.every(Boolean) && one === JSON.stringify(two) && two;
          });
          await screen("markdown-notice");
          const place = { x: Math.max(inset, Math.min(Math.round((512 - geometry.width) / 2), 512 - inset - notice.mark - inset - geometry.width)),
            y: 384 - inset - geometry.height };
          const rect = { left: 512 - inset - notice.right - notice.width, right: 512 - inset - notice.right,
            top: 384 - inset - notice.bottom - notice.height, bottom: 384 - inset - notice.bottom };
          assert.equal(geometry.rows, 1, "markdown: the controls wrapped while the notice is shown");
          assert(rect.left < place.x + geometry.width && rect.right > place.x, `markdown: the notice ${JSON.stringify(rect)} is not over the controls`);
          // Directly above the controls, or above the window letter and pane number when those stand taller.
          const above = Math.min(place.y - inset, 384 - inset - notice.markHeight - 4);
          assert(Math.abs(rect.bottom - above) <= 1.5, `markdown: the notice "${notice.text}" at ${JSON.stringify(rect)} is not directly above the controls at ${place.y}`);
          assert(rect.top >= 0, `markdown: the notice is above the pane: ${JSON.stringify(rect)}`);
          console.log(`ok markdown 512x384 notice "${notice.text}" directly above the one-line controls`);
        } catch (error) {
          failures.push(`markdown notice: ${error.message}`);
          console.log(`FAILED ${failures.at(-1)}`);
        }
        [service] = await launch(String(port));
        await until("the display rejoined", async () => (await call("list")).windows?.find((item) => item.windowId === window.windowId && item.online), 90);
      }
    }
    await exec(mouseTool, ["windowsize", id, String(Math.round(whole.pane.width * scale)), String(Math.round(whole.pane.height * scale))]);
    sizes.delete("web");
    await settled("show", label, `http://127.0.0.1:${site.address().port}/?name=web`);
    await until("the whole page again", () => sizes.get("web")?.width === whole.pane.width);
    // With the room back, the words come back.
    await notesLabels("the whole window again", false);
  }
  const panes = (count) => until(`${count} panes`, async () =>
    (await call("list")).windows.find((item) => item.windowId === window.windowId).panes.length === count);
  await call("split", label, "--direction", "horizontal");
  await panes(2);
  await bottom("a half-width pane", "half");
  // A narrow pane, already narrow when Back, Forward and Reload for a file appear: all three stay whole in the
  // navigation pill, which is then wider than the room beside the pane number.
  if (whole) {
    const target = 185;
    const split = whole.pane.width - 4;
    const show = async (name) => {
      const file = join(out, `${name}.html`);
      await writeFile(file, `<!doctype html><body style="background:#2f6f4f">${name}`);
      await settled("show", label, "--html", file);
    };
    await show("one");
    await call("resize", label, "--weights", `${target},${split - target}`);
    await pause(1000);
    for (const name of ["two", "three"]) await show(name);
    const { requestId } = await call("history", label, "back");
    if (requestId) await until("history back", async () => ["committed", "displayed"].includes((await call("status", requestId)).state));
    await wholeButtons(`a ${target}-wide pane showing a file with history`, "narrow-file", ["Back", "Forward", "Reload"]);
    await call("resize", label, "--weights", "1,1");
    sizes.delete("web");
    await settled("show", label, `http://127.0.0.1:${site.address().port}/?name=web`);
    await until("the page again", () => sizes.get("web"));
  }
  // A quarter-width pane: the controls wrap and stay at its bottom.
  await call("split", label, "--direction", "horizontal");
  await panes(3);
  const quarter = await bottom("a quarter-width pane", "quarter");
  if (!compositor && quarter) await fontPopover("wrapped-font", quarter.pane);
  // Narrow and short.
  await call("split", label, "--direction", "vertical");
  await panes(4);
  await bottom("a quarter-width, half-height pane", "short");
  // A notice stays readable (DESIGN.md 15.7): with the fleet gone, each pane says so, clear of the controls.
  // The pane is made taller first, so there is room above the controls.
  await call("resize", label, "--weights", "4,1");
  await until("the taller pane", () => sizes.get("web").height > (whole?.pane.height ?? 0) * 0.7);
  await stop(service);
  try {
    const placed = await bottom("a quarter-width pane with a notice", "notice");
    assert(placed, "the controls were not placed");
    const notice = await until("the notice", async () => {
      const read = () => inspect((item) => item.url.includes("/chrome.html"), `(() => {
        const node = [...document.querySelectorAll("#labels .label")].find((item) => !item.hidden &&
          item.querySelector(".pane-number").textContent === ${JSON.stringify(String(window.panes[0].paneLabel))});
        const notice = node?.querySelector(".notice");
        if (!notice || notice.hidden || !notice.textContent) return null;
        const [outer, box] = [node.getBoundingClientRect(), notice.getBoundingClientRect()];
        return { text: notice.textContent, right: outer.right - box.right, bottom: outer.bottom - box.bottom, width: box.width, height: box.height };
      })()`);
      const one = JSON.stringify(await read());
      await pause(300);
      const two = await read();
      return two && one === JSON.stringify(two) && two;
    });
    // From the label's bottom-right corner, which is the pane's less the inset.
    const { pane, place, box, full } = placed;
    const rect = { left: pane.width - inset - notice.right - notice.width, right: pane.width - inset - notice.right,
      top: pane.height - inset - notice.bottom - notice.height, bottom: pane.height - inset - notice.bottom };
    const covered = rect.left < place.x + box.width && rect.right > place.x && rect.top < place.y + box.height && rect.bottom > place.y;
    if (full) console.log(`notice: the controls fill the pane, so the notice "${notice.text}" has no room clear of them`);
    else {
      assert(!covered, `the controls cover the notice "${notice.text}" at ${JSON.stringify(rect)}`);
      assert(rect.top >= 0, `the notice is above the pane: ${JSON.stringify(rect)}`);
      console.log(`ok the notice "${notice.text}" is clear of the controls, at ${Math.round(rect.left)},${Math.round(rect.top)}`);
    }
  } catch (error) {
    failures.push(`notice: ${error.message}`);
    console.log(`FAILED notice: ${error.message}`);
  }
  assert.deepEqual(failures, []);
  console.log("All narrow pane checks passed");
} finally {
  await Promise.all([...children].map(stop));
  site.close();
  site.closeAllConnections();
}
