#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { capture, parseArgs, run, sha256, unpackElectronArchive, writeCanonicalJson } from "./release-lib.mjs";
import pixels from "./png-pixel-evidence.cjs";
import { verifyClientAppIdentity } from "./smoke-lib.mjs";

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
    commit: candidate.commit,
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

async function waitForDisplays(context) {
  const waiting = (async () => {
    while (!context.finished) {
      const directory = await cliJson(context, ["list"]);
      const online = directory.windows.filter(({ online, panes }) => online && panes.length);
      if (new Set(online.map(({ installationId }) => installationId)).size === desktops.length) {
        for (const desktop of desktops) {
          const identity = await verifyClientAppIdentity(desktop.diagnosticLog, context);
          await writeCanonicalJson(evidence(`${desktop.label}-app-identity.json`), identity);
          await recordDisplayProcesses(desktop.pid, desktop.label);
        }
        return directory;
      }
      await delay(200);
    }
  })();
  return Promise.race([
    waiting,
    ...desktops.map((desktop) => desktop.exited.then((status) => {
      throw new Error(`desktop ${desktop.label} exited before joining: ${JSON.stringify(status)}`);
    })),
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

async function arrangeFreshLinuxDisplays() {
  if (mac || desktops.length < 2) return;
  const size = await capture("xdotool", ["getdisplaygeometry"]);
  const [width, height] = size.split(/\s+/).map(Number);
  const tile = Math.floor(width / desktops.length);
  for (const [index, desktop] of desktops.entries()) {
    const windows = await capture("xdotool", ["search", "--all", "--onlyvisible", "--pid", String(desktop.pid), "--name", "Surf Ace"]);
    const [window] = windows.split("\n");
    await run("xdotool", ["windowmove", window, String(index * tile), "0", "windowsize", window, String(tile), String(height)]);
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
  "second-manifest", "second-commit", "scenario", "server-manifest", "annotation-checkpoints",
]);
const mac = process.platform === "darwin";
const uiDriver = process.env.SURF_ACE_QUALIFICATION_UI;
const withAnnotations = Boolean(args["annotation-checkpoints"] || uiDriver);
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
  assert.ok(args["second-commit"], "upgrade requires a second commit");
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

const scratch = await fs.mkdtemp(path.join(process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? "/tmp", "surf-ace-upgrade-"));
const app = mac ? "/Applications/Surf Ace.app" : path.join(scratch, "Surf Ace");
const state = path.join(scratch, "state");
const freshState = path.join(scratch, "fresh-state");
let ownsApp = false;
let service;
let desktops = [];
let context;

async function stopDesktops(requireClean = false) {
  if (context) context.finished = true;
  const stopping = desktops;
  desktops = [];
  const results = await Promise.all(stopping.map(async (desktop) => ({
    label: desktop.label,
    status: await desktop.stop(),
  })));
  for (const { label, status } of results) {
    await writeCanonicalJson(evidence(`${label}-desktop-exit.json`), status);
    if (requireClean) assert.deepEqual(status, { code: 0, signal: null }, "app must quit cleanly");
  }
}

async function stopService() {
  if (!service) return;
  const process = service;
  service = undefined;
  const status = await process.stop();
  await writeCanonicalJson(evidence(`${process.phase}-service-exit.json`), status);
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

async function launchDesktops(packages, home, phase, url, count) {
  const env = { ...process.env, HOME: home, SURF_ACE_URL: url };
  // Display and CLI processes do not need PostgreSQL credentials.
  for (const key of ["DATABASE_URL", "WITNESS_DATABASE_URL", "SURF_ACE_FRESH_DATABASE_URL", "SURF_ACE_FRESH_WITNESS_DATABASE_URL"]) delete env[key];

  const executable = path.join(app, mac ? "Contents/MacOS/Surf Ace" : "surf-ace");
  const profiles = Array.from({ length: count }, (_, index) => path.join(home, `display-${index + 1}`));
  context = {
    cli: packages.cli, skill: packages.skill, env, phase, profiles, version: packages.version, commit: packages.commit,
    cliState: path.join(home, "cli"), profile: profiles[0], serviceUrl: url,
  };
  for (const [index, profile] of profiles.entries()) {
    await fs.mkdir(profile, { recursive: true });
    const label = `${phase}-display-${index + 1}`;
    const diagnosticLog = evidence(`${label}-app-diagnostics.log`);
    const launchArgs = [`--user-data-dir=${profile}`];
    if (!mac) {
      launchArgs.push("--disable-dev-shm-usage");
      if (uiDriver) {
        launchArgs.push("--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0");
      }
    }
    const process = await start(executable, launchArgs, {
      ...env, SURF_ACE_CLIENT_DIAGNOSTIC_LOG: diagnosticLog,
    }, evidence(`${label}.log`));
    desktops.push({ ...process, label, diagnosticLog });
  }
}

async function verifyServiceBuild(packages, listening) {
  const connection = new WebSocket(`ws://127.0.0.1:${listening.port}/ws`);
  const id = randomUUID();
  try {
    const welcome = await new Promise((resolve, reject) => {
      connection.addEventListener("error", () => reject(new Error("service identity probe failed")), { once: true });
      connection.addEventListener("close", () => reject(new Error("service closed before welcome")), { once: true });
      connection.addEventListener("open", () => {
        connection.send(JSON.stringify({
          v: 1, type: "hello", id, role: "agent",
          controllerId: randomUUID(), fleetId: listening.fleetId,
          build: { version: packages.version, commit: packages.commit, platform: process.platform },
          capabilities: { actions: [], contentKinds: [], annotations: [], binaryParts: true },
        }));
      }, { once: true });
      connection.addEventListener("message", ({ data }) => {
        try {
          resolve(JSON.parse(data));
        } catch (error) {
          reject(error);
        }
      }, { once: true });
    });
    assert.equal(welcome.type, "welcome", JSON.stringify(welcome));
    assert.equal(welcome.id, id);
    assert.equal(welcome.fleetId, listening.fleetId);
    assert.equal(welcome.build?.commit, packages.commit, "running service source commit");
    assert.equal(welcome.build?.version, packages.version, "running service version");
    return welcome.build;
  } finally {
    connection.close();
  }
}

async function launchService(packages, phase, port, fresh = false) {
  const env = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    DATABASE_URL: fresh ? process.env.SURF_ACE_FRESH_DATABASE_URL : process.env.DATABASE_URL,
    WITNESS_DATABASE_URL: fresh ? process.env.SURF_ACE_FRESH_WITNESS_DATABASE_URL : process.env.WITNESS_DATABASE_URL,
  };
  const launched = await start(packages.server, [], env, evidence(`${phase}-service.log`),
    ({ type, fleetId, port: actualPort }) => type === "listening" && fleetId && Number.isInteger(actualPort));
  service = { ...launched, phase };
  const listening = await launched.listening;
  const build = await verifyServiceBuild(packages, listening);
  await writeCanonicalJson(evidence(`${phase}-service-listening.json`), { ...listening, build });
  return listening;
}

async function scenario(phase) {
  const file = evidence(`${phase}-context.json`);
  const { cli, skill, cliState, profile, profiles, serviceUrl } = context;
  const checkpoints = args["annotation-checkpoints"];
  await writeCanonicalJson(file, {
    app, cli, skill, cliState, profile, profiles, serviceUrl,
    displays: profiles.length,
    profilePids: desktops.map(({ pid }) => pid),
    evidenceDir: evidenceRoot,
    baseline: evidence("seed/baseline.json"),
    annotationMode: withAnnotations ? "checkpoints" : "unattended",
    ...(uiDriver ? { uiDriver } : {}),
    ...(checkpoints ? { annotationCheckpoints: path.resolve(checkpoints) } : {}),
  });
  const driver = path.resolve(args.scenario ?? "scripts/qualification/outbound/packaged.mjs");
  const child = spawn(process.execPath, [driver, phase, file], { env: context.env, stdio: "inherit" });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`scenario ${phase} failed: ${signal ?? code}`));
    });
  });
  if (withAnnotations && ["seed-first", "save-first-offline", "observe-upgrade-offline"].includes(phase)) {
    const transcript = await fs.readFile(evidence(`outbound-${phase}/transcript.jsonl`), "utf8");
    const rows = transcript.trim().split("\n").map((line) => JSON.parse(line));
    const observations = rows.filter((row) => row.type === "uiObservation" && row.phase === phase);
    assert.equal(observations.length, 1, `${phase} must record an actual drawing observation`);
    const screenshot = observations[0].observation.screenshot;
    const savedPath = evidence(`outbound-${phase}/drawing-observation${path.extname(screenshot)}`);
    if (path.resolve(screenshot) !== savedPath) await fs.copyFile(screenshot, savedPath);
    await writeCanonicalJson(evidence(`outbound-${phase}/drawing-observation.json`), {
      ...observations[0].observation,
      screenshot: path.relative(evidenceRoot, savedPath),
      screenshotSha256: await sha256(savedPath),
    });
  }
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

