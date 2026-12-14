import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { resolve, join } from "node:path";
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

async function startService(log) {
  service = child(process.execPath, ["dist/server.js"], {
    cwd: serviceDir, env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) },
  }, log);
  const lines = createInterface({ input: service.stderr });
  for await (const line of lines) {
    if (!line.startsWith("{")) continue;
    const message = JSON.parse(line);
    if (message.type === "listening") {
      port = message.port;
      return;
    }
  }
  throw new Error("Service did not enter its listen state. See " + log);
}

function desktop(state, log) {
  const flags = process.env.SURF_ACE_DEMO_PROOF_UNSANDBOXED === "1" ? ["--no-sandbox"] : [];
  return child(electron, [...flags, "."], {
    env: { ...process.env, SURF_ACE_DEMO_STATE: join(evidence, state), SURF_ACE_DEMO_URL: `ws://127.0.0.1:${port}/ws` },
  }, log);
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

async function agent(controllerId) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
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

function pdfFixture() {
  const body = "0.71 0.31 0.12 rg 0 0 612 792 re f\n1 1 1 rg BT /F1 48 Tf 72 650 Td (Readable PDF) Tj ET";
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
try {
  await startService("service.log");
  const left = desktop("installation-a", "desktop-a.log");
  const right = desktop("installation-b", "desktop-b.log");
  let a = await agent("component-agent-a");
  let b = await agent("component-agent-b");
  agents.push(a, b);
  const joined = await waitFor(a.list, (result) => result.windows?.filter((window) => window.online).length === 2);
  const addresses = joined.windows.map((window) => target(joined, window));
  assert.notEqual(addresses[0].installationId, addresses[1].installationId);
  assert.equal(new Set(addresses.flatMap((item) => [item.windowId, item.paneId])).size, 4);
  console.log("Two independently enrolled Electron instances");

  await capture(a, addresses[0], "blank.png");
  const mutations = await Promise.all([a.invoke(addresses[0], "open"), b.invoke(addresses[1], "split")]);
  assert(mutations.every(({ state }) => state === "committed"), JSON.stringify(mutations));
  const expanded = await waitFor(a.list, (result) => result.windows?.length === 3 &&
    result.windows.reduce((total, window) => total + window.panes.length, 0) === 4);
  console.log("A native window opened and a second instance split its pane");

  const result = await Promise.all([
    a.invoke(addresses[0], "show", { kind: "url", url: site + "/left" }),
    b.invoke(addresses[1], "show", { kind: "pdf", data: pdfFixture() }),
  ]);
  assert(result.every(({ state }) => state === "committed"), JSON.stringify(result));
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
    a.invoke(addresses[0], "show", { kind: "url", url: site + "/left" }),
    b.invoke(addresses[0], "show", { kind: "url", url: site + "/right" }),
  ]);
  assert(shows.every(({ state }) => state === "committed"));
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
  await startService("service-restarted.log");
  a = await agent("component-agent-a");
  b = await agent("component-agent-b");
  agents.push(a, b);
  await waitFor(a.list, (result) => result.windows?.length === 3 && result.windows.every((window) => window.online));
  let receipt = await a.status(addresses[0], requestId);
  if (receipt.state === "not_committed") {
    receipt = await a.invoke(addresses[0], "show", { kind: "url", url: site + "/right" }, requestId);
  }
  assert(receipt.entryId, JSON.stringify(receipt));
  const duplicate = await a.invoke(addresses[0], "show", { kind: "url", url: site + "/left" }, requestId);
  assert.equal(duplicate.entryId, receipt.entryId);
  console.log("Service restart reconciled one identified request without appending a second edit");

  // Both branches may enroll first. Restart the process whose own trace
  // shows the installation routed above.
  const trace = await readFile(join(evidence, "desktop-a.log"), "utf8");
  const first = trace.includes(`"installationId":"${addresses[0].installationId}"`);
  await stop(first ? left : right, "SIGKILL");
  await waitFor(a.list, (result) => result.windows.some((window) =>
    window.installationId === addresses[0].installationId && !window.online));
  desktop(first ? "installation-a" : "installation-b", "desktop-restored.log");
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
  assert.equal((await a.invoke(sibling, "close")).state, "committed");
  await waitFor(a.list, (result) => result.windows.every((window) => window.panes.every((pane) => pane.paneId !== sibling.paneId)));
  assert.equal((await b.invoke(addresses[1], "split")).state, "committed");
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
} finally {
  for (const agent of agents) agent.close();
  await Promise.all([...children].map((process) => stop(process)));
  sites.close();
}
