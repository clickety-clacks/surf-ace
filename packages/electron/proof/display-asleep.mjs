// A display whose screen is asleep or off still finds the fleet and resumes work
// (specs/outbound-display-product.md, "Finding the fleet and resuming work"): while the app is running it
// joins or rejoins the fleet and accepts content without waiting for a paint, and shows the current entry
// when the screen wakes. Content is reported as displayed only once it has painted. Through the packaged
// display, the real fleet service, PostgreSQL and the public CLI, on a Wayland desktop with no screen of
// its own whose output is powered off: the display joins for the first time, takes content, rejoins after
// its fleet connection is lost and takes more content, all with the output off; the content stays loaded
// and not displayed until the output is powered on, and is then displayed and captured.
// Each step is judged on its own. When a step fails, the exercise wakes the output so the next step can
// start from the state it needs, and puts it back to sleep; it fails at the end if any step failed.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import pixelEvidence from "../../../scripts/release/png-pixel-evidence.cjs";

const exec = promisify(execFile);
const { SURF_ACE_TEST_SERVICE: serviceEntry, SURF_ACE_TEST_CLI: cli, SURF_ACE_TEST_DISPLAY: packaged } = process.env;
assert(serviceEntry && cli && packaged && process.env.DATABASE_URL && process.env.WITNESS_DATABASE_URL,
  "Set the real service, CLI and packaged display paths and the isolated store and witness URLs.");
assert.equal(process.platform, "linux", "The exercise powers a Wayland desktop's output off, which it can do on Linux only.");
const out = resolve(process.argv[2] ?? "display-asleep-output");
await mkdir(out);
const children = new Set();
const started = performance.now();
const at = () => Math.round(performance.now() - started) / 1000;
const steps = [];

async function until(what, read, seconds = 30) {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (value) return value;
    assert(performance.now() < deadline, `${what}: not seen in ${seconds} seconds`);
    await pause(100);
  }
}

