import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { WebSocketServer } from "ws";

const [device, buildOne, buildTwo] = process.argv.slice(2);
const bundle = "co.clicketyclacks.SurfAce";
const fleetId = "fixture-fleet";
const installationId = "fixture-installation";
const controllerId = "fixture-controller";
const entries = new Map();
const requests = new Map();
const incoming = new Map();
const outgoing = new Map();
let welcomeCount = 0;
let active;
let inventory;
let confirmed;
let windows;
let nextId = 0;
let heldUpload;
let rollback;
const transport = createServer((_, res) => {
    res.writeHead(200, { "content-type": "text/html", "x-frame-options": "DENY",
        "content-security-policy": "frame-ancestors 'none'" });
    res.end('<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<body style="background:#166941;color:#fff;font:36px system-ui;padding:36px">' +
        '<h1>Surf Ace outbound proof</h1><p>Top-level browser</p></body>');
});
const sockets = new WebSocketServer({ server: transport, path: "/ws" });

function event(kind, fields = {}) {
    console.log(JSON.stringify({ kind, ...fields }));
}
function send(client, fields) {
    client.send(JSON.stringify({ v: 1, ...fields }));
}
function sha(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}
function part(id, offset, bytes) {
    const header = Buffer.alloc(24);
    Buffer.from(id.replaceAll("-", ""), "hex").copy(header);
    header.writeBigUInt64BE(BigInt(offset), 16);
    return Buffer.concat([header, bytes]);
}
function assign(ref, kind) {
    if (!entries.has(ref)) {
        const generation = ++nextId;
        const names = [...entries.values()].filter(value => value.kind === kind);
        let slot = 1;
        while (names.some(value => value.slot === slot)) slot++;
        entries.set(ref, { kind, generation, slot });
    }
    const { generation, slot } = entries.get(ref);
    return kind === "window" ? { ref, windowId: "w" + generation, windowGeneration: generation,
        windowLabel: String.fromCharCode(96 + slot) }
        : { ref, paneId: "p" + generation, paneGeneration: generation, paneLabel: slot };
}
function target(paneIndex = 0) {
    const [{ windowId, windowGeneration, panes }] = windows;
    const { paneId, paneGeneration } = panes[paneIndex];
    return { fleetId, installationId, windowId, windowGeneration, paneId, paneGeneration };
}

sockets.on("connection", client => {
    client.on("close", () => { if (active === client) event("display.disconnected"); });
    client.on("message", (bytes, binary) => {
        if (binary) {
            const raw = bytes.subarray(0, 16).toString("hex");
            const id = [raw.slice(0, 8), raw.slice(8, 12), raw.slice(12, 16), raw.slice(16, 20), raw.slice(20)].join("-");
            const transfer = incoming.get(id);
            assert(transfer);
            assert.equal(Number(bytes.readBigUInt64BE(16)), transfer.offset);
            const payload = bytes.subarray(24);
            transfer.parts.push(payload);
            transfer.offset += payload.length;
            if (transfer.offset === Number(transfer.blob.byteLength)) {
                const data = Buffer.concat(transfer.parts);
                assert.equal(sha(data), transfer.blob.sha256);
                send(client, { type: "transfer.complete", transferId: id, byteLength: transfer.blob.byteLength });
                incoming.delete(id);
                transfer.resolve(data);
            } else {
                send(client, { type: "transfer.ready", transferId: id, nextOffset: String(transfer.offset),
                    bytes: String(Math.min(65_536, Number(transfer.blob.byteLength) - transfer.offset)) });
            }
            return;
        }
        const message = JSON.parse(bytes);
        switch (message.type) {
        case "hello": {
            const display = message.role === "display";
            if (display) {
                active = client;
                assert.equal(message.installationId, welcomeCount ? installationId : null);
                assert.equal(message.fleetId, welcomeCount ? fleetId : null);
                assert.equal(message.build.commit, process.env.PROOF_SOURCE_COMMIT);
                assert.equal(message.build.platform, "ipados");
                welcomeCount++;
                event("display.hello", { welcomeCount, build: message.build, installationId: message.installationId });
            } else {
                assert.equal(message.role, "agent");
                assert.equal(message.fleetId, null);
                assert.equal(message.installationId, undefined);
            }
            const identity = display ? { installationId, highestRef: String(Math.max(0, ...[...entries.keys()].map(Number))) } : {};
            send(client, { type: "welcome", id: message.id, fleetId, sessionId: randomUUID(), ...identity });
            break;
        }
        case "announce":
            if (rollback?.pending) {
                rollback.pending = false;
                send(client, { type: "error", id: message.id, code: "stale_inventory", message: "A newer revision was recorded",
                    details: { acceptedRevision: rollback.revision, highestRef: rollback.highestRef,
                        retiredRefs: [rollback.ref] } });
                break;
            }
            inventory = message;
            for (const release of message.releases) entries.delete(release.ref);
            windows = message.windows.map(window => ({ ...assign(window.ref, "window"),
                panes: window.panes.map(pane => assign(pane.ref, "pane")) }));
            event("assign", { revision: message.revision, id: message.id, windows, releases: message.releases });
            send(client, { type: "assign", id: message.id, revision: message.revision, windows,
                released: message.releases.map(release => ({ ref: release.ref })) });
            break;
        case "confirm":
            assert.equal(message.revision, inventory.revision);
            confirmed = message.revision;
            event("confirm", { revision: confirmed, id: message.id });
            send(client, { type: "confirmed", id: message.id, revision: confirmed });
            break;
        case "result": {
            const complete = requests.get(message.id);
            assert(complete);
            requests.delete(message.id);
            complete(message);
            break;
        }
        case "transfer.ready": {
            const bytes = outgoing.get(message.transferId);
            assert(bytes);
            const offset = Number(message.nextOffset);
            const end = Math.min(bytes.length, offset + Number(message.bytes));
            const write = () => {
                if (end > offset) client.send(part(message.transferId, offset, bytes.subarray(offset, end)));
            };
            if (heldUpload?.id === message.transferId) heldUpload.release = write;
            else write();
            break;
        }
        case "transfer.complete":
            outgoing.delete(message.transferId);
            break;
        default:
            throw Error("Unexpected client message " + message.type);
        }
    });
});