async function verifyPostUpgradeEdit(saved) {
  const window = saved.windows.find(({ panes }) => panes.some(({ history }) => history.length));
  const pane = window.panes.find(({ history }) => history.length);
  const address = `${window.windowLabel}${pane.paneLabel}`;
  const file = evidence("post-upgrade.html");
  await fs.writeFile(file, '<main style="position:fixed;inset:0;background:#246bce">Surf Ace post-upgrade edit</main>');
  const show = await complete(context, await cliJson(context, ["show", address, "--html", file]), ["loaded", "displayed"]);
  const history = await cliJson(context, ["history", address]);
  assert.notEqual(show.entryId, pane.entryId);
  assert.deepEqual(history.history.slice(0, -1), pane.history);
  assert.equal(history.history.at(-1).entryId, show.entryId);
  const image = evidence("post-upgrade-edit.png");
  const capture = await complete(context, await cliJson(context, ["capture", address, "--out", image]), ["displayed"]);
  assert.equal(capture.entryId, show.entryId);
  const pixelsObserved = pixels.inspectScreenshotPixels((await fs.readFile(image)).toString("base64"), ["246bce"]);
  await writeCanonicalJson(evidence("post-upgrade-edit.json"), { address, show, history, capture, pixels: pixelsObserved });
}

