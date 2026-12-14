#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { capture, parseArgs, run, sha256, unpackElectronArchive, writeCanonicalJson } from "./release-lib.mjs";
import pixels from "./png-pixel-evidence.cjs";
import { verifyClientAppVersion } from "./smoke-lib.mjs";

async function readCandidate(file, expectedCommit) {
  const manifest = JSON.parse(await fs.readFile(file, "utf8"));
  assert.match(expectedCommit, /^[a-f0-9]{40}$/);
  assert.equal(manifest.source.commit, expectedCommit, "candidate source commit");
  const directory = path.dirname(file);
  const manifestSha256 = await sha256(file);
  const sums = new Map([[path.basename(file), manifestSha256]]);
  for (const asset of manifest.assets) {
    assert.equal(path.basename(asset.name), asset.name);
    assert.ok(!sums.has(asset.name), `duplicate manifest entry: ${asset.name}`);
    const filename = path.join(directory, asset.name);
    assert.equal((await fs.stat(filename)).size, asset.sizeBytes, asset.name);
    assert.equal(await sha256(filename), asset.sha256, asset.name);
    assert.equal(manifest.checksums[asset.name], asset.sha256, asset.name);
    sums.set(asset.name, asset.sha256);
  }
  const expectedSums = [...sums.keys()].sort().map((name) => `${sums.get(name)}  ${name}\n`).join("");
  assert.equal(await fs.readFile(path.join(directory, "SHA256SUMS"), "utf8"), expectedSums);
  return {
    commit: expectedCommit,
    manifestSha256,
    assets: manifest.assets,
    asset(name) {
      assert.ok(sums.has(name), `missing package: ${name}`);
      return path.join(directory, name);
    },
    version: manifest.version,
  };
}

async function unpackCandidate(candidate, directory, mac, serverCandidate = candidate) {
  await fs.mkdir(directory);
  const server = serverCandidate.asset(`surf-ace-server-linux-x86_64-v${candidate.version}.tar.gz`);
  const platform = mac ? "macos-arm64" : "linux-x86_64";
  const cli = candidate.asset(`surf-ace-cli-${platform}-v${candidate.version}.tar.gz`);
  const desktop = candidate.asset(`surf-ace-electron-${platform}-v${candidate.version}.zip`);
  await run("tar", ["-xzf", server, "-C", directory]);
  await run("tar", ["-xzf", cli, "-C", directory]);
  return {
    version: candidate.version,
    app: await unpackElectronArchive(desktop, directory, mac),
    cli: path.join(directory, "surf-ace-cli/bin/surf-ace"),
    server: path.join(directory, "surf-ace-server/bin/surf-ace-server"),
    skill: candidate.asset(`surf-ace-skill-v${candidate.version}.md`),
  };
}

async function start(command, args, env, logfile, ready) {
  const handle = await fs.open(logfile, "ax");
  try {
    const child = spawn(command, args, { env, stdio: ["ignore", handle.fd, ready ? "pipe" : handle.fd] });
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    // The exception is reported through listening or stop, even if it arrives while the scenario runs.
    void exited.catch(() => {});
    let listening;
    if (ready) {
      const diagnostics = createWriteStream(logfile, { flags: "a" });
      child.stderr.pipe(diagnostics);
      const lines = createInterface({ input: child.stderr });
      const event = new Promise((resolve) => {
        lines.on("line", (line) => {
          process.stderr.write(`${line}\n`);
          try {
            const message = JSON.parse(line);
            if (ready(message)) resolve(message);
          } catch {
            // The product can emit conventional diagnostics alongside structured events.
          }
        });
      });
      listening = Promise.race([
        event,
        exited.then((status) => {
          throw new Error(`${command} exited before listening: ${JSON.stringify(status)}`);
        }),
      ]);
      void listening.catch(() => {});
    }
    return {
      pid: child.pid,
      exited,
      listening,
      async stop() {
        child.kill("SIGTERM");
        return exited;
      },
    };
  } finally {
    await handle.close();
  }
}