function sim(args, options = {}) {
    return execFileSync("xcrun", ["simctl", ...args], { ...options, encoding: "utf8" });
}
function request(type, requestId, fields = {}, savedTarget = target()) {
    const id = randomUUID();
    const result = new Promise((resolve, reject) => {
        const socket = active;
        const timeout = setTimeout(() => finish(null, Error("No reply to " + type + " " + requestId)), 15_000);
        const disconnected = () => finish(null, Error("Socket closed during " + type + " " + requestId));
        function finish(message, error) {
            clearTimeout(timeout);
            socket.off("close", disconnected);
            requests.delete(id);
            if (error) reject(error);
            else resolve(message);
        }
        socket.once("close", disconnected);
        requests.set(id, finish);
    });
    event("request", { type, requestId, action: fields.action });
    send(active, { type, id, controllerId, requestId, target: savedTarget, ...fields });
    return result;
}
const invoke = (action, args, requestId = randomUUID()) => request("invoke", requestId, { action, args });
const status = (requestId) => request("status", requestId);

async function until(lookup, label) {
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline) {
        if (await lookup()) return;
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw Error("Timed out observing " + label);
}
function startLogger() {
    const logger = spawn("xcrun", ["simctl", "spawn", device, "log", "stream", "--style", "ndjson",
        "--predicate", 'process == "SurfAce" AND (eventMessage CONTAINS "badgeTrace" OR eventMessage CONTAINS "wireTrace")']);
    const messages = createInterface({ input: logger.stdout });
    const rows = [];
    messages.on("line", line => {
        try { rows.push(JSON.parse(JSON.parse(line).eventMessage)); } catch {}
    });
    return { logger, rows };
}

mkdirSync("proof", { recursive: true });
await new Promise(resolve => transport.listen(0, "127.0.0.1", resolve));
const http = "http://127.0.0.1:" + transport.address().port;
const hint = http.replace("http:", "ws:") + "/ws";
const env = { ...process.env, SIMCTL_CHILD_SURF_ACE_URL: hint };

