import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { resolve, join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import electron from "electron";
import { PNG } from "pngjs";
import WebSocket from "ws";

const serviceDir = process.env.SURF_ACE_DEMO_SERVICE;
const evidence = resolve(process.argv[2] ?? "proof-output");
assert(serviceDir && process.env.DATABASE_URL, "Set SURF_ACE_DEMO_SERVICE and DATABASE_URL for the isolated service");
await mkdir(evidence, { recursive: false });

let service;
let port = 0;
const children = new Set();
const sites = createServer((req, res) => {
  const [title, color] = req.url === "/left" ? ["Protected website", "#206c9e"] : ["Second website", "#285e45"];
  res.writeHead(200, {
    "content-type": "text/html", "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY",
  });
  res.end(`<!doctype html><title>${title}</title><style>body{background:${color};color:white;font:36px sans-serif;padding:28px}</style><h1>${title}</h1><input aria-label="Text input">`);
});
sites.listen(0, "127.0.0.1");
await once(sites, "listening");
const site = `http://127.0.0.1:${sites.address().port}`;

function child(executable, args, options, log) {
  const process = spawn(executable, args, { ...options, stdio: ["ignore", "ignore", "pipe"] });
  const stream = createWriteStream(join(evidence, log));
  process.stderr.pipe(stream);
  children.add(process);
  process.once("exit", () => children.delete(process));
  return process;
}

async function stop(child, signal = "SIGTERM") {
  if (!child || !children.has(child)) return;
  const exit = once(child, "exit");
  child.kill(signal);
  await exit;
}

async function startService(log, options = {}) {
  const { database = process.env.DATABASE_URL, witness = process.env.WITNESS_DATABASE_URL, listenPort = port } = options;
  const server = child(process.execPath, ["dist/server.js"], {
    cwd: serviceDir, env: {
      ...process.env, DATABASE_URL: database, WITNESS_DATABASE_URL: witness, HOST: "127.0.0.1", PORT: String(listenPort),
    },
  }, log);
  const lines = createInterface({ input: server.stderr });
  for await (const line of lines) {
    if (!line.startsWith("{")) continue;
    const message = JSON.parse(line);
    if (message.type === "listening") {
      return { server, port: message.port };
    }
  }
  throw new Error("Service did not enter its listen state. See " + log);
}

function desktop(state, log, hint = url(port), move) {
  const flags = process.env.SURF_ACE_DEMO_PROOF_UNSANDBOXED === "1" ? ["--no-sandbox", "--disable-gpu"] : [];
  if (move) flags.push(`--move-to=${move}`);
  return child(electron, [...flags, "."], {
    env: {
      ...process.env, SURF_ACE_DEMO_STATE: join(evidence, state), SURF_ACE_DEMO_URL: hint,
      LD_PRELOAD: process.env.SURF_ACE_DEMO_PROOF_WRITE_GATE_LIBRARY ?? process.env.LD_PRELOAD,
    },
  }, log);
}

function url(port) {
  return `ws://127.0.0.1:${port}/ws`;
}

function exchange(socket, type, fields = {}) {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const finish = () => {
      socket.removeListener("message", reply);
      socket.removeListener("close", closed);
    };
    function reply(data) {
      const result = JSON.parse(data.toString());
      if (result.id !== id) return;
      finish();
      resolve(result);
    }
    function closed() {
      finish();
      reject(new Error("Socket closed before reply"));
    }
    socket.on("message", reply);
    socket.once("close", closed);
    socket.send(JSON.stringify({ v: 1, id, type, ...fields }));
  });
}

async function agent(controllerId, servicePort = port) {
  const socket = new WebSocket(url(servicePort));
  await once(socket, "open");
  const welcome = await exchange(socket, "hello", { role: "agent", controllerId });
  assert.equal(welcome.type, "welcome");
  return {
    close: () => socket.terminate(),
    list: () => exchange(socket, "list"),
    invoke: (target, action, args = {}, requestId = randomUUID()) =>
      exchange(socket, "invoke", { controllerId, requestId, target, action, args }),
    status: (target, requestId) => exchange(socket, "status", { controllerId, requestId, target }),
  };
}