async function cliJson(context, args) {
  const stdout = await capture(context.cli, ["--state-root", context.cliState, ...args], { env: context.env });
  const record = JSON.parse(stdout);
  assert.notEqual(record.ok, false, stdout);
  assert.notEqual(record.type, "error", stdout);
  return record.result ?? record;
}

async function waitForDisplay(context, desktop) {
  const waiting = (async () => {
    while (!context.finished) {
      const directory = await cliJson(context, ["list"]);
      if (directory.windows.some(({ online, panes }) => online && panes.length)) {
        const identity = await verifyClientAppVersion(context.diagnosticLog, context.version);
        await writeCanonicalJson(evidence(`${context.phase}-app-identity.json`), identity);
        await recordDisplayProcesses(desktop.pid, context.phase);
        return directory;
      }
      await delay(200);
    }
  })();
  return Promise.race([
    waiting,
    desktop.exited.then((status) => {
      throw new Error(`desktop exited before joining: ${JSON.stringify(status)}`);
    }),
  ]);
}

async function recordDisplayProcesses(appPid, phase) {
  const tree = await capture("ps", ["-ax", "-o", "pid=,ppid="]);
  const members = [appPid];
  const processes = tree.split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  for (const pid of members) {
    for (const [child, parent] of processes) {
      if (parent === pid && !members.includes(child)) members.push(child);
    }
  }
  const pidList = members.join(",");
  const resources = await capture("ps", ["-p", pidList, "-o", "pid=,%cpu=,rss="]);
  await fs.writeFile(evidence(`${phase}-display-resources.txt`), `PID CPU_PERCENT RSS_KIB\n${resources}\n`);

  let listeners;
  if (mac) {
    try {
      const output = await capture("lsof", ["-nP", "-a", "-p", pidList, "-iTCP", "-sTCP:LISTEN", "-Fn"]);
      listeners = output.split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1));
    } catch (error) {
      if (error.code !== 1 || error.stdout || error.stderr) throw error;
      listeners = [];
    }
  } else {
    const output = await capture("ss", ["-H", "-lntp"]);
    listeners = output.split("\n").filter((line) =>
      [...line.matchAll(/pid=(\d+)/g)].some(([, pid]) => members.includes(Number(pid))),
    ).map((line) => line.trim().split(/\s+/)[3]);
  }
  await writeCanonicalJson(evidence(`${phase}-display-listeners.json`), listeners);
  for (const address of listeners) {
    assert.match(address, /^(?:127\.\d+\.\d+\.\d+|\[?::1\]?):\d+$/, "display TCP listeners must be loopback-only");
  }
}

async function snapshot(context, directory) {
  const windows = [];
  for (const window of directory.windows.filter(({ online }) => online)) {
    const { installationId, windowId, windowLabel, windowGeneration } = window;
    const panes = [];
    for (const { paneId, paneLabel, paneGeneration } of window.panes) {
      const address = `${windowLabel}${paneLabel}`;
      const inspect = await cliJson(context, ["inspect", address]);
      const history = await cliJson(context, ["history", address]);
      const read = await cliJson(context, ["read", address]);
      assert.ok(Array.isArray(history.history), `missing history for ${address}`);
      assert.ok(Object.hasOwn(read, "content"), `missing content for ${address}`);
      panes.push({
        paneId, paneLabel, paneGeneration,
        entryId: inspect.entryId,
        contentRevision: inspect.contentRevision,
        topologyRevision: inspect.topologyRevision,
        layout: inspect.layout,
        history: history.history,
        content: read.content,
      });
    }
    panes.sort((left, right) => left.paneId.localeCompare(right.paneId));
    windows.push({ installationId, windowId, windowLabel, windowGeneration, panes });
  }
  windows.sort((left, right) => left.windowId.localeCompare(right.windowId));
  return { fleetId: directory.fleetId, windows };
}

const args = parseArgs(process.argv.slice(2), ["first-manifest", "first-commit", "evidence-dir"], [
  "second-manifest", "second-commit", "scenario", "server-manifest",
]);
const mac = process.platform === "darwin";
assert.ok(mac || process.platform === "linux", "qualification requires Linux or macOS");
const evidenceRoot = path.resolve(args["evidence-dir"]);
const evidence = (name) => path.join(evidenceRoot, name);
await fs.mkdir(evidenceRoot);
const first = await readCandidate(path.resolve(args["first-manifest"]), args["first-commit"]);
const firstServer = args["server-manifest"]
  ? await readCandidate(path.resolve(args["server-manifest"]), first.commit) : first;