function launch() {
    return sim(["launch", device, bundle], { env });
}
async function capture(requestId, entryId, destination) {
    const accepted = await invoke("capture", { entryId, includeDrawings: false }, requestId);
    assert.equal(accepted.state, "pending", JSON.stringify(accepted));
    let result;
    await until(async () => {
        result = await status(requestId);
        return result.state !== "pending";
    }, "capture");
    assert.equal(result.state, "displayed", JSON.stringify(result));
    assert.equal(result.entryId, entryId);
    assert.equal(Math.round(result.viewport.width * result.viewport.scale), result.width);
    assert.equal(Math.round(result.viewport.height * result.viewport.scale), result.height);
    const blob = result.png;
    const complete = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error("No PNG for " + requestId)), 15_000);
        incoming.set(blob.transferId, { blob, offset: 0, parts: [], resolve: data => {
            clearTimeout(timeout);
            resolve(data);
        } });
    });
    send(active, { type: "transfer.ready", transferId: blob.transferId, nextOffset: "0",
        bytes: String(Math.min(65_536, Number(blob.byteLength))) });
    const png = await complete;
    assert.equal(png.readUInt32BE(16), result.width);
    assert.equal(png.readUInt32BE(20), result.height);
    writeFileSync(destination, png);
    event("capture", { entryId, width: result.width, height: result.height, viewport: result.viewport, sha256: blob.sha256 });
}

async function stopObserver(child, signal) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const stopped = once(child, "exit");
    child.kill(signal);
    await stopped;
}

