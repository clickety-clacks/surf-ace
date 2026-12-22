// Entry-bound provenance names (DESIGN.md 15.8, 4.9 item 2), through the real CLI, service and
// display: the CLI's --provider and per-show --chat names are snapshotted into each accepted
// history entry, and the pane shows the visible entry's own names, also after Back and Forward.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import electron from "electron";

const exec = promisify(execFile);
const { SURF_ACE_TEST_SERVICE: serviceEntry, SURF_ACE_TEST_CLI: cli } = process.env;
assert(serviceEntry && cli && process.env.DATABASE_URL && process.env.WITNESS_DATABASE_URL,
  "Set the real service and CLI paths and the isolated store and witness URLs.");
const out = resolve(process.argv[2] ?? "provenance-output");
await mkdir(out);
const files = join(out, "files");
await mkdir(files);
const children = new Set();

async function until(what, read, seconds = 30) {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (value) return value;
    assert(performance.now() < deadline, `${what}: not seen in ${seconds} seconds`);
    await pause(50);
  }
}

function start(binary, args, env, log) {
  const child = spawn(binary, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.pipe(createWriteStream(join(out, log)));
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

const site = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html" });
  response.end("<!doctype html><title>Website</title><body style='background:#7a2f8f'>A website</body>");
});
site.listen(0, "127.0.0.1");
await once(site, "listening");

let failed = false;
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

  let provider = [];
  const call = async (...args) => {
    const { stdout } = await exec(cli, ["--service", address, "--state-root", join(out, "controller"), ...provider, ...args])
      .catch((error) => error.stdout ? error : Promise.reject(error));
    const response = JSON.parse(stdout);
    await writeFile(join(out, "cli.jsonl"), JSON.stringify({ args, response }) + "\n", { flag: "a" });
    return response;
  };
  const settled = async (...args) => {
    const first = await call(...args);
    assert(first.requestId, JSON.stringify(first));
    return until(args.join(" "), async () => {
      const receipt = first.state === "displayed" ? first : await call("status", first.requestId);
      assert.notEqual(receipt.state, "failed", JSON.stringify(receipt));
      return receipt.state === "displayed" && receipt;
    });
  };

  const profile = join(out, "display");
  const args = [...(process.platform === "linux" ? ["--no-sandbox", "--disable-gpu"] : []),
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    resolve(import.meta.dirname, "..")];
  start(electron, args, { ...process.env, SURF_ACE_URL: address }, "display.log");
  const window = await until("the display joined", async () => (await call("list")).windows?.find((item) => item.online), 60);
  const label = `${window.windowLabel}${window.panes[0].paneLabel}`;

  // DevTools targets: each pane's content and its floating controls are their own pages.
  const targets = async () => {
    const [devtools] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n");
    return (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json();
  };
  async function evaluate(matches, expression) {
    const target = await until("a debug target", () => targets().then((items) => items.find(matches)).catch(() => null));
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket, "open");
    try {
      const reply = new Promise((done, fail) => socket.addEventListener("message", ({ data }) => {
        const message = JSON.parse(data);
        if (message.id !== 1) return;
        if (message.error) fail(new Error(message.error.message));
        else done(message.result.result.value);
      }));
      socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
      return await reply;
    } finally {
      socket.close();
    }
  }
  const controls = ({ url, title }) => url.includes("/overlay.html?part=controls") && title === label;
  const visibleButtons = () => evaluate(controls, `[...document.querySelectorAll("button")]
    .filter((item) => item.offsetParent && !item.disabled).map((item) => item.getAttribute("aria-label") ?? item.textContent)`);
  // Presses a pane control with a real pointer event in the controls' page; restores minimized controls first.
  async function press(name) {
    await until(`${name} pressed`, async () => {
      const shown = await visibleButtons();
      const target = shown.includes(name) ? name : shown.includes("Restore toolbar") ? "Restore toolbar" : undefined;
      if (!target) return false;
      const page = await targets().then((items) => items.find(controls));
      const socket = new WebSocket(page.webSocketDebuggerUrl);
      await once(socket, "open");
      let id = 0;
      const send = (method, params) => new Promise((done) => {
        const mine = ++id;
        socket.addEventListener("message", function reply({ data }) {
          const message = JSON.parse(data);
          if (message.id !== mine) return;
          socket.removeEventListener("message", reply);
          done(message.result);
        });
        socket.send(JSON.stringify({ id: mine, method, params }));
      });
      const { result } = await send("Runtime.evaluate", { returnByValue: true, expression: `(() => {
        const button = [...document.querySelectorAll("button")].find((item) => item.offsetParent &&
          (item.getAttribute("aria-label") ?? item.textContent) === ${JSON.stringify(target)});
        const rect = button.getBoundingClientRect();
        return [rect.x + rect.width / 2, rect.y + rect.height / 2];
      })()` });
      const [x, y] = result.value;
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
      socket.close();
      return target === name;
    });
  }
  // The navigation pill's accessible name is the visible entry's "Pushed by {chat}, using {provider}".
  const pushedBy = (expected, what) => until(`${what}: "${expected}"`, async () => {
    const shown = await visibleButtons();
    if (shown.includes("Restore toolbar")) return press("Restore toolbar").then(() => false);
    return evaluate(controls, `document.querySelector(".nav").title`).then((title) => title === expected);
  }, 15).then(() => console.log(`ok ${what}: ${expected}`));
  const page = (color) => `http://127.0.0.1:${site.address().port}/?${color}`;

  provider = ["--provider", "  Research Desk  "];
  await settled("show", label, page("one"), "--chat", "  Quarterly numbers  ");
  await pushedBy("Pushed by Quarterly numbers, using Research Desk", "names given on the CLI, trimmed");

  provider = ["--provider", "Design Studio"];
  const markdownFile = join(files, "notes.md");
  await writeFile(markdownFile, "# Notes\n");
  await settled("show", label, "--markdown", markdownFile, "--chat", "Launch plan");
  await pushedBy("Pushed by Launch plan, using Design Studio", "a second push with other names");

  provider = [];
  await settled("show", label, page("three"));
  await pushedBy("Pushed by Unknown chat, using Unknown provider", "a push without names");

  await press("Back");
  await pushedBy("Pushed by Launch plan, using Design Studio", "after Back, the entry's own names");
  await press("Back");
  await pushedBy("Pushed by Quarterly numbers, using Research Desk", "after Back again, the first entry's names, not the latest pusher's");
  await press("Forward");
  await pushedBy("Pushed by Launch plan, using Design Studio", "after Forward");
  await press("Forward");
  await pushedBy("Pushed by Unknown chat, using Unknown provider", "after Forward to the unnamed entry");
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  for (const child of children) child.kill("SIGTERM");
  site.close();
}
process.exit(failed ? 1 : 0);