async function verifyMacCaptureReplacement(saved) {
  const fixtureDirectory = new URL("../qualification/outbound/", import.meta.url);
  const fixture = new URL("macos-pdf-regression.base64", fixtureDirectory);
  const pdf = evidence("mac-pdf-source.pdf");
  await fs.writeFile(pdf, Buffer.from(await fs.readFile(fixture, "utf8"), "base64"));
  const ocr = fileURLToPath(new URL("read-capture-text.swift", fixtureDirectory));
  const window = saved.windows.find(({ panes }) => panes.some(({ history }) => history.length));
  const pane = window.panes.find(({ history }) => history.length);
  const address = `${window.windowLabel}${pane.paneLabel}`;
  const pdfLabel = "Surf Ace r17 PDF";
  const replacementLabel = "Surf Ace replacement page";

  async function checkCapture(stage, image, initial, entryId, expectedColors) {
    await writeCanonicalJson(evidence(`${stage}-initial.json`), { address, entryId, initial });
    const receipt = await complete(context, initial, ["displayed"]);
    await writeCanonicalJson(evidence(`${stage}-capture.json`), receipt);
    assert.equal(receipt.requestId, initial.requestId, `${stage} original capture request`);
    assert.equal(receipt.entryId, entryId, `${stage} captured entry`);
    assert.ok(receipt.presentationRevision > 0, `${stage} presentation revision`);
    const proof = pixels.inspectScreenshotPixels((await fs.readFile(image)).toString("base64"), expectedColors);
    assert.equal(proof.width, receipt.width, `${stage} PNG width`);
    assert.equal(proof.height, receipt.height, `${stage} PNG height`);
    const text = (await capture("swift", [ocr, image])).replace(/\s+/g, " ").trim();
    await writeCanonicalJson(evidence(`${stage}-pixels.json`), { ...proof, text });
    return { receipt, proof, text };
  }

  const pdfShow = await complete(context, await cliJson(context, ["show", address, "--pdf", pdf]), ["loaded", "displayed"]);
  const pdfImage = evidence("mac-pdf-source.png");
  const original = await checkCapture("mac-pdf-source", pdfImage,
    await cliJson(context, ["capture", address, "--out", pdfImage]), pdfShow.entryId, []);
  assert.ok(original.text.includes(pdfLabel), `PDF text is not readable in the capture: ${original.text}`);

  const html = evidence("mac-pdf-replacement.html");
  await fs.writeFile(html, '<main style="position:fixed;inset:0;background:#246bce;color:white;display:grid;place-items:center;font:bold 36px sans-serif">Surf Ace replacement page</main>');
  const replacementImage = evidence("mac-pdf-replacement.png");
  const replacement = await cliJson(context, ["show", address, "--html", html]);
  assert.ok(replacement.requestId, "replacement request ID");
  const committedStates = ["committed", "loading", "loaded", "displayed"];
  const replacementStatuses = [];
  let replacementEntry = replacement;
  while (!committedStates.includes(replacementEntry.state) ||
      !replacementEntry.entryId || replacementEntry.entryId === pdfShow.entryId) {
    assert.ok(replacementEntry.state === "pending" || committedStates.includes(replacementEntry.state),
      JSON.stringify(replacementEntry));
    replacementEntry = await cliJson(context, ["status", replacement.requestId]);
    assert.equal(replacementEntry.requestId, replacement.requestId, "original replacement request");
    replacementStatuses.push(replacementEntry);
  }
  // Capture the committed entry before waiting for its paint.
  const firstCapture = await cliJson(context, ["capture", address, "--out", replacementImage]);
  await writeCanonicalJson(evidence("mac-pdf-first-request.json"), { address, initial: firstCapture });
  await writeCanonicalJson(evidence("mac-pdf-shows.json"), {
    pdfShow, replacement, replacementStatuses, replacementEntry, pdfSha256: await sha256(pdf),
  });
  const observed = await checkCapture("mac-pdf-replacement", replacementImage,
    firstCapture, replacementEntry.entryId, ["246bce"]);
  assert.notEqual(observed.proof.sha256, original.proof.sha256, "replacement pixels must change");
  assert.ok(observed.text.includes(replacementLabel), `replacement text is not readable: ${observed.text}`);
  assert.ok(!observed.text.includes(pdfLabel), `replaced PDF remains visible: ${observed.text}`);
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
    const directory = await waitForDisplays(context);
    const window = directory.windows.find(({ online, panes }) => online && panes.length);
    const address = `${window.windowLabel}${window.panes[0].paneLabel}`;
    const before = await snapshot(context, directory);
    const urlShow = await complete(context, await cliJson(context, ["show", address, targetUrl]), ["loaded", "displayed"]);
    const html = evidence("authored.html");
    await fs.writeFile(html, '<main style="background:#d93636;color:white">Surf Ace authored content</main>');
    const authored = await complete(context, await cliJson(context, ["show", address, "--html", html]), ["loaded", "displayed"]);
    assert.notEqual(authored.entryId, urlShow.entryId, "distinct shows must have distinct entries");
    await complete(context, await cliJson(context, ["history", address, "back"]), ["committed", "displayed"]);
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
  await launchDesktops(firstPackages, state, "first", url, second ? 2 : 1);
  if (!second) {
    await packagedSmoke(firstPackages);
    await stopDesktops(true);
    await stopService();
  } else {
    const secondPackages = await unpackCandidate(second, path.join(scratch, "second"), mac);
    await waitForDisplays(context);
    await arrangeFreshLinuxDisplays();
    await scenario("seed-first");
    const baseline = JSON.parse(await fs.readFile(evidence("seed/baseline.json"), "utf8"));
    assert.equal(baseline.fleetId, listening.fleetId, "scenario seed fleet");
    assert.ok(baseline.windows.length >= 2 && Object.keys(baseline.views).length >= 2, "scenario must record both displays");
    const expected = await snapshot(context, await cliJson(context, ["list"]));
    assert.equal(expected.fleetId, listening.fleetId);
    assert.ok(expected.windows.some(({ panes }) => panes.some(({ history }) => history.length > 0)),
      "seed-first must establish persisted content");
    await writeCanonicalJson(evidence("first-state.json"), expected);
    await captureSavedEntries(context, expected);
    await stopService();
    if (withAnnotations) await scenario("save-first-offline");
    await stopDesktops(true);

    await install(secondPackages);
    await launchDesktops(secondPackages, state, "upgrade", url, 2);
    if (withAnnotations) await scenario("observe-upgrade-offline");
    const upgraded = await launchService(secondPackages, "upgrade", listening.port);
    assert.equal(upgraded.fleetId, listening.fleetId);
    const actual = await snapshot(context, await waitForDisplays(context));
    await writeCanonicalJson(evidence("upgrade-state.json"), actual);
    assert.deepEqual(actual, expected, "upgraded fleet addresses, topology and readable work");
    await captureSavedEntries(context, actual);
    await scenario("verify-upgrade");
    const observation = JSON.parse(await fs.readFile(evidence("outbound-verify-upgrade/observation.json"), "utf8"));
    for (const field of ["fleetId", "windows", "views"]) {
      assert.deepEqual(observation[field], baseline[field], `shared scenario ${field} before the first B edit`);
    }
    await verifyPostUpgradeEdit(actual);
    if (mac) await verifyMacCaptureReplacement(actual);
    await stopDesktops(true);
    await stopService();

    await install(secondPackages);
    const fresh = await launchService(secondPackages, "fresh-second", 0, true);
    assert.notEqual(fresh.fleetId, listening.fleetId, "fresh candidate must start its own fleet");
    await launchDesktops(secondPackages, freshState, "fresh-second", `ws://127.0.0.1:${fresh.port}/ws`, 2);
    await waitForDisplays(context);
    await arrangeFreshLinuxDisplays();
    await scenario("fresh-second");
    const clean = JSON.parse(await fs.readFile(evidence("outbound-fresh-second/fresh.json"), "utf8"));
    assert.equal(clean.fleetId, fresh.fleetId, "fresh B evidence must come from its new fleet");
    assert.equal(new Set(clean.windows.map(({ installationId }) => installationId)).size, 2);
    await stopDesktops(true);
    await stopService();
    await writeCanonicalJson(evidence("result.json"), {
      status: "passed", first: first.commit, second: second.commit, displays: 2,
      annotation: withAnnotations ? "observed" : "unrun",
    });
  }
} finally {
  try {
    await stopDesktops();
  } finally {
    try {
      await stopService();
    } finally {
      if (ownsApp && mac) await fs.rm(app, { recursive: true });
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }
}