assert.equal(first.version, firstServer.version);
assert.ok(process.env.DATABASE_URL && process.env.WITNESS_DATABASE_URL, "requires disposable databases");
assert.notEqual(process.env.DATABASE_URL, process.env.WITNESS_DATABASE_URL);

async function readUpgradeCandidate() {
  assert.ok(args["second-commit"] && args.scenario, "upgrade requires a second commit and the shared scenario");
  const candidate = await readCandidate(path.resolve(args["second-manifest"]), args["second-commit"]);
  assert.notEqual(first.commit, candidate.commit, "requires two different new source commits");
  assert.ok(process.env.SURF_ACE_FRESH_DATABASE_URL && process.env.SURF_ACE_FRESH_WITNESS_DATABASE_URL,
    "requires separate disposable databases for clean candidate B");
  assert.equal(new Set([
    process.env.DATABASE_URL, process.env.WITNESS_DATABASE_URL,
    process.env.SURF_ACE_FRESH_DATABASE_URL, process.env.SURF_ACE_FRESH_WITNESS_DATABASE_URL,
  ]).size, 4, "each database must have a distinct URL");
  return candidate;
}

const second = args["second-manifest"] ? await readUpgradeCandidate() : undefined;

const scratch = await fs.mkdtemp(path.join(process.env.RUNNER_TEMP ?? "/tmp", "surf-ace-upgrade-"));
const app = mac ? "/Applications/Surf Ace.app" : path.join(scratch, "Surf Ace");
const state = path.join(scratch, "state");
const freshState = path.join(scratch, "fresh-state");
let ownsApp = false;
let service;
let desktop;
let context;

async function stopDesktop() {
  if (!desktop) return;
  if (context) context.finished = true;
  const process = desktop;
  desktop = undefined;
  const status = await process.stop();
  await writeCanonicalJson(evidence(`${context.phase}-desktop-exit.json`), status);
  assert.ok(status.code === 0 || status.signal === "SIGTERM", JSON.stringify(status));
}

async function quitDesktop() {
  if (mac) {
    await run("osascript", ["-e", 'tell application "/Applications/Surf Ace.app" to quit']);
  } else {
    const windows = await capture("xdotool", ["search", "--onlyvisible", "--pid", String(desktop.pid)]);
    await run("xdotool", ["windowfocus", "--sync", windows.split("\n")[0], "key", "ctrl+q"]);
  }
  const status = await desktop.exited;
  desktop = undefined;
  context.finished = true;
  await writeCanonicalJson(evidence(`${context.phase}-desktop-exit.json`), status);
  assert.deepEqual(status, { code: 0, signal: null }, "app must quit cleanly");
}

async function stopService() {
  if (!service) return;
  const process = service;
  service = undefined;
  const status = await process.stop();
  await writeCanonicalJson(evidence(`${context.phase}-service-exit.json`), status);
  assert.deepEqual(status, { code: 0, signal: null }, "service must stop cleanly");
}

async function install(packages) {
  if (ownsApp) {
    await fs.rm(app, { recursive: true });
    ownsApp = false;
  }
  // mkdir reserves an empty destination. A pre-existing application causes EEXIST.
  await fs.mkdir(app);
  ownsApp = true;
  if (mac) await run("ditto", [packages.app, app]);
  else await fs.cp(packages.app, app, { recursive: true });
}

