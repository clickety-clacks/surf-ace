// A relaunch keeps everything (specs/outbound-display-product.md: "preserve the new identities, layout,
// work, history and outstanding deliveries across relaunch"; "Rejoin unchanged confirmed objects without
// allocating again"), and a running display stays on the fleet, when the desktop is not drawing one of
// its windows. A desktop gives no frames to a window that another window covers. Through the packaged
// display, the real fleet service, PostgreSQL and the public CLI: open a second window, which covers the
// first; relaunch; relaunch again with an open in flight and with a window just closed. Every window the
// display has must come back on the fleet under its own name with its content, none offline or doubled.
// A request that needs a drawn pane waits for the window that holds the pane and for no other: the
// front window gives a capture while another window is covered, and a covered pane's content is
// displayed, and captured, once its window is uncovered. Those last steps run on Linux, where the
// exercise can ask the desktop which window is in front and bring another forward.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
const out = resolve(process.argv[2] ?? "covered-window-relaunch-output");
await mkdir(out);
const children = new Set();
const linux = process.platform === "linux";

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
    const response = JSON.parse(stdout);
    await writeFile(join(out, "cli.jsonl"), JSON.stringify({ args, response }) + "\n", { flag: "a" });
    return response;
  };
  const reaches = (state, requestId, what) => until(`${what} is ${state}`, async () => {
    const receipt = await call("status", requestId);
    assert.notEqual(receipt.state, "failed", JSON.stringify(receipt));
    return receipt.state === state && receipt;
  });
  const sent = async (...args) => {
    const first = await call(...args);
    assert(first.requestId, JSON.stringify(first));
    return first.requestId;
  };
  const displayed = async (...args) => reaches("displayed", await sent(...args), args.join(" "));
  let shot = 0;
  const capture = async (pane) => {
    const picture = join(out, `capture-${++shot}.png`);
    const asked = await call("capture", pane, "--out", picture);
    const done = asked.state === "pending" ?
      await until("the capture ended", async () => { const receipt = await call("status", asked.requestId); return receipt.state !== "pending" && receipt; }) : asked;
    return { ...done, picture };
  };
  // The capture is a picture of the pane with the colour its page was given.
  const captures = async (pane, colour, what) => {
    const done = await capture(pane);
    assert.equal(done.state, "displayed", `${what}: ${JSON.stringify(done)}`);
    pixelEvidence.inspectScreenshotPixels((await readFile(done.picture)).toString("base64"), [colour]);
  };

  // The desktop. On Linux a Wayland compositor with no screen of its own, in which each new window
  // opens as a tab in front of the others and only the front tab is drawn. On macOS the display's
  // own windows open in the same place, each in front of the one before.
  const displayEnv = { ...process.env, SURF_ACE_URL: address };
  let desktop = async () => undefined;
  let uncover;
  if (linux) {
    runtime = await mkdtemp(join(tmpdir(), "sa-desk-"));
    await writeFile(join(out, "sway.conf"), "workspace_layout tabbed\ndefault_border none\n");
    const swayEnv = { ...process.env, XDG_RUNTIME_DIR: runtime, WLR_BACKENDS: "headless", WLR_RENDERER: "pixman", WLR_LIBINPUT_NO_DEVICES: "1" };
    delete swayEnv.WAYLAND_DISPLAY;
    delete swayEnv.DISPLAY;
    // The headless backend uses no graphics card; sway otherwise declines to start beside some drivers.
    start(process.env.SURF_ACE_TEST_SWAY ?? "sway", ["--unsupported-gpu", "-c", join(out, "sway.conf")], swayEnv, "sway.log");
    const socket = (prefix) => until(`the desktop's ${prefix} socket`, async () =>
      (await readdir(runtime)).find((name) => name.startsWith(prefix) && !name.endsWith(".lock")));
    Object.assign(displayEnv, { XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: await socket("wayland-") });
    delete displayEnv.DISPLAY;
    const ipc = join(runtime, await socket("sway-ipc."));
    desktop = async () => {
      const { stdout } = await exec("swaymsg", ["-s", ipc, "-t", "get_tree"]);
      const windows = [];
      (function walk(node) {
        if (node.app_id) windows.push({ id: node.id, title: node.name, drawn: node.visible });
        for (const child of [...node.nodes ?? [], ...node.floating_nodes ?? []]) walk(child);
      })(JSON.parse(stdout));
      return windows;
    };
    // Bring a window to the front. The window that was in front is then the covered one.
    uncover = async (windowLabel) => {
      const drawn = async () => (await desktop()).find(({ title }) => title === `Surf Ace · ${windowLabel}`);
      await exec("swaymsg", ["-s", ipc, `[con_id=${(await drawn()).id}]`, "focus"]);
      await until(`the desktop draws window ${windowLabel}`, async () => (await drawn()).drawn);
    };
  }

  const profile = join(out, "display");
  const displayArgs = [...(linux ? ["--ozone-platform=wayland"] : []),
    ...(process.env.SURF_ACE_TEST_UNSANDBOXED === "1" ? ["--no-sandbox"] : []),
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", `--user-data-dir=${profile}`];
  let display;
  let launches = 0;
  const launch = async () => {
    await rm(join(profile, "DevToolsActivePort"), { force: true });
    display = start(packaged, displayArgs, displayEnv, `display-${++launches}.log`);
  };
  // What systemd and a desktop's Quit do: ask the app to quit, and wait until it has.
  const relaunch = async () => {
    const exited = once(display, "exit");
    display.kill("SIGTERM");
    await exited;
    await launch();
  };
  // The windows the display itself has: each window's own page is a debug target.
  const ownWindows = async () => {
    const [devtools] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n");
    const targets = await (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json();
    return targets.filter(({ type, url }) => type === "page" && url.includes("/chrome.html")).length;
  };
  const directory = async () => (await call("list")).windows ?? [];
  const names = (windows) => windows.map(({ windowLabel, windowId, windowGeneration, panes }) => ({
    windowLabel, windowId, windowGeneration,
    panes: panes.map(({ paneLabel, paneId, paneGeneration }) => ({ paneLabel, paneId, paneGeneration })),
  })).sort((left, right) => left.windowId.localeCompare(right.windowId));
  const content = async (windows) => Object.fromEntries(await Promise.all(windows.flatMap(({ panes }) => panes)
    .map(async ({ paneLabel }) => {
      const { state, entryId, contentRevision, history } = await call("inspect", String(paneLabel));
      return [paneLabel, { state, entryId, contentRevision, history }];
    })));
  // Every window the display has is on the fleet, once each, and the fleet lists no other.
  const allOnFleet = (what, count) => until(what, async () => {
    const own = await ownWindows().catch(() => 0);
    const listed = await directory();
    return own > 0 && own === (count ?? own) && listed.length === own && listed.every(({ online }) => online) &&
      new Set(listed.map(({ windowLabel }) => windowLabel)).size === own && listed;
  }, 60).catch(async (error) => {
    await writeFile(join(out, "stuck.json"), JSON.stringify({
      what, directory: await directory(), ownWindows: await ownWindows().catch(String), desktop: await desktop(),
    }, null, 2));
    throw error;
  });
  const file = async (name, text) => {
    await writeFile(join(out, name), text);
    return join(out, name);
  };

  await launch();
  const [first] = await allOnFleet("the display joined with its first window");
  const firstPane = String(first.panes[0].paneLabel);
  await displayed("show", firstPane, "--markdown", await file("first.md", "# First window\n\nKept across a relaunch.\n"));
  console.log(`ok joined as window ${first.windowLabel}, pane ${firstPane}, and showed its content`);

  // A second window opens in front of the first.
  await call("open", firstPane);
  const two = await allOnFleet("the opened window joined the fleet beside the first", 2);
  const second = two.find(({ windowId }) => windowId !== first.windowId);
  const secondPane = String(second.panes[0].paneLabel);
  await displayed("show", secondPane, "--markdown", await file("second.md", "# Second window\n\nIn front of the first.\n"));
  if (linux) {
    const drawn = (await desktop()).filter((window) => window.drawn).length;
    assert.equal(drawn, 1, "the desktop draws only the front one of the two windows");
  }
  console.log(`ok open: window ${second.windowLabel}, pane ${secondPane}, joined in front of window ${first.windowLabel}`);

  // Relaunch with nothing in flight: the same names, online, with the same content and history.
  const kept = { names: names(two), content: await content(two) };
  await relaunch();
  const back = await allOnFleet("both windows rejoined after a relaunch", 2);
  assert.deepEqual(names(back), kept.names, "the windows kept their names and assignments");
  assert.deepEqual(await content(back), kept.content, "the panes kept their content and history");
  console.log("ok relaunch: both windows rejoined under their own names with their content");

  // Relaunch with an open in flight, at two points: once the display has the request, and once it
  // has committed the new window. Whatever the display then has is all on the fleet, once.
  const original = (windows) => names(windows).filter(({ windowId }) => kept.names.some((name) => name.windowId === windowId));
  let before = back;
  for (const point of ["received", "committed"]) {
    const opening = await call("open", firstPane);
    assert(opening.requestId, JSON.stringify(opening));
    if (point === "committed") await until("the open was committed", async () => (await call("status", opening.requestId)).state === "committed");
    await relaunch();
    const after = await allOnFleet(`every window rejoined after a relaunch with an open ${point}`);
    const opened = (await call("status", opening.requestId)).state;
    assert.equal(after.length, before.length + (opened === "committed" ? 1 : 0), `the open is ${opened}: ${JSON.stringify(names(after))}`);
    assert.deepEqual(original(after), kept.names, "the two earlier windows kept their names and assignments");
    assert.deepEqual(await content(original(after)), kept.content, "the two earlier windows kept their content and history");
    console.log(`ok relaunch with an open ${point}: ${after.length} windows, all on the fleet (the open is ${opened})`);
    before = after;
  }

  // Relaunch just after a window was closed: the closed window stays closed and the rest rejoin,
  // with one window still in front of another.
  const extra = before.filter(({ windowId }) => !kept.names.some((name) => name.windowId === windowId));
  assert(extra.length, "the committed open left a third window");
  for (const [index, window] of extra.entries()) {
    const closing = await call("close", String(window.panes[0].paneLabel), "--window");
    assert(closing.requestId, JSON.stringify(closing));
    if (index < extra.length - 1) {
      await allOnFleet("the other windows stayed on the fleet after a close", before.length - index - 1);
      continue;
    }
    await until("the close was committed", async () => (await call("status", closing.requestId)).state === "committed");
    await relaunch();
  }
  const afterClose = await allOnFleet("the remaining windows rejoined after a relaunch with a window just closed", 2);
  assert.deepEqual(names(afterClose), kept.names, "the closed window stayed closed and the others kept their names and assignments");
  assert.deepEqual(await content(afterClose), kept.content, "the remaining windows kept their content and history");
  console.log("ok relaunch with a window just closed: it stayed closed and the other two rejoined with their content");

  // These steps need to know which window the desktop draws and to bring another to the front, which
  // the exercise can do on Linux only.
  if (linux) {
    // The window the desktop draws takes content and gives captures of it, with the other window covered.
    const colour = (name, rgb) => file(`${name}.html`, `<!doctype html><body style="margin:0;background:#${rgb}"></body>`);
    const front = (await desktop()).find((window) => window.drawn).title.split(" · ")[1];
    const target = afterClose.find(({ windowLabel }) => windowLabel === front);
    const behind = afterClose.find((window) => window !== target);
    const frontPane = String(target.panes[0].paneLabel);
    await displayed("show", frontPane, "--html", await colour("front", "f2654c"));
    const turns = 3;
    for (let turn = 1; turn <= turns; turn++) await captures(frontPane, "f2654c", `capture ${turn} of the front window's pane`);
    console.log(`ok window ${target.windowLabel}, in front of window ${behind.windowLabel}, showed new content and gave ${turns} captures of it`);

    // A pane in the covered window holds its content, loaded and not yet displayed. Once its window
    // is uncovered the same request is displayed, and a capture is a picture of it.
    const behindPane = String(behind.panes[0].paneLabel);
    const waiting = await sent("show", behindPane, "--html", await colour("behind", "2a9d8f"));
    await reaches("loaded", waiting, "the show to the covered pane");
    await uncover(behind.windowLabel);
    await reaches("displayed", waiting, "the show to the uncovered pane");
    await captures(behindPane, "2a9d8f", "a capture of the uncovered pane");
    console.log(`ok window ${behind.windowLabel}, uncovered, displayed the content it was given while covered and gave a capture of it`);
  }
  await writeFile(join(out, "result.json"), JSON.stringify({ passed: true, launches, windows: names(afterClose) }, null, 2));
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  for (const child of children) child.kill("SIGTERM");
  await Promise.all([...children].map((child) => once(child, "exit")));
  if (runtime) await rm(runtime, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
