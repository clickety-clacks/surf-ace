// A window close that holds several native programs completes only after the compositor has cleared
// every one of them, and a release failure blocks the close rather than ending it (DESIGN.md: "the
// requested pane operation becomes observable only after the native host is cleared, and release
// failure rejects or blocks the mutation"). Through the real compositor, the app, the real fleet
// service and the public CLI: a window holds two native programs and is closed. The first program
// closes. The compositor releases the second, but its acknowledgement is lost and every later one is
// held until the display gives up. The close must stay pending, with the second program's release
// still open, not fail with that release handed back to a program that is gone. The display is then
// killed and relaunched, and the same close request must finish by itself: the window goes away and
// neither program remains. An edit in another window meanwhile does not stop it. With
// SURF_ACE_TEST_CLOSE_SUPERSEDED=1, a program launched in the closing window after the close began
// is not detached and keeps its pane: the close fails once the second release is confirmed, and the
// window stays. With SURF_ACE_TEST_CLOSE_PANE_CLOSED=1 a third program, which the close never reached,
// is never detached once the pane the close was addressed through has been closed on its own: the
// close settles the second release and then fails.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import electron from "electron";

const exec = promisify(execFile);
const { SURF_ACE_TEST_SERVICE: serviceEntry, SURF_ACE_TEST_CLI: cli, SURF_ACE_TEST_COMPOSITOR: compositor,
  SURF_ACE_TEST_NATIVE: nativeProgram } = process.env;
assert(serviceEntry && cli && compositor && nativeProgram && process.env.DATABASE_URL && process.env.WITNESS_DATABASE_URL,
  "Set the real service, CLI, compositor and native proof window paths and the isolated store and witness URLs.");