const { logger, rows } = startLogger();
const recorder = spawn("xcrun", ["simctl", "io", device, "recordVideo", "--force", "--codec=h264", "proof/continuous.mp4"]);
try {
    sim(["install", device, buildOne]);
    launch();
    await until(() => confirmed, "first enrollment");
    // Startup can report more than one network path before settling.
    await until(async () => {
        try { return (await invoke("read", {})).state === "committed"; }
        catch { return false; }
    }, "confirmed route");
    const originalTarget = target();
    const firstInventory = confirmed;
    const shown = await invoke("show", { kind: "url", url: http + "/framing-protected" }, "url");
    assert.equal(shown.state, "committed", JSON.stringify(shown));
    assert.equal(confirmed, firstInventory);
    assert.equal((await invoke("read", {})).content.url, http + "/framing-protected");
    await capture("capture-url", shown.entryId, "proof/url-pane.png");
    assert.equal((await status("url")).state, "displayed");
    sim(["io", device, "screenshot", "proof/url-screen.png"]);
    const previousSession = welcomeCount;
    confirmed = 0;
    active.terminate();
    await until(() => confirmed && welcomeCount > previousSession, "same-fleet socket recovery");
    assert.deepEqual(target(), originalTarget);
    assert.equal((await invoke("read", {})).entryId, shown.entryId);

    const pdf = Buffer.from(makePDF());
    const transferId = randomUUID();
    outgoing.set(transferId, pdf);
    const uploaded = await invoke("show", { kind: "pdf", file: { transferId, byteLength: String(pdf.length),
        mediaType: "application/pdf", sha256: sha(pdf), name: "proof.pdf" } }, "pdf");
    assert.equal(uploaded.state, "committed", JSON.stringify(uploaded));
    await capture("capture-pdf", uploaded.entryId, "proof/pdf-pane.png");
    assert.equal((await invoke("history", {})).history.length, 2);

    sim(["terminate", device, bundle]);
    await until(() => active.readyState !== active.OPEN, "process socket closure");
    confirmed = 0;
    const previousJoins = welcomeCount;
    sim(["install", device, buildTwo]);
    launch();
    await until(() => confirmed && welcomeCount > previousJoins, "in-place upgrade rejoin");
    assert.deepEqual(target(), originalTarget);
    assert.equal(confirmed, firstInventory);
    assert.equal((await invoke("read", {})).entryId, uploaded.entryId);
    await capture("capture-pdf-upgrade", uploaded.entryId, "proof/pdf-upgrade.png");
    sim(["io", device, "screenshot", "proof/upgrade-screen.png"]);
    event("upgrade.verified", { originalTarget, revision: firstInventory });

    const original = await invoke("inspect", {});
    const split = await invoke("split", { expectedTopologyRevision: original.topologyRevision, direction: "vertical", count: 2 });
    assert.equal(split.state, "committed", JSON.stringify(split));
    await until(() => confirmed === split.inventoryRevision, "split assignment");
    assert.equal(windows[0].panes.length, 2);
    const retired = target(1);
    const { paneId, paneGeneration } = retired;
    const closer = await request("invoke", "close-pane", {
        action: "close", args: { expectedInventoryRevision: split.inventoryRevision,
            expectedTopologyRevision: split.topologyRevision, scope: "pane", affected: [{ paneId, paneGeneration }] }
    }, retired);
    assert.equal(closer.state, "committed", JSON.stringify(closer));
    await until(() => confirmed === closer.inventoryRevision, "retirement confirmation");
    assert.equal(windows[0].panes.length, 1);
    const another = await invoke("split", { expectedTopologyRevision: closer.topologyRevision, direction: "vertical", count: 2 });
    assert.equal(another.state, "committed", JSON.stringify(another));
    await until(() => confirmed === another.inventoryRevision, "reuse confirmation");
    assert.equal(windows[0].panes[1].paneLabel, 2);
    assert.notEqual(target(1).paneId, retired.paneId);
    assert.equal((await request("status", "close-pane", {}, retired)).state, "committed");
    assert.equal((await request("invoke", "stale", { action: "read", args: {} }, retired)).code, "stale_target");
    sim(["io", device, "screenshot", "proof/reuse-screen.png"]);
    event("reuse.verified", { retired, replacement: target(1), releaseRevision: closer.inventoryRevision });

    const stalledId = randomUUID();
    heldUpload = { id: stalledId };
    outgoing.set(stalledId, pdf);
    const firstWrite = invoke("show", { kind: "pdf", file: { transferId: stalledId, byteLength: String(pdf.length),
        mediaType: "application/pdf", sha256: sha(pdf), name: "held.pdf" } }, "held-upload");
    await until(() => heldUpload.release, "credit for the held upload");
    const laterWrite = invoke("show", { kind: "url", url: http + "/ordered" }, "after-held-upload");
    assert.equal((await status("after-held-upload")).state, "pending");
    assert.equal((await invoke("read", {})).entryId, uploaded.entryId);
    heldUpload.release();
    heldUpload = null;
    const firstReceipt = await firstWrite;
    const laterReceipt = await laterWrite;
    assert.equal(firstReceipt.state, "committed", JSON.stringify(firstReceipt));
    assert.equal(laterReceipt.state, "committed", JSON.stringify(laterReceipt));
    const afterWrites = await invoke("history", {});
    assert.equal(afterWrites.entryId, laterReceipt.entryId);
    assert.deepEqual(afterWrites.history.slice(-2).map(entry => entry.entryId), [firstReceipt.entryId, laterReceipt.entryId]);
    event("fifo.verified", { first: firstReceipt.entryId, second: laterReceipt.entryId });

    const previous = target(1);
    const replacedRef = windows[0].panes[1].ref;
    rollback = { pending: true, revision: confirmed + 5, highestRef: String(Math.max(...[...entries.keys()].map(Number))), ref: replacedRef };
    entries.delete(replacedRef);
    const beforeRollback = welcomeCount;
    sim(["terminate", device, bundle]);
    await until(() => active.readyState !== active.OPEN, "restored process socket closure");
    launch();
    await until(() => confirmed > rollback.revision && welcomeCount > beforeRollback, "new authoritative inventory");
    assert.deepEqual(target(), originalTarget);
    assert.notEqual(target(1).paneId, previous.paneId);
    assert(Number(windows[0].panes[1].ref) > Number(rollback.highestRef));
    assert.equal((await invoke("read", {})).entryId, laterReceipt.entryId);
    event("rollback.verified", { refusedRef: replacedRef, newRef: windows[0].panes[1].ref,
        acceptedRevision: rollback.revision, repairedRevision: confirmed });
} finally {
    for (const client of sockets.clients) client.terminate();
    await stopObserver(recorder, "SIGINT");
    await stopObserver(logger, "SIGTERM");
    writeFileSync("proof/display.jsonl", rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    transport.close();
}

function makePDF() {
    const stream = "0.78 0.12 0.28 rg 0 0 420 560 re f\n" +
        "1 1 1 rg BT /F 28 Tf 30 490 Td (Surf Ace PDF proof) Tj ET\n";
    const bodies = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 560] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        "<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream"];
    let document = "%PDF-1.4\n";
    const offsets = [];
    bodies.forEach((body, index) => {
        offsets.push(document.length);
        document += (index + 1) + " 0 obj\n" + body + "\nendobj\n";
    });
    const xref = document.length;
    document += "xref\n0 6\n0000000000 65535 f \n";
    for (const offset of offsets) document += String(offset).padStart(10, "0") + " 00000 n \n";
    return document + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
}