async function launchDesktop(packages, home, phase, url) {
  await fs.mkdir(home, { recursive: true });
  const diagnosticLog = evidence(`${phase}-app-diagnostics.log`);
  const env = {
    ...process.env,
    HOME: home,
    SURF_ACE_URL: url,
    SURF_ACE_CLIENT_DIAGNOSTIC_LOG: diagnosticLog,
  };
  // This runtime belongs to the display and the CLI. It does not need database credentials.
  for (const key of ["DATABASE_URL", "WITNESS_DATABASE_URL", "SURF_ACE_FRESH_DATABASE_URL", "SURF_ACE_FRESH_WITNESS_DATABASE_URL"]) delete env[key];
  const executable = path.join(app, mac ? "Contents/MacOS/Surf Ace" : "surf-ace");
  const launchArgs = [`--user-data-dir=${path.join(home, "user-data")}`];
  if (!mac) launchArgs.push("--disable-dev-shm-usage");
  desktop = await start(executable, launchArgs, env, evidence(`${phase}-desktop.log`));
  context = {
    cli: packages.cli, skill: packages.skill, env, phase, diagnosticLog, version: packages.version,
    cliState: path.join(home, "cli"), profile: home, serviceUrl: url,
  };
}

async function launchService(packages, phase, port, fresh = false) {
  const env = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    DATABASE_URL: fresh ? process.env.SURF_ACE_FRESH_DATABASE_URL : process.env.DATABASE_URL,
    WITNESS_DATABASE_URL: fresh ? process.env.SURF_ACE_FRESH_WITNESS_DATABASE_URL : process.env.WITNESS_DATABASE_URL,
  };
  service = await start(packages.server, [], env, evidence(`${phase}-service.log`),
    ({ event, fleetId, port: actualPort }) => event === "listening" && fleetId && Number.isInteger(actualPort));
  const listening = await service.listening;
  await writeCanonicalJson(evidence(`${phase}-service-listening.json`), listening);
  return listening;
}

async function scenario(phase) {
  const file = evidence(`${phase}-context.json`);
  const { cli, skill, cliState, profile, serviceUrl } = context;
  await writeCanonicalJson(file, {
    app, cli, skill, cliState, profile, serviceUrl,
    evidenceDir: evidenceRoot,
  });
  await run(process.execPath, [path.resolve(args.scenario), phase, file], { env: context.env });
}

async function complete(context, result, states) {
  while (!states.includes(result.state)) {
    assert.ok(["pending", "committed", "loading", "loaded"].includes(result.state), JSON.stringify(result));
    assert.ok(result.requestId, "in-flight result must have a request ID");
    await delay(200);
    result = await cliJson(context, ["status", result.requestId]);
  }
  return result;
}

async function captureSavedEntries(context, saved) {
  for (const { windowLabel, panes } of saved.windows) {
    for (const pane of panes.filter(({ entryId }) => entryId !== null)) {
      const address = `${windowLabel}${pane.paneLabel}`;
      const output = evidence(`${context.phase}-${address}.png`);
      const result = await complete(context, await cliJson(context, ["capture", address, "--out", output]),
        ["displayed", "committed"]);
      assert.equal(result.entryId, pane.entryId);
      assert.ok(result.presentationRevision > 0 && result.width > 0 && result.height > 0);
      await writeCanonicalJson(evidence(`${context.phase}-${address}-capture.json`), {
        result, sha256: await sha256(output),
      });
    }
  }
}