const out = resolve(process.argv[2] ?? "native-close-restart-output");
await mkdir(out);
const runtime = join(out, "run");
await mkdir(runtime, { mode: 0o700 });
const fault = join(out, "fault");
await mkdir(fault);
const control = join(runtime, "compositor");
const relay = join(runtime, "relay");
const profile = join(out, "display");
const children = new Set();
// The display's whole wait for one detach acknowledgement (COMPOSITOR_LIMIT_MS), and some slack.
const displayGivesUp = 15_000;
// SURF_ACE_TEST_CLOSE_SUPERSEDED=1 launches a program in the closing window after the close began.
const superseded = process.env.SURF_ACE_TEST_CLOSE_SUPERSEDED === "1";
// SURF_ACE_TEST_CLOSE_PANE_CLOSED=1 adds a third program, which the close never reaches, and closes the
// pane the close was addressed through on its own while the close is pending.
const paneClosed = process.env.SURF_ACE_TEST_CLOSE_PANE_CLOSED === "1";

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
  // Follows a request until it ends. A relaunching display answers "offline" until it is back.
  const settled = async (receipt) => receipt.state !== "pending" ? receipt :
    until(`request ${receipt.requestId}`, async () => {
      const now = await call("status", receipt.requestId);
      return now.state !== "pending" && now.code !== "offline" && now;
    }, 90);

  /** Asks the compositor directly, not through the relay. */
  const rpc = async (request) => {
    const { stdout } = await exec(process.execPath, ["-e", `const s = require("net").connect(process.argv[1], () => s.write(process.argv[2] + "\\n"));
      s.on("data", (d) => { process.stdout.write(d); if (d.includes(10)) s.destroy(); });`, control, JSON.stringify(request)], { maxBuffer: 1 << 26 });
    return JSON.parse(stdout);
  };
  const groups = async () => (await rpc({ type: "get_status" })).status?.native_pane_window_groups ?? [];
  const detaches = async () => (await readFile(join(fault, "detach.jsonl"), "utf8").catch(() => ""))
    .split("\n").filter(Boolean).map((line) => JSON.parse(line));

  // The display reaches the compositor through a relay that can lose one detach acknowledgement.
  start("python3", [resolve(import.meta.dirname, "../../appliance/proof/capture_relay.py"), relay, control,
    join(out, "relay.jsonl"), "--detach-fault-dir", fault], process.env, "relay.log");
  const app = process.env.SURF_ACE_TEST_ELECTRON_A ?? electron;
  const intent = {
    process: { command: app, args: [...(process.env.SURF_ACE_TEST_UNSANDBOXED === "1" ? ["--no-sandbox"] : []),
      `--user-data-dir=${profile}`, ...(app === electron ? [resolve(import.meta.dirname, "..")] : []), "--ozone-platform=wayland"], env: {
      SURF_ACE_COMPOSITOR_SOCKET: relay, SURF_ACE_WAYLAND_APP_ID: "surf-ace-electron", SURF_ACE_URL: address,
    } },
    binding: { kind: "app_id", app_id: "surf-ace-electron" },
  };
  await writeFile(join(runtime, "compositor.json"), JSON.stringify({ root4: { display_scale_factor: 1 } }));
  start(compositor, ["serve", "--runtime", "winit", "--socket-path", control, "--config", join(runtime, "compositor.json"),
    "--main-app-launch-intent-json", JSON.stringify(intent)],
    { ...process.env, SURF_ACE_URL: address, XDG_RUNTIME_DIR: runtime, WINIT_UNIX_BACKEND: "x11" }, "display.log");

  const online = async () => (await call("list")).windows?.find((item) => item.online);
  const initial = await until("the display joined", online, 90);
  const windowId = initial.windowId;
  const labels = (window) => (window?.panes ?? []).map((pane) => `${window.windowLabel}${pane.paneLabel}`);
  const sameWindow = async () => (await call("list")).windows?.find((item) => item.windowId === windowId);
  const first = labels(initial)[0];
  const count = paneClosed ? 3 : 2;
  assert.equal((await settled(await call("split", first, "--direction", "horizontal", "--count", String(count)))).state, "committed");
  const [, second, third] = await until("the new panes", async () => {
    const now = labels(await sameWindow());
    return now.length === count && now;
  });

  async function launch(label, name) {
    const receipt = await settled(await call("native", "launch", label, "--app", nativeProgram, "--confirm", "--", name));
    assert.equal(receipt.state, "committed", JSON.stringify(receipt));
    const token = receipt.launchToken;
    const group = await until(`${name} attached`, async () => {
      const status = await call("native", "status", label);
      return status.launchToken === token && status.nativeHost === "applied" &&
        (await groups()).find((item) => item.launchToken === token && item.primaryWindowId);
    }, 60);
    return { pane_id: group.paneId, launch_token: token };
  }
  const one = await launch(first, "close-first");
  const two = await launch(second, "close-second");
  const three = paneClosed ? await launch(third, "close-third") : undefined;
  await writeFile(join(fault, "arm.json"), JSON.stringify(two));

  const original = await call("close", first, "--window");
  assert.equal(original.state, "pending", JSON.stringify(original));
  // The first program closes; the second's acknowledgement is lost, and its retries are held.
  const trace = await until("the lost acknowledgement and a held retry", async () => {
    const rows = await detaches();
    return rows.some((row) => row.reply_held) && rows;
  });
  const acknowledged = trace.filter((row) => row.acknowledged);
  assert.deepEqual(acknowledged.map((row) => row.binding), [one, two, two], JSON.stringify(trace));
  assert(acknowledged[1].reply_dropped && acknowledged[2].reply_held, JSON.stringify(trace));
  // No status request meanwhile: one would start the close again.
  await pause(displayGivesUp);

  const held = await call("status", original.requestId);
  assert.equal(held.state, "pending", `the close ended while the second program's release was unconfirmed: ${JSON.stringify(held)}`);
  const active = new Set((await groups()).filter((group) => group.primaryWindowId).map((group) => group.launchToken));
  assert(!active.has(one.launch_token) && !active.has(two.launch_token), "a released program is still on the compositor");
  assert.deepEqual(new Set(labels(await sameWindow())), new Set([first, second, third].filter(Boolean)));
  assert(!trace.some((row) => row.binding.launch_token === three?.launch_token), "the close reached the third program");
  assert(!(await call("native", "status", first)).launchToken, "the confirmed program's binding remains");
  console.log("ok the close stays pending while the second program's release is unconfirmed");

  // An edit in another window changes the display's inventory, but not the window being closed.
  assert.equal((await settled(await call("open", first))).state, "committed");
  const other = await until("the other window", async () => (await call("list")).windows?.find((item) => item.windowId !== windowId));
  assert.equal((await settled(await call("rename", labels(other)[0], "elsewhere"))).state, "committed");
  // Superseded: a program launched in the closing window after the close began is not the close's to end.
  const later = superseded ? await launch(first, "close-later") : undefined;
  // The pane the close was addressed through is closed on its own.
  if (paneClosed) assert.equal((await settled(await call("close", first))).state, "committed");

  // Kill the display, as a crash would, and let the compositor launch it again.
  const pids = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const argv = (await readFile(`/proc/${entry}/cmdline`, "utf8").catch(() => "")).split("\0");
    if (argv.includes(`--user-data-dir=${profile}`) && !argv.some((arg) => arg.startsWith("--type="))) pids.push(Number(entry));
  }
  assert(pids.length, "the display process was not found");
  for (const pid of pids) process.kill(pid, "SIGKILL");
  await until("the display left the fleet", async () => (await sameWindow())?.online === false, 60);
  await writeFile(join(fault, "release-retry"), "");
  const before = (await detaches()).length;
  const relaunched = await rpc({ type: "set_main_app_launch_intent", intent });
  assert.equal(relaunched.ok, true, JSON.stringify(relaunched));

  // The relaunched display resumes the close by itself; nothing asks about the request until it has.
  const released = await until("the relaunched display confirmed the second program's release", async () => {
    const rows = (await detaches()).slice(before);
    return rows.some((row) => row.acknowledged && JSON.stringify(row.binding) === JSON.stringify(two)) && rows;
  }, 90);
  if (paneClosed) {
    const finished = await settled(original);
    assert.equal(finished.state, "failed", JSON.stringify(finished));
    assert.equal(finished.code, "stale_target", JSON.stringify(finished));
    const after = (await detaches()).slice(before);
    assert(!after.some((row) => row.binding.launch_token === three.launch_token), `the third program was detached: ${JSON.stringify(after)}`);
    assert.deepEqual(new Set(labels(await sameWindow())), new Set([second, third]), "the window's other panes changed");
    assert.equal((await call("native", "status", third)).launchToken, three.launch_token, "the third program's binding was dropped");
    assert(!(await groups()).some((group) => group.launchToken === two.launch_token), "the second program remains");
    console.log("ok with its pane gone the close settles the second release, ends, and never detaches the third program");
    await writeFile(join(out, "result.json"), JSON.stringify({ original, held, finished, trace, released, afterRelaunch: after }, null, 2));
  } else if (!superseded) {
    await until("the closed window left the fleet", async () => !(await sameWindow()), 60);
    const finished = await settled(original);
    assert.equal(finished.requestId, original.requestId);
    assert.equal(finished.state, "committed", JSON.stringify(finished));
    const after = (await detaches()).slice(before);
    assert(after.every((row) => JSON.stringify(row.binding) === JSON.stringify(two)), JSON.stringify(after));
    const left = (await groups()).filter((group) => [one.launch_token, two.launch_token].includes(group.launchToken));
    assert.deepEqual(left, [], "a program of the closed window remains");
    assert((await call("list")).windows.some((item) => item.windowId === other.windowId), "the other window was closed");
    console.log("ok after a relaunch the same close finishes the second program's release and closes the window");
    await writeFile(join(out, "result.json"), JSON.stringify({ original, held, finished, trace, afterRelaunch: after }, null, 2));
  } else {
    const finished = await settled(original);
    assert.equal(finished.state, "failed", JSON.stringify(finished));
    assert.equal(finished.code, "native_detach_failed", JSON.stringify(finished));
    const after = (await detaches()).slice(before);
    assert(!after.some((row) => row.binding.launch_token === later.launch_token), `the later program was detached: ${JSON.stringify(after)}`);
    assert.deepEqual(new Set(labels(await sameWindow())), new Set([first, second]), "the closing window lost a pane");
    // Whether a program survives the display's own relaunch is not this close's concern; its pane keeps it.
    assert.equal((await call("native", "status", first)).launchToken, later.launch_token, "the later program's binding was dropped");
    assert(!(await groups()).some((group) => group.launchToken === two.launch_token), "the second program remains");
    console.log("ok a program launched after the close began keeps its pane and is not detached; the close ends after the second release");
    await writeFile(join(out, "result.json"), JSON.stringify({ original, held, finished, trace, released, afterRelaunch: after }, null, 2));
  }
} finally {
  for (const child of [...children].reverse()) await stop(child).catch(() => {});
}