async function waitFor(read, predicate) {
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    await pause(40);
  }
}

async function receipt(agent, target, result) {
  if (result.state !== "pending") return result;
  return waitFor(() => agent.status(target, result.requestId), (value) =>
    value.state !== "pending" && value.state !== "not_committed");
}

async function mutate(agent, target, action, args, requestId) {
  return receipt(agent, target, await agent.invoke(target, action, args, requestId));
}

function target(directory, window, pane = window.panes[0]) {
  return {
    fleetId: directory.fleetId, installationId: window.installationId,
    windowId: window.windowId, windowGeneration: window.windowGeneration,
    paneId: pane.paneId, paneGeneration: pane.paneGeneration,
  };
}

async function capture(agent, target, file) {
  const pending = await agent.invoke(target, "capture");
  assert.equal(pending.state, "pending", JSON.stringify(pending));
  const result = await waitFor(() => agent.status(target, pending.requestId), (result) => result.state !== "pending");
  assert.equal(result.state, "displayed", JSON.stringify(result));
  const bytes = Buffer.from(result.png, "base64");
  const png = PNG.sync.read(bytes);
  assert.equal(result.width, png.width);
  assert.equal(result.height, png.height);
  await writeFile(join(evidence, file), bytes);
  return { result, png };
}

function pdfFixture(fill = "0.71 0.31 0.12", title = "Readable PDF") {
  const body = `${fill} rg 0 0 612 792 re f\n1 1 1 rg BT /F1 48 Tf 72 650 Td (${title}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let data = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = data.length;
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = data.length;
  data += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) data += `${String(offset).padStart(10, "0")} 00000 n \n`;
  data += `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(data).toString("base64");
}

function color(png, x, y) {
  const index = (png.width * y + x) * 4;
  return [...png.data.subarray(index, index + 3)];
}

const agents = [];
const mdnsPort = Number(process.env.SURF_ACE_DEMO_PROOF_MDNS_PORT);
const mdns = mdnsPort ? createRequire(import.meta.resolve("bonjour-service"))("multicast-dns")({
  port: mdnsPort, interface: "127.0.0.1", bind: "224.0.0.251",
}) : undefined;
let queries = 0;
mdns?.on("query", ({ questions }) => {
  if (questions.some(({ name }) => name === "_surf-ace-demo._tcp.local")) queries++;
});

function advertise(name, fleetId, servicePort) {
  const type = "_surf-ace-demo._tcp.local";
  const instance = `${name}.${type}`;
  const host = `${name}.local`;
  const reply = () => mdns.respond([
    { name: type, type: "PTR", ttl: 120, data: instance },
    { name: instance, type: "SRV", ttl: 120, data: { port: servicePort, target: host } },
    { name: instance, type: "TXT", ttl: 120, data: [Buffer.from(`fleetId=${fleetId}`)] },
    { name: host, type: "A", ttl: 120, data: "127.0.0.1" },
  ]);
  mdns.on("query", reply);
  reply();
}