async function packagedSmoke(packages) {
  const site = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/html", "Content-Security-Policy": "frame-ancestors 'none'" });
    response.end('<body style="margin:0;display:flex"><div style="width:50vw;height:100vh;background:#d93636"></div><div style="width:50vw;height:100vh;background:#246bce"></div>');
  });
  await new Promise((resolve, reject) => {
    site.once("error", reject);
    site.listen(0, "127.0.0.1", resolve);
  });
  try {
    const targetUrl = `http://127.0.0.1:${site.address().port}/`;
    const directory = await waitForDisplay(context, desktop);
    const window = directory.windows.find(({ online, panes }) => online && panes.length);
    const address = `${window.windowLabel}${window.panes[0].paneLabel}`;
    const before = await snapshot(context, directory);
    const urlShow = await complete(context, await cliJson(context, ["show", address, targetUrl]), ["displayed"]);
    const html = evidence("authored.html");
    await fs.writeFile(html, '<main style="background:#d93636;color:white">Surf Ace authored content</main>');
    const authored = await complete(context, await cliJson(context, ["show", address, "--html", html]), ["displayed"]);
    assert.notEqual(authored.entryId, urlShow.entryId, "distinct shows must have distinct entries");
    await complete(context, await cliJson(context, ["history", address, "back"]), ["displayed"]);
    const current = await cliJson(context, ["read", address]);
    assert.equal(current.entryId, urlShow.entryId, "Back must restore the framing-protected page");
    const image = evidence("capture.png");
    const captureResult = await complete(context, await cliJson(context, ["capture", address, "--out", image]), ["displayed", "committed"]);
    assert.equal(captureResult.entryId, urlShow.entryId, "capture must show the requested entry");
    assert.ok(captureResult.presentationRevision > 0, "capture must report a presentation");
    const observed = pixels.inspectScreenshotPixels((await fs.readFile(image)).toString("base64"), ["d93636", "246bce"]);
    assert.equal(observed.width, captureResult.width);
    assert.equal(observed.height, captureResult.height);
    const history = await cliJson(context, ["history", address]);
    assert.ok(history.history.some(({ entryId }) => entryId === authored.entryId), "shown entry is absent from history");
    await writeCanonicalJson(evidence("smoke.json"), {
      status: "passed", address, before, urlShow, authored, capture: captureResult, history,
      guideSha256: await sha256(packages.skill),
    });
  } finally {
    site.closeAllConnections();
    await new Promise((resolve) => site.close(resolve));
  }
}

try {
  const participants = [...new Set([first, firstServer, second].filter(Boolean))];
  await writeCanonicalJson(evidence("candidates.json"), participants.map(({ commit, version, manifestSha256, assets }) =>
    ({ commit, version, manifestSha256, assets })));
  const firstPackages = await unpackCandidate(first, path.join(scratch, "first"), mac, firstServer);
  await install(firstPackages);
  const listening = await launchService(firstPackages, "first", 0);
  const url = `ws://127.0.0.1:${listening.port}/ws`;
  await launchDesktop(firstPackages, state, "first", url);
  if (!second) {
    await packagedSmoke(firstPackages);
    await quitDesktop();
    await stopService();
  } else {
    const secondPackages = await unpackCandidate(second, path.join(scratch, "second"), mac);
    await waitForDisplay(context, desktop);
    await scenario("seed-first");
    const expected = await snapshot(context, await cliJson(context, ["list"]));
    assert.equal(expected.fleetId, listening.fleetId);
    assert.ok(expected.windows.some(({ panes }) => panes.some(({ history }) => history.length > 0)),
      "seed-first must establish persisted content");
    await writeCanonicalJson(evidence("first-state.json"), expected);
    await captureSavedEntries(context, expected);
    await stopService();
    await scenario("save-first-offline");
    await quitDesktop();

    await install(secondPackages);
    await launchDesktop(secondPackages, state, "upgrade", url);
    await scenario("observe-upgrade-offline");
    const upgraded = await launchService(secondPackages, "upgrade", listening.port);
    assert.equal(upgraded.fleetId, listening.fleetId);
    const actual = await snapshot(context, await waitForDisplay(context, desktop));
    await writeCanonicalJson(evidence("upgrade-state.json"), actual);
    assert.deepEqual(actual, expected, "upgraded fleet addresses, topology and readable work");
    await captureSavedEntries(context, actual);
    await scenario("verify-upgrade");
    await quitDesktop();
    await stopService();

    await install(secondPackages);
    const fresh = await launchService(secondPackages, "fresh-second", 0, true);
    assert.notEqual(fresh.fleetId, listening.fleetId, "fresh candidate must start its own fleet");
    await launchDesktop(secondPackages, freshState, "fresh-second", `ws://127.0.0.1:${fresh.port}/ws`);
    await waitForDisplay(context, desktop);
    await scenario("fresh-second");
    await quitDesktop();
    await stopService();
    await writeCanonicalJson(evidence("result.json"), { status: "passed", first: first.commit, second: second.commit });
  }
} finally {
  try {
    await stopDesktop();
  } finally {
    try {
      await stopService();
    } finally {
      if (ownsApp && mac) await fs.rm(app, { recursive: true });
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }
}