function start(binary, args, env, log) {
  const child = spawn(binary, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.pipe(createWriteStream(join(out, log), { flags: "a" }));
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

let failed = false;
let runtime;
let relay;
let display;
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

  // The display reaches the fleet through a relay the exercise can cut, as a lost network does.
  // The CLI reaches the service directly.
  const links = new Set();
  let refusing = false;
  let connections = 0;
  relay = createServer((inbound) => {
    if (refusing) return inbound.destroy();
    connections++;
    const outbound = createConnection({ host: "127.0.0.1", port });
    const link = { inbound, outbound };
    links.add(link);
    const cut = () => { links.delete(link); inbound.destroy(); outbound.destroy(); };
    inbound.on("error", cut).on("close", cut);
    outbound.on("error", cut).on("close", cut);
    inbound.pipe(outbound).pipe(inbound);
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const relayAddress = `ws://127.0.0.1:${relay.address().port}/ws`;

  const call = async (...args) => {
    const { stdout } = await exec(cli, ["--service", address, "--state-root", join(out, "controller"), ...args])
      .catch((error) => error.stdout ? error : Promise.reject(error));
    const response = JSON.parse(stdout);
    await writeFile(join(out, "cli.jsonl"), JSON.stringify({ at: at(), args, response }) + "\n", { flag: "a" });
    return response;
  };
  const reaches = (state, requestId, what, seconds) => until(`${what} is ${state}`, async () => {
    const receipt = await call("status", requestId);
    assert.notEqual(receipt.state, "failed", JSON.stringify(receipt));
    return receipt.state === state && receipt;
  }, seconds);
  const sent = async (...args) => {
    const first = await call(...args);
    assert(first.requestId, JSON.stringify(first));
    return first.requestId;
  };
  const file = async (name, text) => {
    await writeFile(join(out, name), text);
    return join(out, name);
  };
  const colour = (name, rgb) => file(`${name}.html`, `<!doctype html><body style="margin:0;background:#${rgb}"></body>`);

  // The desktop: a Wayland compositor with no screen of its own, with one output.
  runtime = await mkdtemp(join(tmpdir(), "sa-asleep-"));
  await writeFile(join(out, "sway.conf"), "default_border none\n");
  const swayEnv = { ...process.env, XDG_RUNTIME_DIR: runtime, WLR_BACKENDS: "headless", WLR_RENDERER: "pixman", WLR_LIBINPUT_NO_DEVICES: "1" };
  delete swayEnv.WAYLAND_DISPLAY;
  delete swayEnv.DISPLAY;
  // The headless backend uses no graphics card; sway otherwise declines to start beside some drivers.
  start(process.env.SURF_ACE_TEST_SWAY ?? "sway", ["--unsupported-gpu", "-c", join(out, "sway.conf")], swayEnv, "sway.log");
  const socket = (prefix) => until(`the desktop's ${prefix} socket`, async () =>
    (await readdir(runtime)).find((name) => name.startsWith(prefix) && !name.endsWith(".lock")));
  const displayEnv = { ...process.env, SURF_ACE_URL: relayAddress, XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: await socket("wayland-") };
  delete displayEnv.DISPLAY;
  const ipc = join(runtime, await socket("sway-ipc."));
  const outputs = async () => JSON.parse((await exec("swaymsg", ["-s", ipc, "-t", "get_outputs"])).stdout);
  // What a screen going to sleep and waking does to the desktop's output.
  const power = async (on) => {
    await exec("swaymsg", ["-s", ipc, "output", "*", "power", on ? "on" : "off"]);
    await until(`the output is powered ${on ? "on" : "off"}`, async () => (await outputs()).every((output) => output.power === on));
    await writeFile(join(out, "power.jsonl"), JSON.stringify({ at: at(), power: on }) + "\n", { flag: "a" });
  };

  const profile = join(out, "display");
  const displayArgs = ["--ozone-platform=wayland",
    ...(process.env.SURF_ACE_TEST_UNSANDBOXED === "1" ? ["--no-sandbox"] : []), `--user-data-dir=${profile}`];
  const directory = async () => (await call("list")).windows ?? [];
  const online = async () => {
    const listed = await directory();
    return listed.length > 0 && listed.every((window) => window.online) && listed;
  };
  // Runs one step. A failed step is recorded and the exercise goes on to the next one.
  const step = async (name, work) => {
    const began = at();
    try {
      const detail = await work();
      steps.push({ step: name, passed: true, seconds: Math.round((at() - began) * 1000) / 1000, ...detail });
      console.log(`ok ${name}`);
      return true;
    } catch (error) {
      steps.push({ step: name, passed: false, seconds: Math.round((at() - began) * 1000) / 1000, error: String(error?.message ?? error) });
      console.log(`not ok ${name}: ${error?.message ?? error}`);
      await writeFile(join(out, `stuck-${steps.length}.json`), JSON.stringify({
        name, directory: await directory().catch(String), outputs: await outputs().catch(String), relayConnections: connections,
      }, null, 2));
      return false;
    }
  };
  // After a failed step, wake the output, record how long the display then took, and put it back to sleep.
  const afterWaking = async (what, read) => {
    await power(true);
    const woke = at();
    await until(`${what} once the output was powered on`, read, 60);
    steps.push({ step: `${what} once the output was powered on`, observation: true, seconds: Math.round((at() - woke) * 1000) / 1000 });
    await power(false);
  };

  // (a) The output is off before the display starts. The display joins the fleet for the first time.
  await power(false);
  display = start(packaged, displayArgs, displayEnv, "display.log");
  let window;
  if (!await step("the display joins the fleet for the first time with the output off", async () => {
    [window] = await until("the display's window online on the fleet", online, 60);
    return { window: window.windowLabel };
  })) await afterWaking("the display joined", async () => {
    const listed = await online();
    if (listed) [window] = listed;
    return listed;
  });
  const pane = String(window.panes[0].paneLabel);

  // (c, d) Content sent with the output off is accepted, and stays loaded, not displayed, while nothing paints.
  const holds = async (requestId, what) => {
    await reaches("loaded", requestId, what, 60);
    await pause(5000);
    const receipt = await call("status", requestId);
    assert.equal(receipt.state, "loaded", `${what} is still loaded and not displayed with the output off: ${JSON.stringify(receipt)}`);
    const { entryId } = await call("inspect", pane);
    return { state: receipt.state, entryId };
  };
  const firstShow = await sent("show", pane, "--html", await colour("first", "f2654c"));
  await step("content sent with the output off is accepted and stays loaded, not displayed", () => holds(firstShow, "the first show"));

  // (b) The fleet connection is lost with the output off. The display rejoins.
  let rejoined = await step("the display rejoins the fleet after losing its connection with the output off", async () => {
    refusing = true;
    for (const { inbound, outbound } of links) { inbound.destroy(); outbound.destroy(); }
    await until("the window offline after its connection was lost", async () => (await directory()).every((listed) => !listed.online), 30);
    const before = connections;
    refusing = false;
    await until("the display's window back online on the fleet", async () => connections > before && online(), 60);
    return { connections };
  });
  if (!rejoined) await afterWaking("the display rejoined", online);

  // (c, d) After rejoining, content sent with the output off is accepted and stays loaded.
  const latestShow = await sent("show", pane, "--html", await colour("latest", "2a9d8f"));
  await step("content sent after rejoining with the output off is accepted and stays loaded, not displayed",
    () => holds(latestShow, "the show after rejoining"));

  // (c, d) The output wakes. The latest content is displayed, and a capture is a picture of it.
  await power(true);
  await step("once the output is powered on, the latest content is displayed and captured", async () => {
    await reaches("displayed", latestShow, "the show after the output was powered on", 60);
    const picture = join(out, "capture.png");
    const asked = await call("capture", pane, "--out", picture);
    const done = asked.state === "pending" ?
      await until("the capture ended", async () => { const receipt = await call("status", asked.requestId); return receipt.state !== "pending" && receipt; }) : asked;
    assert.equal(done.state, "displayed", JSON.stringify(done));
    pixelEvidence.inspectScreenshotPixels((await readFile(picture)).toString("base64"), ["2a9d8f"]);
    const { entryId } = await call("inspect", pane);
    return { entryId };
  });
  failed = steps.some(({ passed }) => passed === false);
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await writeFile(join(out, "result.json"), JSON.stringify({ passed: !failed, steps }, null, 2));
  relay?.close();
  // The display quits before its desktop goes away. A display that loses its desktop while it is
  // quitting aborts, and the abort's crash dump can hold the exercise for minutes.
  if (display && children.has(display)) {
    const exited = once(display, "exit");
    display.kill("SIGTERM");
    await exited;
  }
  for (const child of children) child.kill("SIGTERM");
  await Promise.all([...children].map((child) => once(child, "exit")));
  if (runtime) await rm(runtime, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