try {
  ({ server: service, port } = await startService("service.log"));
  const left = desktop("installation-a", "desktop-a.log");
  const right = desktop("installation-b", "desktop-b.log");
  let a = await agent("component-agent-a");
  let b = await agent("component-agent-b");
  agents.push(a, b);
  const joined = await waitFor(a.list, (result) => result.windows?.filter((window) => window.online).length === 2);
  const addresses = joined.windows.map((window) => target(joined, window));
  assert.notEqual(addresses[0].installationId, addresses[1].installationId);
  assert.equal(new Set(addresses.flatMap((item) => [item.windowId, item.paneId])).size, 4);
  const backups = await Promise.all(["installation-a", "installation-b"].map((name) =>
    readFile(join(evidence, name, "state.json"))));
  assert.equal(queries, 0, "A working deployment hint must avoid Bonjour browsing");
  console.log("Two independently enrolled Electron instances");

  await capture(a, addresses[0], "blank.png");
  const mutations = await Promise.all([mutate(a, addresses[0], "open"), mutate(b, addresses[1], "split")]);
  assert(mutations.every(({ state }) => state === "committed"), JSON.stringify(mutations));
  const expanded = await waitFor(a.list, (result) => result.windows?.length === 3 &&
    result.windows.reduce((total, window) => total + window.panes.length, 0) === 4);
  console.log("A native window opened and a second instance split its pane");

  const result = await Promise.all([
    mutate(a, addresses[0], "show", { kind: "url", url: site + "/left" }),
    mutate(b, addresses[1], "show", { kind: "pdf", data: pdfFixture() }),
  ]);
  assert(result.every(({ entryId }) => entryId), JSON.stringify(result));
  await waitFor(() => a.status(addresses[0], result[0].requestId), (value) =>
    ["displayed", "failed"].includes(value.state));
  await waitFor(() => b.status(addresses[1], result[1].requestId), (value) =>
    ["displayed", "failed"].includes(value.state));
  const website = await capture(a, addresses[0], "protected-site.png");
  assert.deepEqual(color(website.png, 10, 10), [32, 108, 158]);
  const document = await capture(b, addresses[1], "readable-pdf.png");
  const pdfColor = color(document.png, Math.floor(document.png.width / 2), Math.floor(document.png.height / 2));
  assert(pdfColor[0] > 165 && pdfColor[1] < 95 && pdfColor[2] < 60, "Expected the rendered PDF page");
  console.log("Top-level framing-protected website and real PDF captured with matching PNG geometry");

  const shows = await Promise.all([
    mutate(a, addresses[0], "show", { kind: "url", url: site + "/left" }),
    mutate(b, addresses[0], "show", { kind: "url", url: site + "/right" }),
  ]);
  assert(shows.every(({ entryId }) => entryId));
  const history = await a.invoke(addresses[0], "inspect");
  assert.equal(history.history.length, 3);
  for (const show of shows) assert(history.history.some((entry) => entry.entryId === show.entryId));
  console.log("Both concurrent controllers committed to the same ordered history");

  const requestId = randomUUID();
  const attempt = a.invoke(addresses[0], "show", { kind: "url", url: site + "/right" }, requestId).catch(() => null);
  await stop(service, "SIGKILL");
  await attempt;
  a.close();
  b.close();
  ({ server: service, port } = await startService("service-restarted.log"));
  a = await agent("component-agent-a");
  b = await agent("component-agent-b");
  agents.push(a, b);
  await waitFor(a.list, (result) => result.windows?.length === 3 && result.windows.every((window) => window.online));
  let receipt = await a.status(addresses[0], requestId);
  if (receipt.state === "not_committed") {
    receipt = await mutate(a, addresses[0], "show", { kind: "url", url: site + "/right" }, requestId);
  }
  assert(receipt.entryId, JSON.stringify(receipt));
  const duplicate = await mutate(a, addresses[0], "show", { kind: "url", url: site + "/left" }, requestId);
  assert.equal(duplicate.entryId, receipt.entryId);
  console.log("Service restart reconciled one identified request without appending a second edit");

  // Both branches may enroll first. Restart the process whose own trace
  // shows the installation routed above.
  const trace = await readFile(join(evidence, "desktop-a.log"), "utf8");
  const first = trace.includes(`"installationId":"${addresses[0].installationId}"`);
  await stop(first ? left : right, "SIGKILL");
  await waitFor(a.list, (result) => result.windows.some((window) =>
    window.installationId === addresses[0].installationId && !window.online));
  const restoredState = first ? "installation-a" : "installation-b";
  const restoredProcess = desktop(restoredState, "desktop-restored.log");
  const restored = await waitFor(a.list, (result) => result.windows?.length === 3 && result.windows.every((window) => window.online));
  assert.deepEqual(restored.windows.map((window) => target(restored, window)), expanded.windows.map((window) => target(expanded, window)));
  const restoredHistory = await a.invoke(addresses[0], "inspect");
  assert.equal(restoredHistory.state, "committed", JSON.stringify(restoredHistory));
  assert.equal(restoredHistory.history.length, 4);
  assert.equal(restoredHistory.history.filter((entry) => entry.entryId === receipt.entryId).length, 1);
  assert.equal((await a.status(addresses[0], requestId)).entryId, receipt.entryId);
  await waitFor(() => a.status(addresses[0], requestId), (value) => ["displayed", "failed"].includes(value.state));
  const restoredPixels = await capture(a, addresses[0], "restored.png");
  assert.equal(restoredPixels.result.entryId, receipt.entryId);
  assert.deepEqual(color(restoredPixels.png, 10, 10), [40, 94, 69]);
  console.log("Electron process restart restored IDs, history, receipt, and pixels");

  const secondWindow = expanded.windows.find((window) => window.panes.length === 2);
  const sibling = target(expanded, secondWindow, secondWindow.panes[1]);
  const removedLabel = secondWindow.panes[1].paneLabel;
  assert.equal((await mutate(a, sibling, "close")).state, "committed");
  await waitFor(a.list, (result) => result.windows.every((window) => window.panes.every((pane) => pane.paneId !== sibling.paneId)));
  assert.equal((await mutate(b, addresses[1], "split")).state, "committed");
  await waitFor(b.list, (result) => result.windows.some((window) => window.panes.some((pane) =>
    pane.paneLabel === removedLabel && pane.paneId !== sibling.paneId)));
  assert.equal((await a.invoke(sibling, "inspect")).code, "stale_target");
  const ownerLog = (await readFile(join(evidence, "desktop-a.log"), "utf8"))
    .includes(`"installationId":"${sibling.installationId}"`) ? "desktop-a.log" : "desktop-b.log";
  const events = await waitFor(async () => {
    const text = await readFile(join(evidence, ownerLog), "utf8");
    return text.split("\n").slice(0, -1).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  }, (events) => events.some((event) => event.type === "badgeTrace" && event.windows.some((window) =>
    window.panes.some((pane) => pane.paneLabel === removedLabel && pane.paneId !== sibling.paneId))));
  const release = events.findIndex((event) => event.type === "wireTrace" && event.direction === "sent" &&
    event.message.type === "announce" && event.message.releases.some(({ ref }) => {
      const prior = events.find((row) => row.type === "badgeTrace" && row.windows.some((window) =>
        window.panes.some((pane) => pane.paneId === sibling.paneId && pane.ref === ref)));
      return !!prior;
    }));
  assert(release >= 0, "Missing actual release announcement");
  const announcement = events[release];
  const withdraw = events.slice(0, release).findLast((event) => event.type === "badgeTrace" &&
    event.fleetId === announcement.fleetId && event.revision === announcement.message.revision);
  assert(withdraw && withdraw.windows.every((window) => window.panes.every((pane) => pane.paneId !== sibling.paneId)),
    "A committed badge withdrawal must precede the release announcement");
  const reused = (event) => event.windows.some((window) => window.panes.some((pane) =>
    pane.paneLabel === removedLabel && pane.paneId !== sibling.paneId));
  const assignment = events.findIndex((event) => event.type === "wireTrace" && event.direction === "received" &&
    event.message.type === "assign" && reused(event.message));
  const paint = events.findIndex((event) => event.type === "badgeTrace" && reused(event));
  assert(release < assignment && assignment < paint, "The assignment must arrive before the reused badge is painted");
  console.log("Closed pane withdrew its badge and the reused number rejected an old target");

  const writeGate = process.env.SURF_ACE_DEMO_PROOF_WRITE_GATE;
  if (writeGate) {
    const previous = await a.invoke(addresses[0], "inspect");
    const siblingWindow = expanded.windows.find((window) =>
      window.installationId === addresses[0].installationId && window.windowId !== addresses[0].windowId);
    const otherPane = target(expanded, siblingWindow);
    const writeId = randomUUID();
    await writeFile(join(writeGate, "armed"), join(evidence, restoredState, "installation.json"));
    const show = await a.invoke(addresses[0], "show", { kind: "url", url: site + "/left" }, writeId);
    assert.equal(show.state, "pending");
    await waitFor(() => stat(join(writeGate, "reached")).then(() => true, () => false), Boolean);

    let absentResolved = false;
    const absent = a.status(addresses[0], randomUUID()).then((result) => {
      absentResolved = true;
      return result;
    });
    const captureId = randomUUID();
    const [prior, latest, pendingShow, pendingCapture] = await Promise.all([
      a.status(addresses[0], requestId),
      b.invoke(addresses[0], "inspect"),
      a.status(addresses[0], writeId),
      b.invoke(otherPane, "capture", {}, captureId),
    ]);
    assert.equal(prior.entryId, receipt.entryId);
    assert.deepEqual(latest.history, previous.history);
    assert.equal(latest.entryId, previous.entryId);
    assert.equal(latest.state, "committed");
    assert.equal(pendingShow.state, "pending");
    assert.equal(pendingCapture.state, "pending");
    assert.equal(pendingCapture.requestId, captureId);
    assert.equal(pendingCapture.controllerId, "component-agent-b");
    assert.equal((await b.status(otherPane, captureId)).state, "pending");
    assert.equal(absentResolved, false, "Unknown receipt reconciliation must stay ordered");
    await writeFile(join(writeGate, "release"), "1");
    assert.equal((await absent).state, "not_committed");

    const committed = await waitFor(() => a.status(addresses[0], writeId), (result) => result.state !== "pending");
    assert(committed.entryId && committed.entryId !== previous.entryId);
    const captured = await waitFor(() => b.status(otherPane, captureId), (result) => result.state !== "pending");
    assert.equal(captured.state, "displayed");
    assert.equal(captured.entryId, null);
    PNG.sync.read(Buffer.from(captured.png, "base64"));
    console.log("Held commit: known status, inspect and capture handoff returned while unknown status stayed ordered");
  }

  if (process.env.SURF_ACE_DEMO_CLI) {
    const exec = promisify(execFile);
    const cli = async (...args) => {
      const processResult = await exec(process.env.SURF_ACE_DEMO_CLI, args, {
        env: { ...process.env, SURF_ACE_DEMO_URL: url(port), SURF_ACE_DEMO_STATE: join(evidence, "controller") },
      });
      const result = JSON.parse(processResult.stdout);
      await writeFile(join(evidence, "cli-results.jsonl"), JSON.stringify({ args, result }) + "\n", { flag: "a" });
      return result;
    };
    const window = expanded.windows.find((window) => window.windowId === addresses[0].windowId);
    const label = `${window.windowLabel}${window.panes[0].paneLabel}`;
    const colors = [
      ["0.71 0.31 0.12", [181, 79, 31]], ["0.33 0.22 0.62", [84, 56, 158]],
      ["0.13 0.51 0.41", [33, 130, 105]], ["0.64 0.22 0.24", [163, 56, 61]],
    ];
    for (const [index, [fill, expected]] of colors.entries()) {
      const pdf = join(evidence, `immediate-${index}.pdf`);
      const output = join(evidence, `immediate-${index}.png`);
      await writeFile(pdf, Buffer.from(pdfFixture(fill, `Immediate PDF ${index + 1}`), "base64"));
      const show = await cli("show", label, "--pdf", pdf);
      const capture = await cli("capture", label, "--out", output);
      const done = capture.state === "pending" ?
        await waitFor(() => cli("status", capture.requestId), (result) => result.state !== "pending") : capture;
      assert.equal(done.state, "displayed", JSON.stringify(done));
      if (show.entryId) assert.equal(done.entryId, show.entryId);
      const pixels = PNG.sync.read(await readFile(output));
      const painted = color(pixels, Math.floor(pixels.width / 2), Math.floor(pixels.height / 2));
      assert(painted.every((value, channel) => Math.abs(value - expected[channel]) <= 3),
        `Capture ${index + 1} did not contain its PDF page: ${painted}`);
    }
    console.log("Four immediate public CLI captures contained their own PDF page pixels");
  }

  const alternateDatabase = process.env.SURF_ACE_DEMO_PROOF_OTHER_DB;
  if (alternateDatabase) {
    const alternate = await startService("other-service.log", {
      database: alternateDatabase, witness: process.env.SURF_ACE_DEMO_PROOF_OTHER_WITNESS, listenPort: 0,
    });
    const otherAgent = await agent("other-fleet", alternate.port);
    agents.push(otherAgent);
    await stop(service, "SIGKILL");
    await stop(restoredProcess, "SIGKILL");
    await writeFile(join(evidence, restoredState, "state.json"), backups[first ? 0 : 1]);
    desktop(restoredState, "desktop-rollback.log", url(alternate.port));
    const rollback = await waitFor(() => readFile(join(evidence, "desktop-rollback.log"), "utf8").catch(() => ""),
      (text) => text.includes("Fleet candidate does not match the saved fleet"));
    assert(rollback.includes(`"installationId":"${addresses[0].installationId}"`));
    assert(rollback.includes(`"paneId":"${addresses[0].paneId}"`));
    assert.equal((await otherAgent.list()).windows.length, 0);

    ({ server: service, port } = await startService("service-after-rollback.log"));
    const after = await agent("rollback-check");
    agents.push(after);
    await waitFor(after.list, (result) => result.windows.some((window) =>
      window.installationId === addresses[0].installationId && window.online));
    const history = await after.invoke(addresses[0], "inspect");
    assert(history.history.some((entry) => entry.entryId === receipt.entryId));

    const copy = join(evidence, "portable-copy");
    await mkdir(copy);
    for (const name of ["state.json", "installation.json", "assets"]) {
      await cp(join(evidence, restoredState, name), join(copy, name), { recursive: true });
    }
    const copiedProcess = desktop("portable-copy", "desktop-copy.log");
    const enrolled = await waitFor(after.list, (result) =>
      new Set(result.windows.filter((window) => window.online).map((window) => window.installationId)).size === 3);
    const copied = enrolled.windows.find((window) =>
      !addresses.some((address) => address.installationId === window.installationId));
    const copyTarget = target(enrolled, copied);
    assert.notEqual(copyTarget.paneId, addresses[0].paneId);
    const copyHistory = await after.invoke(copyTarget, "inspect");
    assert(copyHistory.history.some((entry) => entry.entryId === receipt.entryId));
    const copyLog = await readFile(join(evidence, "desktop-copy.log"), "utf8");
    assert(!copyLog.includes(`"installationId":"${addresses[0].installationId}"`));
    console.log("Portable copy enrolled separately; offline rollback preserved the original content and fleet");

    await stop(copiedProcess);
    desktop("portable-copy", "desktop-moved.log", url(port), url(alternate.port));
    const moved = await waitFor(otherAgent.list, (result) => result.windows.some((window) => window.online));
    assert.notEqual(moved.fleetId, enrolled.fleetId);
    const movedHistory = await otherAgent.invoke(target(moved, moved.windows[0]), "inspect");
    assert(movedHistory.history.some((entry) => entry.entryId === receipt.entryId));
    console.log("A deliberate move enrolled the copied content in the other fleet");

    if (mdns) {
      const unresolved = queries;
      await stop(service);
      ({ server: service, port } = await startService("service-moved.log", { listenPort: 0 }));
      const relocated = await agent("relocated-fleet");
      agents.push(relocated);
      await waitFor(() => queries, (count) => count > unresolved);
      const competitorCount = (text) => text.split("Fleet candidate does not match the saved fleet").length;
      const beforeCompetitor = competitorCount(await readFile(join(evidence, ownerLog), "utf8"));
      advertise("competing-demo", moved.fleetId, alternate.port);
      await waitFor(() => readFile(join(evidence, ownerLog), "utf8"),
        (text) => competitorCount(text) > beforeCompetitor);
      assert.equal((await otherAgent.list()).windows.length, moved.windows.length);
      advertise("original-demo", enrolled.fleetId, port);
      const rejoined = await waitFor(relocated.list, (result) =>
        addresses.every((address) => result.windows.some((window) =>
          window.windowId === address.windowId && window.online)));
      assert.equal(rejoined.fleetId, enrolled.fleetId);
      for (const address of addresses) {
        const window = rejoined.windows.find((window) => window.windowId === address.windowId);
        assert(window?.online && window.panes.some((pane) => pane.paneId === address.paneId));
      }
      console.log("Failed direct locations triggered loopback Bonjour; desktops refused the competitor and rejoined their moved fleet");
    }
  }
} finally {
  for (const agent of agents) agent.close();
  await Promise.all([...children].map((process) => stop(process)));
  sites.close();
  mdns?.destroy();
}
