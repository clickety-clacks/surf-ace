import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, open as openFile, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import electron from "electron";
import WS, { WebSocketServer } from "ws";
import pixelEvidence from "../../../scripts/release/png-pixel-evidence.cjs";

const exec = promisify(execFile);
const serviceEntry = process.env.SURF_ACE_TEST_SERVICE;
const cli = process.env.SURF_ACE_TEST_CLI;
const out = resolve(process.argv[2] ?? "proof-output");
assert(serviceEntry && cli && process.env.DATABASE_URL && process.env.WITNESS_DATABASE_URL,
  "Set the real service and CLI paths and the isolated store and witness URLs.");
await mkdir(out);
const children = new Set();
const desktopSockets = new Set();
let desktopProxy;
let proxyHTTP;
let typed = "";
let siteLoads = 0;
let gatedPage;
const site = createServer((request, response) => {
  const page = new URL(request.url, "http://127.0.0.1");
  if (page.pathname === "/typed") {
    typed = page.searchParams.get("value");
    return response.writeHead(204).end();
  }
  if (page.pathname === "/gated") {
    gatedPage = response;
    return;
  }
  if (page.pathname === "/page") siteLoads++;
  response.writeHead(200, {
    "content-type": "text/html", "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY",
  });
  response.end(`<!doctype html><title>Protected Surf Ace fixture</title>
    <style>body{color:#fff;background:#206c9e;font:24px system-ui;padding:12px}
    input{position:absolute;left:20px;top:72px}</style>
    <h1>Protected website</h1><input aria-label="Test terminal input"
    oninput="fetch('/typed?value='+encodeURIComponent(this.value))">`);
});
site.listen(0, "127.0.0.1");
await once(site, "listening");

function start(binary, args, env, log) {
  const child = spawn(binary, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.pipe(createWriteStream(join(out, log)));
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

async function stop(child) {
  if (!children.has(child)) return;
  const done = once(child, "exit");
  child.kill("SIGTERM");
  await done;
}

async function until(operation, matches) {
  for (;;) {
    const result = await operation();
    if (matches(result)) return result;
    await pause(40);
  }
}

function testPdf() {
  const page = "0.71 0.31 0.12 rg 0 0 612 792 re f\n1 1 1 rg BT /F1 42 Tf 72 650 Td (A readable Surf Ace PDF) Tj ET";
  const second = "0.12 0.5 0.31 rg 0 0 612 792 re f\n1 1 1 rg BT /F1 42 Tf 72 650 Td (The second page) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${page.length} >>\nstream\n${page}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${second.length} >>\nstream\n${second}\nendstream`,
  ];
  let data = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = data.length;
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = data.length;
  data += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) data += `${String(offset).padStart(10, "0")} 00000 n \n`;
  return data + `trailer\n<< /Root 1 0 R /Size ${offsets.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`;
}

productExercise: try {
  const service = start(process.execPath, [serviceEntry], { ...process.env, HOST: "127.0.0.1", PORT: "0" }, "service.log");
  let servicePort;
  const lines = createInterface({ input: service.stderr });
  for await (const line of lines) {
    if (line.startsWith("{")) {
      const event = JSON.parse(line);
      if (event.type === "listening") {
        servicePort = event.port;
        break;
      }
    }
  }
  assert(servicePort, "Service did not reach its listening state");
  const address = `ws://127.0.0.1:${servicePort}/ws`;
  const electronArgs = process.env.SURF_ACE_TEST_UNSANDBOXED === "1" ? ["--no-sandbox", "--disable-gpu"] : [];
  const profile = join(out, "display");
  const xdotool = process.env.SURF_ACE_TEST_XDOTOOL;
  if (xdotool) electronArgs.push("--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0");
  electronArgs.push(`--user-data-dir=${profile}`);
  let partitioned = false;
  let silent = false;
  let dropAssignment;
  let rejectFrame;
  let holdNotesSaveReceipt;
  let observeDisplayWrite;
  let loseJournalReceipt;
  let pendingLinkedEvent;
  let linkedPendingInjected = false;
  let rejectNoteId;
  let legacyPeer = false;
  proxyHTTP = createServer();
  desktopProxy = new WebSocketServer({ server: proxyHTTP });
  desktopProxy.on("connection", (client) => {
    desktopSockets.add(client);
    client.on("error", () => client.terminate());
    client.once("close", () => desktopSockets.delete(client));
    if (partitioned) return;
    const upstream = new WS(address);
    upstream.on("error", () => client.terminate());
    client.once("close", () => upstream.terminate());
    upstream.once("close", () => client.terminate());
    const queued = [];
    client.on("message", (data, binary) => {
      if (silent) return;
      if (!binary) {
        const message = JSON.parse(data.toString());
        observeDisplayWrite?.(message);
        if (message.type === "annotation.append" && message.notesRevision &&
            message.record.sourceEventId === pendingLinkedEvent && !linkedPendingInjected) {
          linkedPendingInjected = true;
          client.send(JSON.stringify({ v: 1, type: "error", id: message.id,
            code: "notes_link_pending", message: "Linked revision is not durable yet; retry original append" }));
          return;
        }
        if (message.type === "notes.save" && message.revision.noteId === rejectNoteId) {
          client.send(JSON.stringify({ v: 1, type: "error", id: message.id,
            code: "service_unavailable", message: "Proof holds one note transfer; local original retained" }));
          return;
        }
      }
      if (!binary && rejectFrame) {
        const message = JSON.parse(data.toString());
        if (message.type === "annotation.append" && message.record.kind === "frame_commit") {
          rejectFrame(message.record);
          rejectFrame = undefined;
          client.send(JSON.stringify({ v: 1, type: "error", id: message.id,
            code: "annotation_context_image_invalid", message: "Proof injected a correlated frame rejection" }));
          return;
        }
      }
      if (upstream.readyState === WS.OPEN) upstream.send(data, { binary });
      else queued.push([data, binary]);
    });
    upstream.once("open", () => {
      for (const [data, binary] of queued) upstream.send(data, { binary });
      queued.length = 0;
    });
    upstream.on("ping", (data) => {
      if (!silent && client.readyState === WS.OPEN) client.ping(data);
    });
    upstream.on("message", (data, binary) => {
      if (silent) return;
      if (!binary && legacyPeer) {
        const message = JSON.parse(data.toString());
        if (message.type === "welcome") {
          if (message.capabilities) delete message.capabilities.notes;
          data = Buffer.from(JSON.stringify(message));
        }
        if (message.type === "annotation.appended") {
          delete message.noteId;
          delete message.revisionId;
          delete message.viewId;
          data = Buffer.from(JSON.stringify(message));
        }
      }
      if (!binary && holdNotesSaveReceipt?.(JSON.parse(data.toString()))) return;
      if (!binary && loseJournalReceipt?.(JSON.parse(data.toString()))) {
        client.terminate();
        return;
      }
      if (!binary && dropAssignment && dropAssignment(JSON.parse(data.toString()))) {
        client.terminate();
      } else if (client.readyState === WS.OPEN) {
        client.send(data, { binary });
      }
    });
  });
  proxyHTTP.listen(0, "127.0.0.1");
  await once(proxyHTTP, "listening");
  const env = { ...process.env, SURF_ACE_URL: `ws://127.0.0.1:${proxyHTTP.address().port}/ws` };
  function launch(build, log) {
    return start(build ?? electron, build ? electronArgs : [...electronArgs, "."], env, log);
  }
  const buildA = process.env.SURF_ACE_TEST_ELECTRON_A;
  const buildB = process.env.SURF_ACE_TEST_ELECTRON_B;
  assert(!!buildA === !!buildB, "Supply both packaged launchers for the upgrade exercise.");
  let desktop = launch(buildA, "desktop.log");

  const targetList = async () => {
    const [port] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n");
    return (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  };
  function command(socket, method, params = {}) {
    return new Promise((resolve, reject) => {
      const reply = ({ data }) => {
        const response = JSON.parse(data);
        if (response.id !== 1) return;
        socket.removeEventListener("message", reply);
        if (response.error) reject(new Error(response.error.message));
        else resolve(response.result);
      };
      socket.addEventListener("message", reply);
      socket.send(JSON.stringify({ id: 1, method, params }));
    });
  }
  async function debugTarget(matches) {
    const target = await until(() => targetList().then((items) => items.find(matches)).catch(() => null), Boolean);
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket, "open");
    return { socket, target };
  }
  // Pane controls float in a per-pane overlay above the content (DESIGN.md 15.3);
  // the overlay page title is the pane address, or "Pending name" before confirmation.
  // A pointer click goes through the overlay's own input pipeline. Using the content minimizes them.
  async function pressOverlay(paneTitle, name, paneViewId) {
    const names = name === "Draw or save annotation" ? ["Done", "Draw on pane"] : [name];
    const overlay = await debugTarget(({ url, title }) =>
      url.includes("/overlay.html?part=controls") && title === paneTitle &&
      (paneViewId === undefined || new URL(url).searchParams.get("pane") === paneViewId));
    const press = async (names) => {
      const point = (await command(overlay.socket, "Runtime.evaluate", { returnByValue: true, expression: `(() => {
        const visible = [...document.querySelectorAll("button")].filter((item) => item.offsetParent && !item.disabled);
        const button = ${JSON.stringify(names)}.map((name) => visible.find((item) =>
          (item.getAttribute("aria-label") ?? item.textContent) === name)).find(Boolean);
        if (!button) return;
        const rect = button.getBoundingClientRect();
        return [rect.x + rect.width / 2, rect.y + rect.height / 2];
      })()` })).result.value;
      if (!point) return false;
      const [x, y] = point;
      await command(overlay.socket, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await command(overlay.socket, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
      return true;
    };
    try {
      await until(async () => await press(names) || (await press(["Restore toolbar"]), false), Boolean);
    } finally {
      overlay.socket.close();
    }
  }

  async function call(...args) {
    const { stdout } = await exec(cli, ["--service", address, "--state-root", join(out, "controller"), ...args]).catch((error) => {
      if (error.code === 1 && error.stdout && JSON.parse(error.stdout).state === "failed") return { stdout: error.stdout };
      throw error;
    });
    const response = JSON.parse(stdout);
    await writeFile(join(out, "cli.jsonl"), JSON.stringify({ args, response }) + "\n", { flag: "a" });
    return response;
  }

  const directory = await until(() => call("list"), (value) => value.windows?.[0]?.online);
  const first = directory.windows[0];
  const pane = first.panes[0];
  const label = `${first.windowLabel}${pane.paneLabel}`;
  const siteUrl = `http://127.0.0.1:${site.address().port}/page`;
  const show = await call("show", label, siteUrl);
  assert.equal(show.state, "pending");
  await until(() => call("status", show.requestId), ({ state }) => state === "displayed");
  const screenshot = async (name, expected, address = label, ...flags) => {
    const file = join(out, name);
    const capture = await call("capture", address, "--out", file, ...flags);
    const done = capture.state === "pending" ?
      await until(() => call("status", capture.requestId), ({ state }) => state !== "pending") : capture;
    assert.equal(done.state, "displayed", JSON.stringify(done));
    const evidence = pixelEvidence.inspectScreenshotPixels((await readFile(file)).toString("base64"), expected);
    assert.deepEqual([done.width, done.height], [evidence.width, evidence.height]);
    return done;
  };
  const joined = await screenshot("website.png", ["206c9e"]);

  const loadsBeforeSilence = siteLoads;
  const [lost] = desktopSockets;
  silent = true;
  await once(lost, "close");
  silent = false;
  await until(() => call("list"), (value) => value.windows?.[0]?.online);
  assert.equal((await screenshot("after-silent-network.png", ["206c9e"])).entryId, joined.entryId);
  assert.equal(siteLoads, loadsBeforeSilence);
  console.log("The display left a connection on which nothing arrived any more and rejoined by itself, with its page still loaded.");

  if (xdotool) {
    const x = (...args) => exec(xdotool, args);
    const id = (await x("search", "--name", "Surf Ace")).stdout.trim().split("\n").at(-1);
    await x("mousemove", "--window", id, "70", "84", "click", "1", "type", "real terminal input");
    await until(() => typed, (value) => value === "real terminal input");
    await x("windowsize", id, "820", "605");
    await until(() => x("getwindowgeometry", "--shell", id), ({ stdout }) => stdout.includes("WIDTH=820"));
    const resized = await screenshot("resized.png", ["206c9e"]);
    assert.equal(resized.width, 820);
    const navigations = siteLoads;
    await call("split", label, "--direction", "horizontal");
    const split = await until(() => call("list"), (value) => value.windows?.[0]?.panes.length === 2);
    const sibling = split.windows[0].panes.find((item) => item.paneId !== pane.paneId);
    assert((await screenshot("split-live-document.png", ["206c9e"])).width < resized.width);
    await call("close", `${first.windowLabel}${sibling.paneLabel}`);
    await until(() => call("list"), (value) => value.windows?.[0]?.panes.length === 1);
    assert.equal((await screenshot("sibling-closed.png", ["206c9e"])).width, resized.width);
    assert.equal(siteLoads, navigations);
    await x("mousemove", "--window", id, "70", "84", "click", "1", "key", "End", "type", " persists");
    await until(() => typed, (value) => value === "real terminal input persists");
  }

  if (process.env.SURF_ACE_TEST_RETIRED_PARENT === "1") {
    assert(xdotool, "Retired-window recovery uses X11 input");
    const x = (...args) => exec(xdotool, args);
    const byPid = () => x("search", "--onlyvisible", "--pid", String(desktop.pid), "--name", "Surf Ace")
      .then(({ stdout }) => stdout.trim().split("\n"));
    const installation = join(profile, "outbound", "installation.json");
    const documents = join(profile, "outbound", "state.json");
    const localState = async () => JSON.parse(await readFile(installation, "utf8")).state;
    const layoutPanes = (tree) => "ref" in tree ? [tree] : tree.children.flatMap(layoutPanes);
    const initial = (await localState()).windows[0];
    const stablePane = initial.tree.blankEntryId;
    const oldId = (await byPid())[0];
    await x("windowmove", oldId, "48", "65");
    await until(localState, (state) => state.windows[0].bounds?.x === 48);
    const initialChrome = await debugTarget(({ url }) => url.endsWith("/chrome.html"));
    const initialEval = async (expression) => (await command(initialChrome.socket, "Runtime.evaluate", {
      expression, returnByValue: true,
    })).result.value;
    await pressOverlay(label, "Draw on pane");
    const [drawX, drawY] = await until(() => initialEval(`(() => {
      const rect = document.querySelector("canvas.drawing")?.getBoundingClientRect();
      return rect && [rect.left + 48, rect.top + 60];
    })()`), Boolean);
    const mouse = (type, x, y, buttons) => command(initialChrome.socket, "Input.dispatchMouseEvent",
      { type, x, y, button: "left", buttons, clickCount: 1 });
    await mouse("mousePressed", drawX, drawY, 1);
    await mouse("mouseMoved", drawX + 64, drawY + 38, 1);
    await mouse("mouseReleased", drawX + 64, drawY + 38, 0);
    await until(() => initialEval("[...drawings.values()][0]?.strokes.length"), (count) => count === 1);
    await pressOverlay(label, "Done");
    const originalDrawing = await until(async () => {
      const { annotation, entryId } = await call("read", label);
      if (annotation?.delivery !== "delivered") return;
      return (await localState()).windows[0].tree.drawings?.[entryId];
    }, Boolean);
    await initialEval('window.localEdit({ action: "open", windowRef })');
    initialChrome.socket.close();
    await until(() => call("list"), ({ windows }) => windows?.length === 2 && windows.every(({ online }) => online));
    await until(localState, (state) => state.confirmed === state.revision && state.windows.length === 2);
    const previousInstallation = await readFile(installation);
    const previousDocuments = await readFile(documents);

    await call("close", label);
    await until(() => call("list"), ({ windows }) => windows?.length === 1 && windows[0].windowId !== first.windowId);
    await stop(desktop);
    partitioned = true;
    await writeFile(installation, previousInstallation);
    await writeFile(documents, previousDocuments);
    desktop = launch(buildB, "desktop-retired-restored.log");

    const evaluate = async (socket, expression) => (await command(socket, "Runtime.evaluate", { expression, returnByValue: true })).result.value;
    const browser = await debugTarget(({ url }) => url === siteUrl);
    const liveWindow = await until(async () => {
      for (const id of await byPid().catch(() => [])) {
        const { stdout } = await x("getwindowgeometry", "--shell", id);
        if (stdout.includes("X=48\n")) return id;
      }
    }, Boolean);
    const findChrome = (expression) => until(async () => {
      const targets = await targetList().catch(() => []);
      for (const target of targets.filter(({ url }) => url.endsWith("/chrome.html"))) {
        const view = await debugTarget(({ id }) => id === target.id);
        if (await evaluate(view.socket, expression)) return view;
        view.socket.close();
      }
    }, Boolean);
    const chrome = await findChrome(`rects.has(${JSON.stringify(stablePane)})`);
    // Offline panes show no confirmed address, so draw through the pane's own drawing toggle.
    const toggleDraw = (paneId) => evaluate(chrome.socket, `void toggleDrawing(${JSON.stringify(paneId)})`);
    async function drawStroke() {
      const [left, top, count] = await until(() => evaluate(chrome.socket, `(() => {
        const drawing = [...drawings.values()][0];
        if (!drawing) return;
        const bounds = drawing.canvas.getBoundingClientRect();
        return [Math.round(bounds.left + 36), Math.round(bounds.top + 46), drawing.strokes.length];
      })()`), Boolean);
      await x("windowraise", liveWindow, "windowfocus", "--sync", liveWindow,
        "mousemove", "--sync", "--window", liveWindow, String(left), String(top), "mousedown", "1",
        "mousemove", "--sync", "--window", liveWindow, String(left + 40), String(top + 25), "mouseup", "1");
      await until(() => evaluate(chrome.socket, "[...drawings.values()][0]?.strokes.length"),
        (strokes) => strokes === count + 1);
    }

    await x("windowraise", liveWindow, "windowfocus", "--sync", liveWindow,
      "mousemove", "--window", liveWindow, "70", "172", "click", "1", "type", "Offline form draft");
    await until(() => typed, (value) => value === "Offline form draft");
    assert.equal(await evaluate(browser.socket, "document.activeElement?.value"), "Offline form draft");
    await evaluate(chrome.socket, `window.localEdit({ action: "split", windowRef, paneRef: ${JSON.stringify(stablePane)}, direction: "horizontal" })`);
    const withSplit = await until(localState, (state) => layoutPanes(state.windows[0].tree).length === 2);
    const newPane = layoutPanes(withSplit.windows[0].tree)[1];
    await until(() => evaluate(chrome.socket, "rects.size"), (count) => count === 2);

    await toggleDraw(newPane.blankEntryId);
    await drawStroke();
    await toggleDraw(newPane.blankEntryId);
    const offline = await until(async () => {
      const state = await localState();
      return state.annotations.windows.find(({ windowRef }) => windowRef === initial.ref)?.pending
        .filter(({ paneRef }) => paneRef === newPane.ref);
    }, (events) => events?.some(({ kind }) => kind === "frame_commit"));
    assert.deepEqual(offline.map(({ kind }) => kind), ["live_delta", "frame_commit"]);
    await until(() => evaluate(chrome.socket, '!document.querySelector("canvas.drawing")'), Boolean);
    await toggleDraw(newPane.blankEntryId);
    await drawStroke();
    const draftBefore = await evaluate(chrome.socket, `(() => {
      window.visibleDraft = document.querySelector("canvas.drawing");
      return window.visibleDraft.toDataURL();
    })()`);

    partitioned = false;
    for (const socket of desktopSockets) socket.terminate();
    const repaired = await until(localState, (state) => {
      const window = state.windows.find(({ tree }) => layoutPanes(tree).some(({ blankEntryId }) => blankEntryId === stablePane));
      return window?.ref !== initial.ref && state.confirmed === state.revision && state.names.some(({ ref }) => ref === window?.ref);
    });
    const newWindow = repaired.windows.find(({ tree }) => layoutPanes(tree).some(({ blankEntryId }) => blankEntryId === stablePane));
    const assignments = repaired.names.find(({ ref }) => ref === newWindow.ref);
    const newPaneName = assignments.panes.find(({ ref }) => ref === layoutPanes(newWindow.tree)[1].ref);
    const historicalPane = assignments.panes.find(({ ref }) => ref === layoutPanes(newWindow.tree)[0].ref);
    const historicalAddress = `${assignments.windowLabel}${historicalPane.paneLabel}`;
    const splitAddress = `${assignments.windowLabel}${newPaneName.paneLabel}`;
    const retainedDrawing = await call("read", historicalAddress);
    assert.deepEqual(retainedDrawing.annotation, { saved: true, delivery: "delivered" });
    assert.notEqual(assignments.windowId, first.windowId);
    assert((await targetList()).some(({ id }) => id === browser.target.id));
    assert.equal(await evaluate(browser.socket, "document.querySelector('input').value"), "Offline form draft");
    assert(await evaluate(chrome.socket, 'window.visibleDraft === document.querySelector("canvas.drawing")'));
    assert.equal(await evaluate(chrome.socket, 'window.visibleDraft.toDataURL()'), draftBefore);
    await pressOverlay(splitAddress, "Done");

    const journal = [];
    const observer = spawn(cli, ["--service", address, "--state-root", join(out, "parent-reader"),
      "annotations", "watch", "--consumer-id", "retired-parent-proof"], { stdio: ["ignore", "pipe", "pipe"] });
    observer.stderr.pipe(createWriteStream(join(out, "parent-reader.log")));
    children.add(observer);
    observer.once("exit", () => children.delete(observer));
    createInterface({ input: observer.stdout }).on("line", (line) => journal.push(JSON.parse(line)));
    const received = await until(() => journal.map(({ record }) => record).filter((record) =>
      record?.source?.windowId === assignments.windowId && record?.source?.paneId === newPaneName.paneId),
    (records) => records.filter(({ kind }) => kind === "frame_commit").length === 2);
    assert.deepEqual(received.map(({ kind }) => kind), ["live_delta", "frame_commit", "live_delta", "frame_commit"]);
    assert.deepEqual(received.map(({ sourceSequence }) => sourceSequence), ["1", "2", "3", "4"]);
    assert.deepEqual(received.slice(0, 2).map(({ sourceEventId }) => sourceEventId), offline.map(({ sourceEventId }) => sourceEventId));
    assert.equal(received[1].frame.frameId, offline[1].frame.frameId);
    const retainedReceipt = (state) => state.annotations.windows
      .find(({ windowRef }) => windowRef === initial.ref)?.receipts
      ?.find(({ sourceEventId }) => sourceEventId === originalDrawing.eventId);
    const beforeRestart = await until(localState, (state) => state.annotations.windows
      .find(({ windowRef }) => windowRef === newWindow.ref)?.receipts
      ?.some(({ sourceEventId }) => sourceEventId === received.at(-1).sourceEventId));
    const originalReceipt = retainedReceipt(beforeRestart);
    assert(originalReceipt, "Recovered content keeps its prior delivery receipt");
    assert(beforeRestart.windows.find(({ ref }) => ref === newWindow.ref).historicalRefs.includes(initial.ref));

    chrome.socket.close();
    browser.socket.close();
    await stop(desktop);
    desktop = launch(buildB, "desktop-repaired-relaunched.log");
    await until(() => call("list"), ({ windows }) => windows?.some((window) =>
      window.online && window.windowId === assignments.windowId &&
      window.panes.some(({ paneId }) => paneId === historicalPane.paneId)));
    const relaunched = await call("read", historicalAddress);
    assert.equal(relaunched.entryId, retainedDrawing.entryId);
    assert.deepEqual(relaunched.annotation, retainedDrawing.annotation);
    assert.deepEqual(retainedReceipt(await localState()), originalReceipt);
    await screenshot("historical-drawing-relaunched.png", ["206c9e", "f2654c"], historicalAddress, "--include-drawings");

    const [historicalLeaf, splitLeaf] = layoutPanes(newWindow.tree);
    const relaunchedChrome = await findChrome(`rects.has(${JSON.stringify(historicalLeaf.blankEntryId)})`);
    async function closeLocalPane(paneId) {
      return evaluate(relaunchedChrome.socket, `rects.has(${JSON.stringify(paneId)}) &&
        (void window.localEdit({ action: "close", windowRef, paneRef: ${JSON.stringify(paneId)} }), true)`);
    }
    assert(await closeLocalPane(splitLeaf.blankEntryId));
    await until(() => call("list"), ({ windows }) => windows?.some((window) =>
      window.online && window.windowId === assignments.windowId && window.panes.length === 1));
    assert.deepEqual((await call("read", historicalAddress)).annotation, retainedDrawing.annotation);
    assert.deepEqual(retainedReceipt(await localState()), originalReceipt);
    assert(await closeLocalPane(historicalLeaf.blankEntryId));
    await until(() => call("list"), ({ windows }) => windows?.length === 1 &&
      !windows.some(({ windowId }) => windowId === assignments.windowId));
    const closed = await until(localState, (state) => state.confirmed === state.revision &&
      !state.windows.some(({ ref }) => ref === newWindow.ref));
    assert.equal(retainedReceipt(closed), undefined);
    assert(!closed.annotations.windows.some(({ windowRef }) => windowRef === initial.ref || windowRef === newWindow.ref));
    relaunchedChrome.socket.close();

    await writeFile(join(out, "retired-parent-journal.jsonl"), journal.map((record) => JSON.stringify(record)).join("\n") + "\n");
    await writeFile(join(out, "retired-parent-ui.json"), JSON.stringify({
      priorRef: initial.ref, priorWindowId: first.windowId, repairedRef: newWindow.ref,
      repairedWindowId: assignments.windowId, repairedPaneId: newPaneName.paneId,
      liveForm: "Offline form draft", sameBrowser: true, sameDrawingCanvas: true,
      historicalDrawing: {
        eventId: originalDrawing.eventId, cursor: originalReceipt.cursor, deliveryAfterRelaunch: relaunched.annotation.delivery,
        keptAfterSiblingClose: true, retiredAfterFinalLocalClose: true,
      },
    }, null, 2));
    console.log("The repaired window kept the live form and draft. The historical receipt and drawing pixels survived a real relaunch and sibling close, then the final local close drained both local streams.");
    break productExercise;
  }

  const file = join(out, "fixture.pdf");
  await writeFile(file, testPdf());
  const pdf = await call("show", label, "--pdf", file);
  assert.equal(pdf.state, "pending");
  const committedPdf = await until(() => call("status", pdf.requestId), ({ state, entryId }) =>
    state !== "pending" && !!entryId);
  assert.notEqual(committedPdf.state, "failed");
  const painted = await screenshot("immediate-pdf.png", ["b54f1f"]);
  assert.equal(painted.entryId, committedPdf.entryId);

  const observed = await call("inspect", label);
  assert.equal(observed.entryId, painted.entryId);
  assert.equal(observed.history.length, 2);
  await stop(desktop);
  desktop = launch(buildB, "desktop-restored.log");
  const restored = await until(() => call("list"), (value) => value.windows?.[0]?.online);
  assert.equal(restored.windows[0].windowId, first.windowId);
  assert.equal(restored.windows[0].panes[0].paneId, pane.paneId);
  assert.equal((await call("inspect", label)).entryId, painted.entryId);
  const after = await screenshot("restored-pdf.png", ["b54f1f"]);
  assert.equal(after.entryId, painted.entryId);
  assert((await stat(join(out, "restored-pdf.png"))).size > 0);

  if (xdotool) {
    const x = (...args) => exec(xdotool, args);
    const windowId = async () => (await x("search", "--name", "Surf Ace")).stdout.trim().split("\n").at(-1);
    let id = await windowId();
    let { socket: chrome } = await debugTarget(({ url }) => url.endsWith("/chrome.html"));
    const evaluate = async (expression) => (await command(chrome, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;
    const clickControl = (title, paneLabel = label) => pressOverlay(paneLabel, title);
    async function strokePosition() {
      return until(() => evaluate(`(() => {
        const canvas = document.querySelector('.drawing');
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        return [rect.x + 45, rect.y + 125];
      })()`), Boolean);
    }
    async function drawStroke([left, top], useRenderer = false) {
      if (useRenderer) {
        const send = (type, x, y, buttons) => command(chrome, "Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1 });
        await send("mousePressed", left, top, 1);
        await send("mouseMoved", left + 105, top + 35, 1);
        await send("mouseReleased", left + 105, top + 35, 0);
        return;
      }
      await x("windowraise", id, "windowfocus", "--sync", id,
        "mousemove", "--sync", "--window", id, String(left), String(top), "mousedown", "1",
        "mousemove", "--sync", "--window", id, String(left + 105), String(top + 35), "mouseup", "1");
    }
    try {
      const profileStore = join(profile, "outbound", "installation.json");
      // installation.json.new is also the Store's own transient staging file
      // (model.ts atomicFile: open, write, sync, then rename or unlink). Place a
      // deliberate blocker there atomically once no Store write holds the path,
      // and remove only a node of the kind this journey placed.
      const stagingPath = profileStore + ".new";
      async function placeStagingBlocker(kind, timeout = 30_000) {
        const deadline = Date.now() + timeout;
        for (;;) {
          try {
            if (kind === "directory") await mkdir(stagingPath);
            else await exec("mkfifo", [stagingPath]);
            return;
          } catch (error) {
            if (error.code !== "EEXIST" && !/File exists/.test(String(error.stderr ?? ""))) throw error;
            if (Date.now() > deadline) {
              const node = await lstat(stagingPath).then(found => ({ file: found.isFile(), directory: found.isDirectory(),
                fifo: found.isFIFO(), size: found.size, mtimeMs: found.mtimeMs }), missing => ({ error: missing.code }));
              throw new Error(`Could not place the ${kind} staging blocker: ${stagingPath} stayed occupied for ${timeout}ms: ` +
                JSON.stringify(node));
            }
            await pause(20); // a Store write in flight renames or removes its file
          }
        }
      }
      // A type check followed by rm is not atomic, so a blocker is removed only
      // once no Store write can race it: after the test observed that writer
      // settle, or, when a step failed first, after the desktop (the only
      // writer of this path) has been killed and has exited. Exceptional
      // cleanup never replaces the original failure.
      async function stopStoreWriter() {
        if (desktop.exitCode !== null || desktop.signalCode !== null) return;
        const exited = once(desktop, "exit");
        desktop.kill("SIGKILL");
        await exited;
      }
      async function abandonStagingBlockers(error) {
        await stopStoreWriter();
        await removeStagingBlocker("fifo").catch(() => {});
        await removeStagingBlocker("directory").catch(() => {});
        throw error;
      }
      async function removeStagingBlocker(kind) {
        const node = await lstat(stagingPath).catch(() => undefined);
        // The Store unlinks the path after a failed write; a regular file there is its own staging.
        if (node && (kind === "directory" ? node.isDirectory() : node.isFIFO())) await rm(stagingPath, { recursive: kind === "directory" });
      }
      // specs/notes.md Step 3 routes the pane's New note control to the Notes
      // composer. Step 1/2 preservation keeps exercising the transitional pane
      // drawing path through the pane's own drawing toggle, as the offline
      // window journey already does; it adds no production hook.
      const paneViews = new Map();
      async function paneViewId(paneLabel) {
        if (!paneViews.has(paneLabel)) {
          const listed = await call("list");
          const target = listed.windows.flatMap(window => window.panes.map(pane => ({ window, pane })))
            .find(({ window, pane }) => `${window.windowLabel}${pane.paneLabel}` === paneLabel);
          assert(target, `Pane ${paneLabel} is listed`);
          const state = JSON.parse(await readFile(profileStore, "utf8")).state;
          const named = state.names.find(window => window.windowId === target.window.windowId);
          const ref = named?.panes.find(pane => pane.paneId === target.pane.paneId)?.ref;
          const flat = tree => "ref" in tree ? [tree] : tree.children.flatMap(flat);
          const local = flat(state.windows.find(window => window.ref === named?.ref)?.tree ?? { children: [] })
            .find(pane => pane.ref === ref);
          assert(local, `Pane ${paneLabel} has a stable local pane ID`);
          paneViews.set(paneLabel, local.blankEntryId);
        }
        return paneViews.get(paneLabel);
      }
      const toggleLegacyDrawing = async (paneLabel = label) =>
        evaluate(`void toggleDrawing(${JSON.stringify(await paneViewId(paneLabel))})`);
      // The Notes composer is its own window. Drive it with real pointer and
      // text input; its persisted state is the installation file.
      // The composer's own state for bounded diagnostics.
      const composerProbe = `({ ready, active: active?.id ?? null, selected: selected?.id ?? null,
        text: document.getElementById("text").value, status: document.getElementById("status").textContent,
        error: document.getElementById("error").textContent, replies: document.getElementById("replies").textContent,
        picture: picture ? [picture.naturalWidth, picture.naturalHeight] : null,
        drafts: [...document.querySelectorAll("#drafts button")].map(button => button.textContent),
        recent: [...document.querySelectorAll("#recent button")].map(button => button.textContent),
        gestures: window.e2eGestures ?? null })`;
      async function composer() {
        const { socket } = await debugTarget(({ url }) => url.endsWith("/notes.html"));
        const run = async (expression) => (await command(socket, "Runtime.evaluate",
          { expression, returnByValue: true, awaitPromise: true })).result.value;
        const mouse = (type, x, y, buttons) => command(socket, "Input.dispatchMouseEvent",
          { type, x, y, button: "left", buttons, clickCount: 1 });
        const click = async (locate) => {
          const [x, y] = await until(() => run(`(() => {
            const node = (${locate})();
            if (!node || node.disabled || !node.offsetParent) return;
            node.scrollIntoView({ block: "center" });
            const rect = node.getBoundingClientRect();
            return [rect.x + rect.width / 2, rect.y + rect.height / 2];
          })()`), Boolean);
          await mouse("mousePressed", x, y, 1);
          await mouse("mouseReleased", x, y, 0);
        };
        // Draft and Recent notes buttons are rebuilt on every composer state
        // update, so a press is checked rather than assumed: one press, then a
        // click must arrive on the intended list position for the intended
        // entry (identified through the composer's own state at click time).
        // The composer records every press, release and click it receives,
        // with its actual recipient (list entry or any other element), so a
        // missing, misplaced or retargeted gesture fails at once with what was
        // delivered. Each gesture carries this press's token, and the 2s click
        // window runs from the release the composer actually received, on its
        // own clock, separately from the bounded DevTools reads that retrieve
        // the record, so a slow reply cannot widen or shorten the window or
        // hide what it observed.
        // Every DevTools call in a list press is bounded (15s overall to find
        // the entry, 5s per dispatch, the window plus 5s to retrieve it, 5s
        // for a fallback readback); an unanswered call fails the press with
        // what was observed instead of waiting for the job deadline.
        const listClick = async (list, entries, id, what) => {
          const deadline = Date.now() + 15_000;
          const left = () => Math.max(1, deadline - Date.now());
          const fail = (reason, details) => {
            throw new Error(`The ${what} press ${reason}: ${JSON.stringify(details)}`);
          };
          const read = async (expression, ms, step) => {
            const reply = await probe(expression, ms);
            if (reply.cdp !== "ok") fail(`could not ${step}`, reply);
            return reply.value;
          };
          // The composer target can be discovered before its script has
          // defined state or built its lists, so an absent state or entry is
          // polled (bounded); any other exception still fails the press. The
          // gesture recorder is installed in the same evaluation that measures
          // the entry, so it lives in the document that receives the press.
          // Every gesture is tagged with this press's own token, set when the
          // entry is measured, so no earlier press's events can count.
          const press = `press-${++pressCount}-${Date.now()}`;
          let target;
          while (!target) {
            target = await read(`(() => {
              if (typeof state === "undefined" || !state) return null;
              const index = ${entries}.findIndex(entry => entry.id === ${JSON.stringify(id)});
              const node = document.querySelectorAll("#${list} button")[index];
              if (index < 0 || !node || node.disabled || !node.offsetParent) return null;
              if (!window.e2eGestures) {
                window.e2eGestures = [];
                window.e2eRecipient = (element) => {
                  if (!element?.tagName) return { element: String(element) };
                  const button = element.closest?.("#drafts button, #recent button");
                  const described = { element: element.tagName.toLowerCase() + (element.id ? "#" + element.id : "")
                    + (typeof element.className === "string" && element.className ? "." + element.className.split(/\\s+/).join(".") : ""),
                    connected: element.isConnected };
                  if (!button) return described;
                  const list = button.parentElement.id;
                  const index = [...button.parentElement.children].indexOf(button);
                  return { ...described, list, index, text: button.textContent,
                    id: (list === "drafts" ? state.drafts : state.notes)[index]?.id ?? null };
                };
                for (const type of ["mousedown", "mouseup", "click"]) addEventListener(type, event => {
                  window.e2eGestures.push({ press: window.e2ePress ?? null, type, t: performance.now(),
                    x: event.clientX, y: event.clientY,
                    ...window.e2eRecipient(event.target) });
                }, { capture: true });
              }
              node.scrollIntoView({ block: "center" });
              const rect = node.getBoundingClientRect();
              const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
              window.e2ePress = ${JSON.stringify(press)};
              return { press: window.e2ePress, list: "${list}", index, id: ${JSON.stringify(id)}, text: node.textContent,
                x, y, hit: window.e2eRecipient(document.elementFromPoint(x, y)) };
            })()`, left(), "find the entry");
            if (!target && Date.now() >= deadline) fail("found no enabled entry within 15000ms", { list, id });
            if (!target) await pause(40);
          }
          for (const [type, buttons] of [["mousePressed", 1], ["mouseReleased", 0]]) {
            const reply = await within("Input.dispatchMouseEvent",
              { type, x: target.x, y: target.y, button: "left", buttons, clickCount: 1 }, 5_000);
            if (reply.cdp !== "ok") fail(`could not dispatch ${type}`, { intended: target, reply });
          }
          // The click must arrive within 2000ms of this press's real release
          // as the composer received it (its own clock). The composer waits
          // for that, bounded, and both reads return only this press's
          // gestures, judged by the same rule.
          const windowMs = 2_000;
          const record = `({ now: performance.now(),
            gestures: window.e2eGestures.filter(gesture => gesture.press === ${JSON.stringify(press)}) })`;
          const observed = await within("Runtime.evaluate", { returnByValue: true, awaitPromise: true,
            expression: `new Promise(resolve => {
              const begun = performance.now();
              const check = () => {
                const { now, gestures } = ${record};
                const release = gestures.find(gesture => gesture.type === "mouseup");
                const settled = gestures.some(gesture => gesture.type === "click")
                  || (release ? now - release.t >= ${windowMs} : now - begun >= ${windowMs});
                if (settled) resolve(${record});
                else setTimeout(check, 20);
              };
              check();
            })` }, windowMs + 5_000);
          const readback = observed.cdp === "ok" ? null : await probe(record, 5_000);
          const evidence = observed.cdp === "ok" ? observed.value : readback.cdp === "ok" ? readback.value : null;
          const replies = { observed: observed.cdp === "ok" ? "ok" : observed, readback };
          if (!evidence) fail("could not read the composer's gestures", { intended: target, replies });
          const { gestures, now } = evidence;
          const details = { intended: target, gestures, now, replies };
          const release = gestures.find(gesture => gesture.type === "mouseup");
          if (!release) fail("recorded no release in the composer", details);
          const clicks = gestures.filter(gesture => gesture.type === "click" && gesture.t - release.t <= windowMs);
          if (clicks.some(click => click.list === list && click.index === target.index && click.id === id)) return;
          if (clicks.length) fail(clicks.some(click => click.list)
            ? "clicked another entry" : "delivered its click outside the lists", details);
          if (now - release.t < windowMs) fail(`could not observe the full ${windowMs}ms after release`, details);
          fail(`produced no click within ${windowMs}ms of release`, details);
        };
        let pressCount = 0;
        // A bounded read: its own CDP ID and listener, removed on reply or
        // timeout, so a late reply can never answer another request (command()
        // reuses ID 1 and waits indefinitely).
        let probeId = 2_000_000;
        const probe = (expression, ms) => within("Runtime.evaluate", { expression, returnByValue: true }, ms);
        // Any DevTools call under a bound, with the same isolation as probe.
        const within = (method, params, ms) => new Promise((resolve) => {
          const id = ++probeId;
          const finish = (value) => {
            clearTimeout(timer);
            socket.removeEventListener("message", reply);
            resolve(value);
          };
          const reply = ({ data }) => {
            const response = JSON.parse(data);
            if (response.id !== id) return;
            if (response.error) finish({ cdp: "error", error: response.error.message });
            else if (response.result.exceptionDetails) finish({ cdp: "exception",
              error: response.result.exceptionDetails.exception?.description ?? response.result.exceptionDetails.text });
            else finish({ cdp: "ok", value: response.result.result?.value });
          };
          const timer = setTimeout(() => finish({ cdp: "no response" }), Math.max(ms, 1));
          socket.addEventListener("message", reply);
          try {
            socket.send(JSON.stringify({ id, method, params }));
          } catch (error) { finish({ cdp: "send failed", error: String(error) }); }
        });
        return {
          run,
          probe,
          press: (id) => click(`() => document.getElementById(${JSON.stringify(id)})`),
          openSaved: (revisionId) => listClick("recent", "state.notes", revisionId, "saved view"),
          resume: (draftId) => listClick("drafts", "state.drafts", draftId, "draft resume"),
          async type(value) {
            await click(`() => document.getElementById("text")`);
            await command(socket, "Input.insertText", { text: value });
          },
          async ink(offset = 0) {
            const [left, top] = await until(() => run(`(() => {
              const sheet = document.getElementById("sheet");
              if (sheet.hidden || !sheet.width || !ready) return; // input opens once the view has painted
              sheet.scrollIntoView({ block: "center" });
              const rect = sheet.getBoundingClientRect();
              return [rect.x + rect.width * 0.25, rect.y + rect.height * 0.35];
            })()`), Boolean);
            await mouse("mousePressed", left + offset, top, 1);
            await mouse("mouseMoved", left + offset + 60, top + 30, 1);
            await mouse("mouseMoved", left + offset + 110, top + 45, 1);
            await mouse("mouseReleased", left + offset + 110, top + 45, 0);
          },
          async close() {
            // Closing the composer window parks its active draft (notes README).
            await run("void window.close()").catch(() => {});
            await until(() => targetList().then(items => !items.some(({ url }) => url.endsWith("/notes.html"))), Boolean);
            socket.close();
          },
        };
      }
      // Step 3 replaces the pane's after-Done Send with Send on the saved view
      // in the composer, reached through the pane's Notes marker.
      async function sendSavedView(paneLabel, revisionId) {
        await pressOverlay(paneLabel, "Notes");
        const notes = await composer();
        await notes.openSaved(revisionId);
        await until(() => notes.run('!document.getElementById("saved-actions").hidden'), Boolean);
        await notes.press("send-saved");
        await until(async () => JSON.parse(await readFile(profileStore, "utf8")).state.notes.records
          .find(note => note.revision.revisionId === revisionId)?.requestId, Boolean);
        await notes.close();
      }
      if (process.env.SURF_ACE_TEST_LOCAL_SAVE_FAILURE === "1") {
        const observer = spawn(cli, ["--service", address, "--state-root", join(out, "fence-reader"),
          "annotations", "watch", "--consumer-id", "drawing-save-fence"], { stdio: ["ignore", "pipe", "pipe"] });
        children.add(observer);
        observer.once("exit", () => children.delete(observer));
        observer.stderr.pipe(createWriteStream(join(out, "fence-reader.log")));
        const journal = [];
        createInterface({ input: observer.stdout }).on("line", (line) => journal.push(JSON.parse(line)));
        await until(() => journal.find(({ type }) => type === "annotation.watching"), Boolean);

        await toggleLegacyDrawing();
        await drawStroke(await strokePosition());
        await until(() => evaluate("[...drawings.values()][0]?.strokes.length"), (count) => count === 1);
        const draftBase = await screenshot("open-pdf-draft-base.png", ["b54f1f"]);
        const draftPaint = await screenshot("open-pdf-draft-drawing.png", ["b54f1f", "f2654c"], label, "--include-drawings");
        const draftBasePixels = (await readFile(join(out, "open-pdf-draft-base.png"))).toString("base64");
        assert.throws(() => pixelEvidence.inspectScreenshotPixels(draftBasePixels, ["f2654c"]),
          /capture_screenshot_expected_pixels_missing:f2654c/);
        assert.equal(draftBase.entryId, after.entryId);
        assert.equal(draftPaint.entryId, after.entryId);
        assert.equal(draftBase.presentationRevision, draftPaint.presentationRevision);
        assert.deepEqual(draftBase.composition, draftPaint.composition);
        assert.deepEqual([draftPaint.width, draftPaint.height], [draftBase.width, draftBase.height]);
        await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
        await until(() => evaluate('!document.querySelector("canvas.drawing")'), Boolean);
        await toggleLegacyDrawing();
        console.log("An open PDF draft captured its frozen page with and without live strokes. Opened a fresh draft for the held-write proof.");
        const stroke = await strokePosition();
        const fifo = profileStore + ".new";
        const releasedFifo = join(out, "flush-failure-pipe");
        await exec("mkfifo", [fifo]);
        let movedPipe = false;
        try {
          await drawStroke(stroke);
          const taskDir = `/proc/${desktop.pid}/task`;
          await until(async () => Promise.all((await readdir(taskDir)).map((thread) =>
            readFile(join(taskDir, thread, "wchan"), "utf8").then((name) => name.trim()).catch(() => ""))),
          (waits) => waits.includes("wait_for_partner"));
          console.log("The stroke flush is blocked on the private staging pipe.");
          await toggleLegacyDrawing();
          await until(() => evaluate("toggling.size === 1 && drawings.size === 1"), Boolean);
          await rename(fifo, releasedFifo);
          movedPipe = true;
          const drain = spawn("cat", [releasedFifo], { stdio: "ignore" });
          const [status] = await once(drain, "exit");
          assert.equal(status, 0);
        } finally {
          await unlink(movedPipe ? releasedFifo : fifo).catch(() => {});
        }
        const staged = await until(() => journal.find(({ record }) => record?.kind === "frame_commit"), Boolean);
        const deliveredRecords = journal.map(({ record }) => record).filter(Boolean);
        assert.deepEqual(deliveredRecords.map(({ kind }) => kind), ["live_delta", "frame_commit"]);
        const [delta, frame] = deliveredRecords;
        assert.equal(delta.frameId, frame.frame.frameId);
        assert.equal(delta.strokes.length, 1);
        assert.equal(delta.strokes[0].strokeId, frame.frame.strokes[0].strokeId);
        assert.equal(staged.record.entryId, after.entryId);
        await writeFile(join(out, "fence-journal.jsonl"), journal.map((event) => JSON.stringify(event)).join("\n") + "\n");
        console.log("Done waited for a held local stroke write, then the live delta preceded the frame with the same stroke ID after that write failed.");
        break productExercise;
      }

      const viewer = await debugTarget(({ url }) => url.includes("/pdf.html"));
      const scrolled = async (expression) => {
        const { result } = await command(viewer.socket, "Runtime.evaluate", { expression, returnByValue: true });
        await until(() => call("read", label), ({ viewport }) => Math.abs(viewport.scrollOffset.y - result.value) < 1);
      };
      await scrolled("scrollTo(0, document.documentElement.scrollHeight); scrollY");
      await screenshot("second-pdf-page.png", ["1f804f"]);
      await scrolled("scrollTo(0, 0); scrollY");
      await screenshot("first-pdf-page-again.png", ["b54f1f"]);
      viewer.socket.close();
      console.log("Scrolling a PDF reached its second page and returned to the first, with matching captures.");

      const split = await call("split", label, "--direction", "horizontal");
      assert.equal(split.state, "pending");
      const layout = await until(() => call("list"), (value) => value.windows?.[0]?.panes.length === 2);
      const second = layout.windows[0].panes.find((item) => item.paneId !== pane.paneId);
      const secondLabel = `${first.windowLabel}${second.paneLabel}`;
      await clickControl("Expand pane");
      await until(() => evaluate("document.querySelectorAll('.divider').length"), (count) => count === 0);
      const hiddenUrl = `${siteUrl}?hidden=1`;
      const conversationRef = "e2e:portable-drawing-conversation";
      const hidden = await call("show", secondLabel, hiddenUrl, "--conversation-ref", conversationRef);
      const loaded = await until(() => call("status", hidden.requestId), ({ state }) => ["loaded", "displayed", "failed"].includes(state));
      assert.equal(loaded.state, "loaded");
      await clickControl("Restore pane layout");
      await until(() => evaluate("document.querySelectorAll('.divider').length"), (count) => count === 1);
      const revealed = await screenshot("revealed.png", ["206c9e"], secondLabel);
      assert.equal(revealed.entryId, loaded.entryId);

      const crashed = await debugTarget(({ url }) => url === hiddenUrl);
      void command(crashed.socket, "Page.crash").catch(() => {});
      await once(crashed.socket, "close");
      const replacement = await debugTarget(({ id, url }) => id !== crashed.target.id && url === hiddenUrl);
      replacement.socket.close();
      const capturedBeforeDrawing = await screenshot("recovered.png", ["206c9e"], secondLabel);
      assert.equal(capturedBeforeDrawing.entryId, loaded.entryId);

      await toggleLegacyDrawing(secondLabel);
      const stroke = await strokePosition();
      // Step 1: an agent push must leave the person's frozen drawing usable.
      await drawStroke(stroke);
      const frozenCapture = await screenshot("protected-draft.png", ["206c9e", "f2654c"], secondLabel, "--include-drawings");
      const draftBeforePush = await evaluate("[...drawings.values()][0]?.frameId");
      const pushed = await call("show", secondLabel, `${siteUrl}?replacement=1`);
      const pushResult = pushed.state === "pending"
        ? await until(() => call("status", pushed.requestId), ({ state }) => state !== "pending") : pushed;
      assert.equal(pushResult.state, "failed", "A push cannot replace content while the person draws");
      assert.equal(pushResult.code, "annotation_mode_active");
      assert.equal((await call("read", secondLabel)).entryId, loaded.entryId);
      assert.equal(await evaluate("[...drawings.values()][0]?.frameId"), draftBeforePush,
        "Rejected push keeps the same draft, not a replacement canvas");
      for (const args of [["clear", secondLabel], ["history", secondLabel, "back"], ["history", secondLabel, "forward"]]) {
        const request = await call(...args);
        const result = request.state === "pending"
          ? await until(() => call("status", request.requestId), ({ state }) => state !== "pending") : request;
        assert.equal(result.code, "annotation_mode_active", args.join(" "));
        assert.equal((await call("read", secondLabel)).entryId, loaded.entryId);
        assert.equal(await evaluate("[...drawings.values()][0]?.frameId"), draftBeforePush);
        await until(() => evaluate('document.body.innerText.includes("Finish annotation (Done) to navigate")'), Boolean);
      }
      // Exercise the actual exporter using the shared expected-pixel fixtures.
      const vectors = JSON.parse(await readFile(new URL("../../protocol/vectors/drawing-capture-v1.json", import.meta.url), "utf8"));
      for (const vector of [...vectors.cases, {
        name: "oversized", viewport: { width: 20000, height: 80, scale: 1 },
        imagePixels: { width: 20000, height: 80 }, point: [10000, 40],
      }]) {
        const prepared = await evaluate(`(async () => {
          const v = ${JSON.stringify(vector)};
          const canvas = document.createElement('canvas');
          canvas.width = v.imagePixels.width; canvas.height = v.imagePixels.height;
          const ctx = canvas.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0,0,canvas.width,canvas.height);
          return await window.prepareDrawingImages({image: canvas.toDataURL('image/png').split(',')[1],
            viewport: v.viewport, strokes: [{points: [{x:v.point[0], y:v.point[1], pressure:0.5}]}]});
        })()`);
        const clean = pixelEvidence.decodePng(Buffer.from(prepared.image, "base64"));
        const marked = pixelEvidence.decodePng(Buffer.from(prepared.markedPreview, "base64"));
        assert.deepEqual([clean.width, clean.height], [marked.width, marked.height], vector.name);
        for (const sample of vector.expectedSamples ?? [{
          x: Math.round(vector.point[0] * prepared.scale), y: Math.round(vector.point[1] * prepared.scale),
          rgba: [242,101,76,255],
        }]) {
          assert.equal(marked.rgb(sample.x, sample.y), sample.rgba.slice(0,3).map(x => x.toString(16).padStart(2,'0')).join(''), vector.name);
          assert.equal(clean.rgb(sample.x, sample.y), 'ffffff', vector.name);
        }
        if (vector.name === "oversized") assert(clean.width < vector.imagePixels.width);
      }
      partitioned = true;
      for (const socket of desktopSockets) socket.terminate();
      await until(() => call("list"), (value) => value.windows?.[0]?.online === false);
      await toggleLegacyDrawing(secondLabel);
      const statePath = join(profile, "outbound", "installation.json");
      const localState = async () => JSON.parse(await readFile(statePath, "utf8")).state;
      const queued = await until(async () => {
        const state = await localState();
        return state.annotations.windows.flatMap(({ pending }) => pending).find(({ frame }) => frame?.entryId === loaded.entryId);
      }, Boolean);
      await until(() => evaluate('!document.querySelector("canvas.drawing")'), Boolean);
      assert.equal(queued.frame.strokes.length, 1);
      // specs/notes.md Step 2: Done is a private save, never a request.
      const quietNote = (await localState()).notes.records.find(note =>
        note.sourceKey.endsWith("/" + queued.frame.frameId));
      assert(quietNote, "Done durably retains the Notes original while offline");
      assert.equal(quietNote.requestId, undefined, "Done never requests an agent");
      assert.equal(quietNote.revision.views[0].conversationRef, conversationRef);
      const noteStatusText = async () => {
        const overlay = await debugTarget(({ url, title }) =>
          url.includes("/overlay.html?part=controls") && title === secondLabel);
        try {
          return (await command(overlay.socket, "Runtime.evaluate", {
            returnByValue: true,
            expression: `document.querySelector('[title="Retry Notes sync"]')?.textContent`,
          })).result.value;
        } finally { overlay.socket.close(); }
      };
      await until(noteStatusText, text => text?.includes("Saved on device"));
      async function pressOfflineNotesRetry(paneView, timeout = 30_000) {
        const deadline = Date.now() + timeout;
        const attemptLimit = () => Math.max(250, Math.min(5_000, deadline - Date.now()));
        // Every wait in this step is bounded: a pending promise is not a rejection.
        const within = (operation, what) => Promise.race([operation, pause(attemptLimit())
          .then(() => { throw new Error(`${what} did not respond`); })]);
        let titles = [], observed, discovery;
        for (;;) {
          let targets = [];
          try {
            // Target discovery (port file, /json/list and its body) under the same deadline.
            targets = await within((async () => {
              const [port] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n");
              const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(attemptLimit()) });
              return response.json();
            })(), "DevTools target discovery");
            discovery = undefined;
          } catch (error) { discovery = String(error); }
          titles = targets.filter(({ url }) => url.includes("/overlay.html?part=controls"))
            .map(({ title, url }) => ({ title, pane: new URL(url).searchParams.get("pane") }));
          const target = targets.find(({ url, title }) => url.includes("/overlay.html?part=controls") &&
            title === "Pending name" && new URL(url).searchParams.get("pane") === paneView);
          if (target) {
            const socket = new WebSocket(target.webSocketDebuggerUrl);
            // A target closed mid-call never replies.
            const bounded = (operation) => within(operation, "controls target");
            try {
              await bounded(once(socket, "open"));
              observed = (await bounded(command(socket, "Runtime.evaluate", { returnByValue: true, expression: `(() => {
                const control = document.querySelector('[title="Retry Notes sync"]');
                if (!control) return { present: false };
                const rect = control.getBoundingClientRect();
                return { present: true, text: control.textContent, hidden: control.hidden, disabled: !!control.disabled,
                  visible: !!control.offsetParent && rect.width > 0 && rect.height > 0,
                  point: [rect.x + rect.width / 2, rect.y + rect.height / 2] };
              })()` }))).result.value;
              if (observed?.present && observed.text && !observed.hidden && !observed.disabled && observed.visible) {
                const [x, y] = observed.point;
                await bounded(command(socket, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }));
                await bounded(command(socket, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }));
                return observed.text;
              }
            } catch (error) {
              observed = { error: String(error) }; // the target can disappear while the display repaints
            } finally { socket.close(); }
          }
          if (Date.now() > deadline) throw new Error(`Offline Retry Notes sync was not actionable for pane ${paneView}: ` +
            JSON.stringify({ discovery, controls: titles, observed }));
          await pause(100);
        }
      }

      const delta = (await localState()).annotations.windows.flatMap(({ pending }) => pending)
        .find((item) => item.kind === "live_delta" && item.delta.frameId === queued.frame.frameId);
      assert.equal(delta.delta.strokes[0].strokeId, queued.frame.strokes[0].strokeId);
      await writeFile(join(out, "offline-done.json"), JSON.stringify({
        sourceEventId: queued.sourceEventId, sourceSequence: queued.sourceSequence, frameId: queued.frame.frameId,
        entryId: loaded.entryId, strokeId: queued.frame.strokes[0].strokeId, deltaEventId: delta.sourceEventId,
      }) + "\n");
      chrome.close();
      await stop(desktop);
      // Restart with every saved/pending record intact. An actual old-schema
      // import needs a separately seeded historical profile, never deletion of
      // current Notes originals to manufacture one.
      const legacyEnvelope = JSON.parse(await readFile(statePath, "utf8"));
      const legacyPending = structuredClone(legacyEnvelope.state.annotations);
      const savedNotes = structuredClone(legacyEnvelope.state.notes);
      desktop = launch(buildB, "desktop-offline.log");
      const offlineChrome = await debugTarget(({ url }) => url.endsWith("/chrome.html"));
      offlineChrome.socket.close();
      const migrated = await until(localState, state => state.notes?.records.some(note =>
        note.sourceKey.endsWith("/" + queued.frame.frameId)));
      const migratedNote = migrated.notes.records.find(note => note.sourceKey.endsWith("/" + queued.frame.frameId));
      assert.deepEqual(migratedNote.revision.views[0].strokes, queued.frame.strokes);
      assert.equal(migratedNote.revision.views[0].conversationRef, conversationRef);
      assert.equal(migratedNote.requestId, undefined, "Migrating old work never sends it");
      assert.deepEqual(migrated.annotations, legacyPending, "Restart preserves the active legacy queue");
      assert.deepEqual(migrated.notes, savedNotes, "Restart preserves existing Notes originals");
      const migratedView = migratedNote.revision.views[0];
      assert.equal(migratedView.origin.sourceEventId, queued.sourceEventId);
      assert.equal(migratedView.origin.sourceEpoch, legacyPending.windows.find(window =>
        window.pending.some(item => item.sourceEventId === queued.sourceEventId)).sourceEpoch);
      assert.equal(migratedView.origin.sourceSequence, queued.sourceSequence);
      assert.equal(migratedView.origin.entryId, queued.frame.entryId);
      const migrationOriginal = migrated.notesMigration.find(item =>
        item.origin.sourceEventId === queued.sourceEventId);
      assert(migrationOriginal, "Raw pending input has installation custody before delivery");
      assert.deepEqual(migrationOriginal.frame, queued.frame);
      const migratedIdentity = migratedNote.revision.revisionId;
      pendingLinkedEvent = queued.sourceEventId;
      let lostNotesReceipt;
      const displayWrites = [];
      observeDisplayWrite = message => {
        if (["notes.save", "notes.recover", "notes.list", "notes.get", "annotation.append"].includes(message.type))
          displayWrites.push(structuredClone(message));
      };
      let droppedJournalReceipt = false;
      loseJournalReceipt = message => {
        if (message.type !== "annotation.appended" || droppedJournalReceipt ||
            !displayWrites.some(write => write.type === "annotation.append" &&
              write.record.sourceEventId === queued.sourceEventId)) return false;
        droppedJournalReceipt = true;
        return true;
      };
      holdNotesSaveReceipt = message => {
        if (message.type !== "notes.committed" || message.receipt.entityId !== migratedIdentity) return false;
        lostNotesReceipt = message.receipt;
        return true; // Fleet committed, but the display cannot know that.
      };
      const restoredQueue = (await localState()).annotations.windows.flatMap(({ pending }) => pending);
      assert(restoredQueue.some(({ sourceEventId }) => sourceEventId === queued.sourceEventId));
      const observer = spawn(cli, ["--service", address, "--state-root", join(out, "reader"),
        "annotations", "watch", "--consumer-id", "desktop-proof"], { stdio: ["ignore", "pipe", "pipe"] });
      children.add(observer);
      observer.once("exit", () => children.delete(observer));
      observer.stderr.pipe(createWriteStream(join(out, "reader.log")));
      const journal = [];
      createInterface({ input: observer.stdout }).on("line", (line) => journal.push(JSON.parse(line)));
      await until(() => journal.find(({ type }) => type === "annotation.watching"), Boolean);
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      await until(() => call("list"), (value) => value.windows?.[0]?.online);
      await until(() => lostNotesReceipt, Boolean);
      assert(!displayWrites.some(write => write.type === "annotation.append" &&
        write.record.sourceEventId === queued.sourceEventId),
        "A lost Notes receipt must block linked frame append");
      assert((await localState()).annotations.windows.flatMap(window => window.pending)
        .some(item => item.sourceEventId === queued.sourceEventId), "Pending original remains recoverable");
      // The discarded reply left the original notes.save request awaiting on a
      // live socket. Disconnect the attached display sockets once so the next
      // connection replays the same persisted save. The display may have a
      // second save of this revision in flight on the old connection (its
      // annotation and Notes delivery paths both save it), so the drop stays
      // armed until those sockets are gone: no receipt may reach the old
      // connection, and only writes after the disconnect count as the replay.
      // The display is online here, so a list sampled right after terminate
      // can still report the old connection. The fleet's directory revision
      // advances when it marks the display offline and again when it rejoins;
      // only an online listing at a later revision is the reconnect.
      const revisionBeforeReconnect = (await call("list")).revision;
      const writesBeforeReconnect = displayWrites.length;
      for (const socket of desktopSockets) socket.terminate();
      holdNotesSaveReceipt = undefined;
      await until(() => call("list"), (value) => value.revision > revisionBeforeReconnect && value.windows?.[0]?.online);
      let lastRead;
      // The proxy deliberately terminates the display when it drops the linked
      // journal receipt (loseJournalReceipt). Only during that one interval,
      // until a read succeeds again, may the CLI report the owning display as
      // offline; every other CLI failure still fails the journey.
      let offlineReadsDuringJournalDrop = 0;
      let rejoinedAfterJournalDrop = false;
      const readAcrossJournalDrop = async () => {
        // A read issued after the drop that succeeds closes the allowance,
        // whether or not an offline reply was sampled; a read already in flight
        // when the drop happens cannot close it.
        const issuedAfterDrop = droppedJournalReceipt;
        try {
          const value = await call("read", secondLabel);
          if (issuedAfterDrop) rejoinedAfterJournalDrop = true;
          return value;
        } catch (error) {
          let reply;
          try { reply = JSON.parse(error.stdout); } catch {}
          if (droppedJournalReceipt && !rejoinedAfterJournalDrop && reply?.type === "error" && reply.code === "offline") {
            offlineReadsDuringJournalDrop++;
            return { offline: reply };
          }
          throw error;
        }
      };
      const readDeadline = Date.now() + 120_000;
      const delivered = await until(async () => {
        lastRead = await readAcrossJournalDrop();
        if (lastRead.annotation?.delivery !== "delivered" && Date.now() > readDeadline) {
          const pending = (await localState()).annotations.windows.flatMap(window => window.pending)
            .filter(item => item.sourceEventId === queued.sourceEventId).map(item => [item.kind, item.sourceSequence]);
          const note = (await localState()).notes.records.find(note => note.revision.revisionId === migratedIdentity);
          throw new Error("The original drawing was not delivered after the reconnect that should replay its lost Notes receipt: " +
            JSON.stringify({ annotation: lastRead.annotation, entryId: lastRead.entryId, offline: lastRead.offline,
              offlineReadsDuringJournalDrop, droppedJournalReceipt, pending,
              noteSaveReceipt: !!note?.saveReceipt,
              notesWritesAfterReconnect: displayWrites.slice(writesBeforeReconnect).map(write => write.type),
              appendAttempts: displayWrites.filter(write => write.type === "annotation.append" &&
                write.record.sourceEventId === queued.sourceEventId).length }));
        }
        return lastRead;
      }, (value) => value.annotation?.delivery === "delivered");
      const replayedSaves = displayWrites.slice(writesBeforeReconnect).filter(write => write.type === "notes.save" &&
        write.revision?.revisionId === migratedIdentity);
      assert(replayedSaves.length > 0, "The reconnect replays the persisted Notes save");
      for (const replay of replayedSaves) assert.deepEqual(replay.revision, migratedNote.revision,
        "The replayed save is the same persisted original revision");
      assert.equal((await localState()).notes.records.find(note =>
        note.revision.revisionId === migratedIdentity)?.saveReceipt?.entityId, lostNotesReceipt.entityId,
        "The replay receives the receipt for the same committed save");
      assert.equal(delivered.entryId, loaded.entryId);
      await until(() => journal.find(({ record }) => record?.sourceEventId === queued.sourceEventId), Boolean);
      const records = journal.filter(({ type }) => type === "annotation.record");
      assert.deepEqual(records.map(({ record }) => [record.kind, record.sourceEventId]), [
        ["live_delta", delta.sourceEventId], ["frame_commit", queued.sourceEventId],
      ]);
      await until(() => droppedJournalReceipt, Boolean);
      const frameAttempts = () => displayWrites.filter(write => write.type === "annotation.append" &&
        write.record.sourceEventId === queued.sourceEventId);
      await until(frameAttempts, attempts => attempts.length >= 3);
      assert(linkedPendingInjected, "The fixture returned the agreed transient linked-revision response");
      const canonicalWireRecord = record => {
        const copy = structuredClone(record);
        delete copy.frame.image.transferId; // transport lease, not saved material
        return copy;
      };
      for (const attempt of frameAttempts().slice(1)) {
        assert.deepEqual(canonicalWireRecord(attempt.record), canonicalWireRecord(frameAttempts()[0].record),
          "Transient link pending and lost receipt both retry original frame/epoch/event/sequence");
        assert.deepEqual(attempt.notesRevision, frameAttempts()[0].notesRevision,
          "A transient pending response cannot replace the explicit revision link");
      }
      assert(!displayWrites.some(write => write.type === "annotation.append" && write.record.kind === "source_gap" &&
        write.record.sourceEpoch === frameAttempts()[0].record.sourceEpoch &&
        write.record.sourceSequence === frameAttempts()[0].record.sourceSequence),
        "A linked revision awaiting durability must never turn the original frame into a gap");
      assert(!journal.some(({ record }) => record?.kind === "source_gap" &&
        record.sourceEpoch === frameAttempts()[0].record.sourceEpoch &&
        record.sourceSequence === frameAttempts()[0].record.sourceSequence));
      assert.deepEqual(frameAttempts()[0].notesRevision, {
        noteId: migratedNote.revision.noteId, revisionId: migratedIdentity,
        viewId: migratedNote.revision.views[0].viewId,
      }, "Journal append explicitly links the saved original");
      await until(localState, state => !state.annotations.windows.flatMap(window => window.pending)
        .some(item => item.sourceEventId === queued.sourceEventId));
      partitioned = true;
      for (const socket of desktopSockets) socket.terminate();
      await stop(desktop);
      desktop = launch(buildB, "desktop-uncertain-notes.log");
      const uncertainChrome = await debugTarget(({ url }) => url.endsWith("/chrome.html"));
      uncertainChrome.socket.close();
      const uncertain = await until(localState, state => state.notes?.records.some(note =>
        note.revision.revisionId === migratedIdentity));
      const uncertainNote = uncertain.notes.records.find(note => note.revision.revisionId === migratedIdentity);
      assert(uncertainNote.saveReceipt, "Notes receipt is durable before journal dequeue");
      assert.deepEqual(uncertainNote.revision, migratedNote.revision, "Restart cannot rewrite an uncertain save");
      assert.deepEqual(uncertain.notesMigration.find(item =>
        item.origin.sourceEventId === queued.sourceEventId).frame, migrationOriginal.frame,
        "Journal delivery cannot discard raw migration custody");
      assert.equal(uncertain.notes.records.filter(note =>
        note.revision.views.some(view => view.origin.frameId === queued.frame.frameId)).length, 1,
        "Repeated migration reuses the unchanged revision");
      holdNotesSaveReceipt = undefined;
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      const syncedQuiet = await until(localState, state => state.notes.records.find(note =>
        note.revision.revisionId === migratedIdentity)?.saveReceipt);
      assert.equal(syncedQuiet.notes.records.find(note =>
        note.revision.revisionId === migratedIdentity).requestId, undefined);
      await until(noteStatusText, text => text === "Saved in fleet");
      // Read the portable record through the shipped CLI, not just the local outbox.
      const portableEvent = records.find(({ record }) => record.kind === "frame_commit");
      const portable = portableEvent.record.frame;
      async function assertPortable(event, presentationRevision) {
        const frame = event.record.frame;
        assert.equal(frame.formatVersion, 1, "Readers can identify the drawing format");
        assert.equal(frame.coordinateSpace, "viewport-points");
        assert.equal(frame.conversationRef, conversationRef, "The drawing identifies the content's conversation");
        assert.equal(frame.presentationRevision, presentationRevision,
          "The drawing identifies the captured presentation");
        assert.equal(typeof event.imagePath, "string", "The CLI supplies the downloaded clean image path");
        const clean = pixelEvidence.decodePng(await readFile(event.imagePath));
        const marked = pixelEvidence.decodePng(Buffer.from(frame.markedPreview, "base64"));
        assert.deepEqual([marked.width, marked.height], [clean.width, clean.height]);
        assert.equal(clean.width, Math.round(frame.viewport.width * frame.viewport.scale));
        assert.equal(clean.height, Math.round(frame.viewport.height * frame.viewport.scale));
        const point = frame.strokes[0].points[0];
        assert(point.x > 1 && point.y > 1, "Mouse geometry is logical points, not normalized fractions");
        const x = Math.round(point.x * frame.viewport.scale);
        const y = Math.round(point.y * frame.viewport.scale);
        assert.equal(marked.rgb(x, y), "f2654c", "Declared scale places the orange mark on the preview");
        assert.notEqual(clean.rgb(x, y), "f2654c", "The clean image has no drawing ink");
      }
      await assertPortable(portableEvent, frozenCapture.presentationRevision);
      await writeFile(join(out, "journal.jsonl"), journal.map((event) => JSON.stringify(event)).join("\n") + "\n");
      await screenshot("drawing.png", ["206c9e", "f2654c"], secondLabel, "--include-drawings");
      console.log("A hidden pane loaded without reporting displayed, then painted on reveal and after a real renderer crash. Offline mouse Draw and Done survived quit. The fleet acknowledged both IDs in order and the public reader observed them.");

      ({ socket: chrome } = await debugTarget(({ url }) => url.endsWith("/chrome.html")));
      id = await windowId();
      // A second Draw on the same view starts empty; Done emits no empty record.
      const recordsBeforeEmpty = journal.filter(({ type }) => type === "annotation.record").length;
      await toggleLegacyDrawing(secondLabel);
      await until(() => evaluate("[...drawings.values()][0]?.strokes.length"), (count) => count === 0);
      await toggleLegacyDrawing(secondLabel);
      await until(() => evaluate('!document.querySelector("canvas.drawing")'), Boolean);
      await toggleLegacyDrawing(secondLabel);
      const fresh = await strokePosition();
      await drawStroke([fresh[0], fresh[1] + 60], true);
      const freshCapture = await screenshot("fresh-draft.png", ["206c9e", "f2654c"], secondLabel, "--include-drawings");
      partitioned = true;
      for (const socket of desktopSockets) socket.terminate();
      await until(() => call("list"), value => value.windows?.[0]?.online === false);
      await toggleLegacyDrawing(secondLabel);
      await until(() => evaluate('!document.querySelector("canvas.drawing")'), Boolean);
      const savedBeforeSend = (await localState()).notes.records.at(-1);
      assert.equal(savedBeforeSend.requestId, undefined);
      // Send the completed view from its saved note, without reopening Draw.
      await sendSavedView(secondLabel, savedBeforeSend.revision.revisionId);
      await until(() => evaluate('!document.querySelector("canvas.drawing")'), Boolean);
      const pendingSend = await until(async () => (await localState()).notes.records.find(note =>
        note.requestId), Boolean);
      assert.deepEqual(pendingSend.revision, savedBeforeSend.revision,
        "Send after Done targets the exact saved capture");
      assert.equal(pendingSend.saveReceipt, undefined, "Send keeps the local original before a fleet receipt");
      assert.equal(pendingSend.sendReceipt, undefined);
      assert.equal(pendingSend.revision.views[0].conversationRef, conversationRef);
      await until(noteStatusText, text => text?.includes("Send pending"));
      await pressOverlay(secondLabel, await noteStatusText()); // visible Retry sync control
      assert.equal((await localState()).notes.records.find(note =>
        note.revision.revisionId === pendingSend.revision.revisionId).requestId, pendingSend.requestId);
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      const sent = await until(localState, state => state.notes.records.find(note =>
        note.requestId === pendingSend.requestId)?.sendReceipt);
      const sentNote = sent.notes.records.find(note => note.requestId === pendingSend.requestId);
      assert(sentNote.saveReceipt, "The exact revision commits before Send");
      assert.deepEqual(sentNote.revision, pendingSend.revision);
      await until(noteStatusText, text => text === "Sent · Waiting for agent");
      // Use the public store protocol as a responder; this is display coverage,
      // independent of CLI/bridge command coverage.
      let responder = new WS(address);
      await once(responder, "open");
      let responseSequence = 0;
      const exchange = (type, fields) => new Promise((resolve, reject) => {
        const id = "display-notes-" + (++responseSequence);
        const timer = setTimeout(() => { responder.off("message", receive); reject(new Error(type + " timed out")); }, 15_000);
        function receive(bytes, binary) {
          if (binary) return;
          const message = JSON.parse(bytes.toString());
          if (message.id !== id) return;
          clearTimeout(timer);
          responder.off("message", receive);
          if (message.type === "error") reject(new Error(JSON.stringify(message)));
          else resolve(message);
        }
        responder.on("message", receive);
        responder.send(JSON.stringify({ v: 1, type, id, ...fields }));
      });
      try {
        await exchange("hello", { role: "agent", controllerId: "e2e-notes-display",
          fleetId: null, build: { version: "0.0.0-e2e",
            commit: process.env.SURF_ACE_BUILD_COMMIT ?? "display-journey", platform: "e2e" },
          capabilities: { actions: [], contentKinds: [], annotations: [], binaryParts: true } });
        // Read authoritative store history after the display's own Done/Send.
        // A second store identity for the same visible capture is a failure.
        const savedHistory = await exchange("notes.get", { noteId: migratedNote.revision.noteId });
        assert.equal(savedHistory.revisions.filter(revision =>
          revision.revisionId === migratedIdentity).length, 1);
        assert.deepEqual(savedHistory.requests, [], "Quiet Done never creates a request");
        const originalMaterial = savedHistory.journalRecords?.find(material =>
          material.record.sourceEventId === queued.sourceEventId && material.revisionId === migratedIdentity);
        assert(originalMaterial, "Store readback retains the display's linked original journal material");
        // The store keeps the display's raw append (window/pane refs and
        // assignments); the public journal event projects that source.
        assert.deepEqual(canonicalWireRecord(originalMaterial.record), canonicalWireRecord(frameAttempts()[0].record),
          "Store recovery returns the original append: source epoch/event/sequence, frame geometry, ink and context");
        assert.deepEqual({ sourceId: originalMaterial.sourceId, windowId: originalMaterial.windowId, paneId: originalMaterial.paneId },
          portableEvent.record.source, "Store recovery identifies the same public source as the journal event");
        assert.deepEqual(originalMaterial.cleanImage, migratedNote.revision.views[0].cleanImage,
          "Store recovery retains the original clean image identity");
        assert.equal(originalMaterial.viewId, migratedNote.revision.views[0].viewId);

        const frameListing = await exchange("notes.list", { filter: { legacyFrameId: queued.frame.frameId } });
        const canonicalIds = new Set(frameListing.notes.map(note => note.canonicalNoteId ?? note.noteId));
        assert.equal(canonicalIds.size, 1, "Display journal and Notes saves resolve to one canonical note");
        const sentHistory = await exchange("notes.get", { noteId: pendingSend.revision.noteId });
        assert.equal(sentHistory.requests.filter(request => request.requestId === pendingSend.requestId).length, 1);
        assert.equal(sentHistory.requests.find(request => request.requestId === pendingSend.requestId).revisionId,
          pendingSend.revision.revisionId, "Visible saved-view Send retains its exact revision");
        await exchange("notes.accept", { requestId: pendingSend.requestId, responderId: "e2e-responder" });
        await until(noteStatusText, text => text === "Accepted by agent");
        await exchange("notes.reply", { requestId: pendingSend.requestId,
          responderId: "e2e-responder", replyId: "e2e-display-reply",
          text: "The captured view is understood." });
        await until(noteStatusText, text => text === "Answered");
        const answeredHistory = await exchange("notes.get", { noteId: pendingSend.revision.noteId });
        for (const alias of answeredHistory.note.aliases ?? []) {
          const aliased = await exchange("notes.get", { noteId: alias });
          assert.deepEqual(aliased.revisions, answeredHistory.revisions, "Old note aliases remain readable");
          assert.deepEqual(aliased.requests, answeredHistory.requests, "Alias preserves sent request history");
          assert.deepEqual(aliased.replies, answeredHistory.replies, "Alias preserves independent replies");
        }

        const visibleReply = async () => {
          const overlay = await debugTarget(({ url, title }) =>
            url.includes("/overlay.html?part=controls") && title === secondLabel);
          try {
            return (await command(overlay.socket, "Runtime.evaluate", {
              returnByValue: true, expression: `(() => {
                const el = document.querySelector(".note-replies");
                if (!el) return false;
                const rect = el.getBoundingClientRect();
                return el.innerText.includes("The captured view is understood.") &&
                  rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.top >= 0 &&
                  rect.right <= innerWidth && rect.bottom <= innerHeight;
              })()`,
            })).result.value;
          } finally { overlay.socket.close(); }
        };
        await until(visibleReply, Boolean);
        await x("windowsize", id, "640", "520");
        await until(() => x("getwindowgeometry", "--shell", id), ({ stdout }) => stdout.includes("WIDTH=640"));
        await until(visibleReply, Boolean);
        await screenshot("notes-reply-resized.png", ["206c9e"], secondLabel, "--include-drawings");
        await x("windowsize", id, "820", "605");
        await until(() => x("getwindowgeometry", "--shell", id), ({ stdout }) => stdout.includes("WIDTH=820"));
        await until(visibleReply, Boolean);
      } finally { responder.close(); }

      const next = await until(() => journal.find(({ record }) => record?.kind === "frame_commit" &&
        record.frame.frameId !== portable.frameId), Boolean);
      assert.equal(next.record.frame.strokes.length, 1, "A fresh drawing excludes the previous drawing's ink");
      assert.notEqual(next.record.frame.strokes[0].strokeId, portable.strokes[0].strokeId);
      await assertPortable(next, freshCapture.presentationRevision);
      assert.equal(journal.filter(({ type }) => type === "annotation.record").length, recordsBeforeEmpty + 2,
        "Only the new stroke delta and nonempty frame follow empty Done");
      assert.deepEqual(journal.find(({ record }) => record?.kind === "frame_commit" &&
        record.frame.frameId === portable.frameId).record.frame, portable,
        "The journal still exposes the earlier completed drawing after a fresh one");
      await writeFile(join(out, "portable-drawings.json"), JSON.stringify({ portable, fresh: next.record.frame }, null, 2));

      // An already-known source event remains the same original even if a
      // historical archive differs. Startup migration is not an explicit edit.
      // Keep every sent original and its request/reply history intact.
      partitioned = true;
      for (const socket of desktopSockets) socket.terminate();
      chrome.close();
      await stop(desktop);
      const editedEnvelope = JSON.parse(await readFile(statePath, "utf8"));
      const editedFrameId = pendingSend.revision.views[0].origin.frameId;
      const retainedOriginal = structuredClone(editedEnvelope.state.notes.records.find(note =>
        note.requestId === pendingSend.requestId));
      const retainedRevisionIds = editedEnvelope.state.notes.records.map(note => note.revision.revisionId).sort();
      assert(retainedOriginal.history.replies.some(reply => reply.text === "The captured view is understood."));
      function editLegacyInput(value) {
        if (!value || typeof value !== "object") return;
        if (value.frameId === editedFrameId && value.strokes && value.image) {
          value.notesContext = { ...value.notesContext, selection: "Later saved context" };
        }
        for (const child of Object.values(value)) editLegacyInput(child);
      }
      editLegacyInput(editedEnvelope.state.windows);
      editLegacyInput(editedEnvelope.state.annotations);
      editLegacyInput(editedEnvelope.state.notesMigration);
      await writeFile(statePath, JSON.stringify(editedEnvelope));
      desktop = launch(buildB, "desktop-edited-notes.log");
      ({ socket: chrome } = await debugTarget(({ url }) => url.endsWith("/chrome.html")));
      id = await windowId();
      function assertOriginalUnchanged(state) {
        const original = state.notes.records.find(note => note.requestId === pendingSend.requestId);
        assert(original, "Sent original remains readable after archive reconciliation");
        assert.deepEqual(original.revision, retainedOriginal.revision);
        assert.equal(original.requestId, retainedOriginal.requestId);
        assert.equal(original.sourceKey, retainedOriginal.sourceKey);
        assert.deepEqual(original.history, retainedOriginal.history, "Original requests and replies remain readable");
        assert.deepEqual(state.notes.records.map(note => note.revision.revisionId).sort(), retainedRevisionIds,
          "An altered archive for a known source cannot mint another revision");
        assert(!state.notes.records.some(note =>
          note.revision.parentRevisionId === pendingSend.revision.revisionId),
          "Migration must not manufacture an explicit child edit");
      }
      assertOriginalUnchanged(await localState());
      // The existing retry control retries synchronization, not an archive edit.
      // This display relaunched offline and has not presented to the fleet, so
      // its controls are titled "Pending name". Select the pane by its stable
      // view ID and press its Retry Notes sync control under one deadline.
      await pressOfflineNotesRetry(await paneViewId(secondLabel));
      assertOriginalUnchanged(await localState());
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      await until(() => call("list"), value => value.windows?.[0]?.online);
      await until(localState, state => state.notes.records.every(note => note.saveReceipt || note.remoteVerified));
      assertOriginalUnchanged(await localState());

      // One failed Notes transfer must not hold independent saved work hostage.
      async function saveAnotherOfflineDrawing() {
        partitioned = true;
        for (const socket of desktopSockets) socket.terminate();
        await until(() => call("list"), value => value.windows?.[0]?.online === false);
        await toggleLegacyDrawing(secondLabel);
        await drawStroke(await strokePosition(), true);
        await toggleLegacyDrawing(secondLabel);
        await until(() => evaluate('!document.querySelector("canvas.drawing")'), Boolean);
        return structuredClone((await localState()).notes.records.at(-1));
      }
      const blockedNote = await saveAnotherOfflineDrawing();
      rejectNoteId = blockedNote.revision.noteId;
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      await until(localState, state => state.notes.records.find(note =>
        note.revision.noteId === rejectNoteId)?.failure);
      await until(noteStatusText, text => text?.includes("Retry"));
      const independentNote = await saveAnotherOfflineDrawing();
      await sendSavedView(secondLabel, independentNote.revision.revisionId);
      const independentRequest = (await localState()).notes.records.find(note =>
        note.revision.revisionId === independentNote.revision.revisionId).requestId;
      assert(independentRequest);
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      const independentSaved = await until(localState, state => state.notes.records.find(note =>
        note.requestId === independentRequest)?.sendReceipt);
      const stillBlocked = independentSaved.notes.records.find(note => note.revision.noteId === rejectNoteId);
      assert(stillBlocked.failure, "The unrelated failure remains independently retryable");
      assert.deepEqual(stillBlocked.revision, blockedNote.revision);
      const originalPending = independentSaved.annotations.windows.flatMap(window => window.pending)
        .find(item => item.sourceEventId === blockedNote.revision.views[0].origin.sourceEventId);
      assert(originalPending, "Failed note retains its pending original despite another note being sent");
      rejectNoteId = undefined;
      await pressOverlay(secondLabel, await noteStatusText());
      await until(localState, state => state.notes.records.find(note =>
        note.revision.revisionId === blockedNote.revision.revisionId)?.saveReceipt);
      await until(() => journal.some(({ record }) => record?.sourceEventId === originalPending.sourceEventId), Boolean);

      // Exercise the display's old-peer branch against the real backing fleet.
      // Mask only advertised Notes support and optional receipt IDs; this is
      // transport compatibility coverage, not proof of an older service binary.
      const oldPeerNote = await saveAnotherOfflineDrawing();
      const oldEvent = oldPeerNote.revision.views[0].origin.sourceEventId;
      legacyPeer = true;
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      const oldReceiptState = await until(localState, state => state.journalCaptures?.[oldEvent]?.receipt &&
        !state.annotations.windows.flatMap(window => window.pending).some(item => item.sourceEventId === oldEvent));
      const oldCapture = structuredClone(oldReceiptState.journalCaptures[oldEvent]);
      assert.equal(oldReceiptState.notes.records.find(note =>
        note.revision.revisionId === oldPeerNote.revision.revisionId).saveReceipt, undefined);
      assert.equal(oldReceiptState.noteMigrationReceipts?.[oldEvent], undefined,
        "A bare journal receipt does not fabricate Notes IDs");
      // Record real request/reply history on the old store identity before
      // modern display association. Later reads must retain these exact IDs.
      responder = new WS(address);
      await once(responder, "open");
      await exchange("hello", { role: "agent", controllerId: "e2e-oldpeer-history",
        fleetId: null, build: { version: "0.0.0-e2e", commit: "display-journey", platform: "e2e" },
        capabilities: { actions: [], contentKinds: [], annotations: [], binaryParts: true } });
      let oldFamily;
      try {
        const oldListing = await exchange("notes.list", { filter: { legacyFrameId: oldPeerNote.revision.views[0].origin.frameId } });
        assert.equal(oldListing.notes.length, 1);
        oldFamily = await exchange("notes.get", { noteId: oldListing.notes[0].noteId });
        // The store mints this revision from the bare journal append: the original
        // record is kept under legacy.record and the frame ID becomes the view ID.
        // Its view origin carries window/pane/entry/source, not the display's frameId.
        const oldFrameId = oldPeerNote.revision.views[0].origin.frameId;
        const oldRevision = oldFamily.revisions.find(revision => revision.legacy?.record?.frame?.frameId === oldFrameId);
        assert(oldRevision, "Bare journal receipt has an authoritative saved original");
        assert.equal(oldRevision.legacy.record.sourceEventId, oldEvent, "The saved original is the received journal event");
        assert.deepEqual(canonicalWireRecord(oldRevision.legacy.record), canonicalWireRecord(oldCapture.record),
          "The store keeps the display's original appended frame");
        assert.equal(oldRevision.views[0]?.viewId, oldFrameId, "The saved original has a portable view for that frame");
        await exchange("notes.send", { requestId: "e2e-oldpeer-original-request", noteId: oldRevision.noteId,
          revisionId: oldRevision.revisionId, viewId: oldRevision.views[0].viewId });
        await exchange("notes.accept", { requestId: "e2e-oldpeer-original-request", responderId: "e2e-oldpeer-responder" });
        await exchange("notes.reply", { requestId: "e2e-oldpeer-original-request", replyId: "e2e-oldpeer-original-reply",
          responderId: "e2e-oldpeer-responder", text: "Answer on the original saved drawing" });
        oldFamily = await exchange("notes.get", { noteId: oldRevision.noteId });
      } finally { responder.close(); }
      partitioned = true;
      for (const socket of desktopSockets) socket.terminate();
      chrome.close();
      await stop(desktop);
      legacyPeer = false;
      desktop = launch(buildB, "desktop-old-peer-recovery.log");
      ({ socket: chrome } = await debugTarget(({ url }) => url.endsWith("/chrome.html")));
      id = await windowId();
      assert.deepEqual((await localState()).journalCaptures[oldEvent], oldCapture,
        "Old-peer receipt and original frame survive offline relaunch");
      const replayStart = displayWrites.length;
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      await until(localState, state => state.notes.records.find(note =>
        note.revision.revisionId === oldPeerNote.revision.revisionId)?.journalLinked);
      const replay = displayWrites.slice(replayStart).find(write => write.type === "annotation.append" &&
        write.record.sourceEventId === oldEvent && write.notesRevision);
      assert(replay, "The original received frame is explicitly linked on modern reconnection");
      assert.deepEqual(canonicalWireRecord(replay.record), canonicalWireRecord(oldCapture.record),
        "Old-peer recovery replays original frame and source sequence, never a replacement event");
      assert.equal(replay.notesRevision.revisionId, oldPeerNote.revision.revisionId);
      responder = new WS(address);
      await once(responder, "open");
      try {
        await exchange("hello", { role: "agent", controllerId: "e2e-oldpeer-recovered-history",
          fleetId: null, build: { version: "0.0.0-e2e", commit: "display-journey", platform: "e2e" },
          capabilities: { actions: [], contentKinds: [], annotations: [], binaryParts: true } });
        const linkedListing = await exchange("notes.list", { filter: { legacyFrameId: oldPeerNote.revision.views[0].origin.frameId } });
        assert.equal(linkedListing.notes.length, 1, "Old receipt and UUID association project one canonical family");
        const aliasHistory = await exchange("notes.get", { noteId: oldFamily.note.noteId });
        const canonicalHistory = await exchange("notes.get", { noteId: oldPeerNote.revision.noteId });
        for (const revision of oldFamily.revisions) {
          assert.deepEqual(aliasHistory.revisions.find(saved => saved.revisionId === revision.revisionId), revision);
        }
        assert.deepEqual(aliasHistory.requests, oldFamily.requests, "Old alias retains exact request IDs and original revision attribution");
        assert.deepEqual(aliasHistory.replies, oldFamily.replies, "Old alias retains exact reply IDs and original revision attribution");
        assert.deepEqual(canonicalHistory.requests, oldFamily.requests);
        assert.deepEqual(canonicalHistory.replies, oldFamily.replies);
        assert(canonicalHistory.revisions.some(revision => revision.revisionId === oldPeerNote.revision.revisionId));
      } finally { responder.close(); }


      // Add historical saved inputs alongside all existing material. Never
      // delete current notes or pending work to manufacture an upgrade fixture.
      partitioned = true;
      for (const socket of desktopSockets) socket.terminate();
      chrome.close();
      await stop(desktop);
      const historicalEnvelope = JSON.parse(await readFile(statePath, "utf8"));
      const historicalPending = structuredClone(historicalEnvelope.state.annotations);
      const rawLegacy = structuredClone(migrationOriginal);
      rawLegacy.frame.frameId = "e2e-historical-unknown-format";
      rawLegacy.frame.entryId = "e2e-historical-entry";
      delete rawLegacy.frame.formatVersion;
      delete rawLegacy.frame.coordinateSpace;
      delete rawLegacy.frame.markedPreview;
      delete rawLegacy.frame.presentationRevision;
      rawLegacy.origin = { sourceEventId: "e2e-historical-saved-original" };
      const brokenLegacy = structuredClone(rawLegacy);
      brokenLegacy.origin.sourceEventId = "e2e-historical-unreadable-original";
      brokenLegacy.frame.frameId = "e2e-historical-unreadable-frame";
      brokenLegacy.frame.image = null; // unreadable input retained, never erased
      historicalEnvelope.state.notesMigration.push(brokenLegacy, rawLegacy);
      const existingIds = historicalEnvelope.state.notes.records.map(note => note.revision.revisionId);
      await writeFile(statePath, JSON.stringify(historicalEnvelope));
      desktop = launch(buildB, "desktop-historical-import.log");
      ({ socket: chrome } = await debugTarget(({ url }) => url.endsWith("/chrome.html")));
      id = await windowId();
      const stagedHistory = await until(localState, state => state.notesMigrationFailures?.[
        brokenLegacy.origin.sourceEventId] && state.notes.records.some(note =>
          note.migration?.origin.sourceEventId === rawLegacy.origin.sourceEventId));
      const stagedLegacy = stagedHistory.notes.records.find(note =>
        note.migration?.origin.sourceEventId === rawLegacy.origin.sourceEventId);
      assert.deepEqual(stagedHistory.annotations, historicalPending, "One failed archive preserves pending work");
      assert.deepEqual(stagedLegacy.migration, rawLegacy, "Raw bytes and original geometry retain exact custody");
      assert.deepEqual(stagedLegacy.revision.views, [], "Unknown historical units cannot produce a fabricated portable view");
      assert.deepEqual(stagedLegacy.revision.legacy.record.localOriginal, rawLegacy.frame);
      assert.equal(stagedLegacy.revision.legacy.record.frame.formatVersion, undefined);
      assert.equal(stagedLegacy.revision.legacy.record.frame.coordinateSpace, undefined);
      assert.equal(stagedLegacy.revision.legacy.record.frame.markedPreview, undefined);
      assert.deepEqual(stagedLegacy.revision.legacy.record.frame.viewport, rawLegacy.frame.viewport);
      assert(existingIds.every(id => stagedHistory.notes.records.some(note => note.revision.revisionId === id)),
        "Historical import cannot remove existing saved originals");
      const lookupStart = displayWrites.length;
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      const importedHistory = await until(localState, state => state.notes.records.find(note =>
        note.revision.revisionId === stagedLegacy.revision.revisionId)?.saveReceipt);
      const lookupWrites = displayWrites.slice(lookupStart);
      const lookupIndex = lookupWrites.findIndex(write => write.type === "notes.list" &&
        write.filter?.legacyFrameId === rawLegacy.frame.frameId);
      const importIndex = lookupWrites.findIndex(write => write.type === "notes.save" &&
        write.revision.revisionId === stagedLegacy.revision.revisionId);
      assert(lookupIndex >= 0 && importIndex > lookupIndex, "Display queries authoritative history before importing a missing original");
      assert(importedHistory.notesMigrationFailures[brokenLegacy.origin.sourceEventId],
        "A valid historical import succeeds independently of the failed record");
      assert.deepEqual(importedHistory.notesMigration.find(item =>
        item.origin.sourceEventId === brokenLegacy.origin.sourceEventId), brokenLegacy,
        "Failed historical input remains available for recovery");

      const primaryControl = process.env.SURF_ACE_TEST_PRIMARY_CONTROL;
      if (primaryControl) {
        ({ socket: chrome } = await debugTarget(({ url }) => url.endsWith("/chrome.html")));
        id = await windowId();
        await toggleLegacyDrawing(secondLabel);
        const stroke = await strokePosition();
        const [joinedSocket] = desktopSockets;
        assert.equal(desktopSockets.size, 1);
        const serviceLog = () => readFile(join(out, "service.log"), "utf8");
        await exec(primaryControl, ["stop"]);
        let queuedAfterLoss;
        try {
          await until(serviceLog, (log) => log.includes('"type":"storeUnavailable"'));
          await drawStroke(stroke, true);
          await toggleLegacyDrawing(secondLabel);
          queuedAfterLoss = await until(async () => (await localState()).annotations.windows.flatMap(({ pending }) => pending)
            .find(({ frame }) => frame?.entryId === loaded.entryId && frame.frameId !== queued.frame.frameId), Boolean);
        } finally {
          await exec(primaryControl, ["start"]);
        }
        const accepted = await until(() => journal.find(({ record }) => record?.sourceEventId === queuedAfterLoss.sourceEventId), Boolean);
        assert(desktopSockets.has(joinedSocket), "The producer should keep the same joined socket during store loss");
        assert.equal(accepted.record.frame.frameId, queuedAfterLoss.frame.frameId);
        await writeFile(join(out, "journal.jsonl"), journal.map((event) => JSON.stringify(event)).join("\n") + "\n");
        console.log("An annotation committed during primary storage loss reached the reader after recovery through the same joined socket.");
      }

      const gapChrome = await debugTarget(({ url }) => url.endsWith("/chrome.html"));
      chrome.close();
      chrome = gapChrome.socket;
      id = await windowId();
      let rejectedFrame;
      rejectFrame = (record) => { rejectedFrame = record; };
      await toggleLegacyDrawing(secondLabel);
      await drawStroke(await strokePosition(), true);
      await toggleLegacyDrawing(secondLabel);
      const gapRead = await until(() => call("read", secondLabel), (value) => value.annotation?.delivery === "gap");
      assert(gapRead.annotation.saved);
      const deliveryGap = await until(() => journal.find(({ record }) => record?.sourceEventId === rejectedFrame.sourceEventId), Boolean);
      assert.equal(deliveryGap.record.kind, "source_gap");
      assert.equal(deliveryGap.record.sourceSequence, rejectedFrame.sourceSequence);
      assert.equal((await screenshot("drawing-after-rejection.png", ["206c9e", "f2654c"], secondLabel, "--include-drawings")).entryId, loaded.entryId);
      console.log("A correlated frame rejection produced a same-sequence journal gap, and read and capture still showed the saved drawing.");

      // specs/notes.md Step 3: the composer holds its own captured view while
      // the pane keeps receiving content. Private drafts support typed text,
      // ink, undo, erase, cancel and park/resume across relaunch. Done is a
      // quiet durable save; Send keeps its exact revision and request through
      // retry; the pane marker and Recent notes reopen saved views and replies.
      {
        const draftsOf = state => state.noteDrafts ?? [];
        const draftById = async draftId => draftsOf(await localState()).find(draft => draft.id === draftId);
        const draftIds = async () => new Set(draftsOf(await localState()).map(draft => draft.id));
        const newDraft = async known => draftsOf(await until(localState, state =>
          draftsOf(state).some(draft => !known.has(draft.id)))).find(draft => !known.has(draft.id));
        const recordOf = async revisionId => (await localState()).notes.records.find(note =>
          note.revision.revisionId === revisionId);
        const outboxIds = async () => (await localState()).notes.records.map(note => note.revision.revisionId);
        const composerText = notes => notes.run('document.getElementById("text").value');
        const composerStatus = notes => notes.run('document.getElementById("status").textContent');
        const recordsBefore = await outboxIds();
        const viewBefore = await call("read", secondLabel);

        let known = await draftIds();
        await pressOverlay(secondLabel, "New note on this view");
        let notes = await composer();
        const original = await newDraft(known);
        assert.equal(original.text, "", "A new note starts with empty text even on a marked view");
        assert.deepEqual(original.frame.strokes, [], "A new note never inherits earlier ink");
        assert.equal(original.frame.entryId, viewBefore.entryId, "The composer captures the pane's current entry");
        assert.equal(original.frame.conversationRef, conversationRef, "The captured view keeps its conversation");
        assert(original.frame.image, "The composer holds a clean captured image");
        await until(() => notes.run('!document.getElementById("tools").hidden'), Boolean);
        assert.equal(await composerText(notes), "");

        await notes.type("Composer typed note");
        await until(() => draftById(original.id), draft => draft?.text === "Composer typed note");
        await notes.ink();
        await until(() => draftById(original.id), draft => draft?.frame.strokes.length === 1);
        await notes.ink(40);
        await until(() => draftById(original.id), draft => draft?.frame.strokes.length === 2);
        const keptStroke = (await draftById(original.id)).frame.strokes[0].strokeId;
        await notes.press("undo");
        await until(() => draftById(original.id), draft => draft?.frame.strokes.length === 1 &&
          draft.frame.strokes[0].strokeId === keptStroke && draft.text === "Composer typed note");
        await notes.press("erase");
        await until(() => draftById(original.id), draft => draft?.frame.strokes.length === 0 &&
          draft.text === "Composer typed note");
        await notes.press("undo");
        await until(() => draftById(original.id), draft => draft?.frame.strokes.length === 1 &&
          draft.frame.strokes[0].strokeId === keptStroke);
        assert.deepEqual(await outboxIds(), recordsBefore, "Private draft writes never enter the Notes outbox");

        // The pane is not locked by the composer: an agent push displays.
        const pushedDuringNote = await call("show", secondLabel, `${siteUrl}?during-note=1`);
        const pushedResult = pushedDuringNote.state === "pending" ? await until(() =>
          call("status", pushedDuringNote.requestId), ({ state }) => ["displayed", "failed"].includes(state)) : pushedDuringNote;
        assert.equal(pushedResult.state, "displayed", "An open composer leaves its source pane free for new content");
        const viewAfterPush = await call("read", secondLabel);
        assert.notEqual(viewAfterPush.entryId, original.frame.entryId);
        await until(() => notes.run('!document.getElementById("new-view").hidden'), Boolean);
        const held = await draftById(original.id);
        assert.equal(held.frame.entryId, original.frame.entryId, "The draft stays on its original captured entry");
        assert.equal(held.frame.image, original.frame.image, "New pane content does not replace the draft's view");
        assert.equal(held.frame.strokes.length, 1);

        // The new view is offered separately and starts empty; Cancel discards only it.
        known = await draftIds();
        await notes.press("capture");
        const offered = await newDraft(known);
        assert.equal(offered.frame.entryId, viewAfterPush.entryId, "Note new view captures the new pane content");
        assert.equal(offered.text, "");
        assert.deepEqual(offered.frame.strokes, []);
        await until(() => notes.run('!document.getElementById("tools").hidden && !document.getElementById("text").value'), Boolean);
        await notes.type("Discard this view");
        await until(() => draftById(offered.id), draft => draft?.text === "Discard this view");
        await notes.press("cancel");
        await until(localState, state => !draftsOf(state).some(draft => draft.id === offered.id));
        assert.deepEqual(await outboxIds(), recordsBefore, "Cancel saves nothing");
        const retained = await draftById(original.id);
        assert.equal(retained.text, "Composer typed note", "Cancel leaves other private drafts intact");
        assert.equal(retained.frame.strokes.length, 1);

        // Park keeps the draft private; closing the window parks too.
        await notes.resume(original.id);
        await until(() => composerText(notes), value => value === "Composer typed note");
        await notes.press("park");
        await until(() => notes.run('document.getElementById("tools").hidden'), Boolean);
        const parked = await draftById(original.id);
        assert.equal(parked.text, "Composer typed note");
        assert.equal(parked.frame.strokes.length, 1);
        known = await draftIds();
        await pressOverlay(secondLabel, "New note on this view");
        const closedDraft = await newDraft(known);
        await until(() => notes.run('!document.getElementById("tools").hidden && !document.getElementById("text").value'), Boolean);
        await notes.type("Parked by closing the window");
        await until(() => draftById(closedDraft.id), draft => draft?.text === "Parked by closing the window");
        await notes.close();
        assert.equal((await draftById(closedDraft.id))?.text, "Parked by closing the window");
        assert.deepEqual(await outboxIds(), recordsBefore, "Parking never saves to the fleet or sends");

        chrome.close();
        await stop(desktop);
        desktop = launch(buildB, "desktop-notes-composer.log");
        // From relaunch to the quiet Done save every wait is bounded and named:
        // a stalled step reports itself, the composer windows the desktop
        // exposes and the private drafts on disk, instead of waiting until the
        // job is canceled. The diagnostic is printed when the limit passes.
        // The same bound names later composer stages too; observe() adds the
        // composer's own state to the evidence when a composer is open.
        const relaunchStep = async (what, operation, timeout = 60_000,
          stage = "After the composer relaunch", observe = () => notes?.probe(composerProbe, 5_000)) => {
          // The deadline is latched before any evidence is collected: once it
          // passes, a late result cannot resume the journey.
          let timer;
          const expired = Symbol("expired");
          const outcome = await Promise.race([
            Promise.resolve().then(operation).then(value => ({ value })),
            new Promise(resolve => { timer = setTimeout(() => resolve(expired), timeout); }),
          ]).finally(() => clearTimeout(timer));
          if (outcome !== expired) return outcome.value;
          // Evidence collection as a whole is bounded and never throws.
          const evidence = await Promise.race([
            Promise.all([
              (async () => {
                const [port] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n");
                const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) });
                // One unparseable target URL must not hide the others.
                return (await response.json()).map(({ type, title, url }) => {
                  try { return { type, title, page: new URL(url).pathname + new URL(url).search }; }
                  catch { return { type, title, url: String(url) }; }
                });
              })().catch(error => `unavailable: ${error}`),
              (async () => draftsOf(await localState()).map(draft => ({ id: draft.id, text: draft.text,
                strokes: draft.frame?.strokes?.length })))().catch(error => `unavailable: ${error}`),
              Promise.resolve().then(observe).catch(error => `unavailable: ${error}`),
            ]).then(([targets, drafts, composerState]) => ({ targets, drafts, composer: composerState ?? null })),
            pause(10_000).then(() => "evidence collection did not finish within 10000ms"),
          ]).catch(error => `evidence collection failed: ${error}`);
          let detail;
          try { detail = JSON.stringify(evidence); } catch (error) { detail = `unserializable evidence: ${error}`; }
          const error = new Error(`${stage}, ${what} did not finish within ${timeout}ms: ${detail}`);
          console.error(error.message);
          throw error;
        };
        ({ socket: chrome } = await relaunchStep("chrome discovery", () => debugTarget(({ url }) => url.endsWith("/chrome.html"))));
        await relaunchStep("fleet reconnect", () => until(() => call("list"), value => value.windows?.[0]?.online));
        const afterRelaunch = await relaunchStep("relaunched private draft read", () => localState());
        assert.deepEqual(draftsOf(afterRelaunch).find(draft => draft.id === original.id), parked,
          "A parked private draft survives relaunch unchanged");
        assert.equal(draftsOf(afterRelaunch).find(draft => draft.id === closedDraft.id)?.text, "Parked by closing the window");
        assert.deepEqual(afterRelaunch.notes.records.map(note => note.revision.revisionId), recordsBefore);

        await relaunchStep("Recent notes from the pane", () => pressOverlay(secondLabel, "Recent notes"));
        notes = await relaunchStep("composer discovery", () => composer());
        await relaunchStep("Resume of the parked draft", () => notes.resume(original.id));
        await relaunchStep("resumed draft text", () => until(() => composerText(notes), value => value === "Composer typed note"));
        assert.equal(await relaunchStep("resumed draft identity", () => notes.run("active?.id")), original.id);
        // The viewer sets the text and active draft before it decodes the
        // captured image; it marks the same draft ready only after painting.
        const resumeDeadline = Date.now() + 30_000;
        const resumePaint = () => notes.probe(`({ ready, active: active?.id, strokes: strokes.length,
          picture: picture ? { width: picture.naturalWidth, height: picture.naturalHeight, sameImage: picture.src === "data:image/png;base64," + active?.frame.image } : null,
          canvas: [document.getElementById("sheet").width, document.getElementById("sheet").height],
          status: document.getElementById("status").textContent, error: document.getElementById("error").textContent })`,
          resumeDeadline - Date.now());
        let resumed, lastResume;
        for (;;) {
          const read = await resumePaint();
          if (read.cdp === "ok") resumed = read.value;
          lastResume = read;
          if (resumed?.ready && resumed.active === original.id) break;
          if (Date.now() >= resumeDeadline) throw new Error(`Resume never readied the same draft within 30000ms: ` +
            `last read ${JSON.stringify({ cdp: lastResume.cdp, error: lastResume.error })}, last state ${JSON.stringify(resumed ?? null)}`);
          await pause(40);
        }
        assert.equal(resumed.strokes, 1, "Resume restores the draft's ink");
        assert(resumed.picture?.width > 0, `Resume paints the draft's captured view: ${JSON.stringify(resumed)}`);
        assert(resumed.picture.sameImage, "Resume paints the draft's original clean image");
        assert.deepEqual(resumed.canvas, [resumed.picture.width, resumed.picture.height], "The sheet takes the captured view's size");
        await relaunchStep("Done press", () => notes.press("done"));
        const doneState = await relaunchStep("quiet Done save", () => until(localState, state =>
          !draftsOf(state).some(draft => draft.id === original.id) &&
          state.notes.records.some(note => !recordsBefore.includes(note.revision.revisionId))));
        const saved = doneState.notes.records.find(note => !recordsBefore.includes(note.revision.revisionId));
        assert.equal(saved.revision.text, "Composer typed note");
        assert.equal(saved.requestId, undefined, "Done never creates a request");
        assert.equal(saved.revision.views.length, 1);
        assert.equal(saved.revision.views[0].origin.entryId, original.frame.entryId, "Done saves the original captured entry");
        assert.equal(saved.revision.views[0].conversationRef, conversationRef);
        assert.deepEqual(saved.revision.views[0].strokes.map(stroke => stroke.strokeId), [keptStroke]);
        assert.equal(saved.assets[saved.revision.views[0].cleanImage.sha256], original.frame.image,
          "The saved clean image is the composer's original capture");
        assert(saved.assets[saved.revision.views[0].markedPreview.sha256], "Done keeps a marked preview");
        assert.equal(draftsOf(doneState).find(draft => draft.id === closedDraft.id)?.text, "Parked by closing the window");
        await until(() => recordOf(saved.revision.revisionId), note => note?.saveReceipt);

        // A blank sheet inherits no pane pixels or routing.
        known = await draftIds();
        await pressOverlay(secondLabel, "Blank sheet");
        const blank = await newDraft(known);
        assert.equal(blank.text, "");
        assert.deepEqual(blank.frame.strokes, []);
        assert.notEqual(blank.frame.entryId, viewAfterPush.entryId, "A blank sheet is not the pane's entry");
        assert.equal(blank.frame.conversationRef, undefined, "A blank sheet inherits no conversation");
        await until(() => draftById(blank.id), draft => !!draft?.frame.image);
        await notes.type("Blank sheet note");
        await until(() => draftById(blank.id), draft => draft?.text === "Blank sheet note");
        await notes.ink();
        await until(() => draftById(blank.id), draft => draft?.frame.strokes.length === 1);
        await notes.press("done");
        const blankSaved = (await until(localState, state => state.notes.records.some(note =>
          note.revision.text === "Blank sheet note"))).notes.records.find(note => note.revision.text === "Blank sheet note");
        assert.equal(blankSaved.requestId, undefined, "Blank sheet Done never creates a request");
        assert.equal(blankSaved.revision.views[0].strokes.length, 1);
        await until(() => recordOf(blankSaved.revision.revisionId), note => note?.saveReceipt);

        // A failed private autosave leaves the newest edits only in the
        // composer. An external pane entry point (Recent notes) must not
        // discard them: the original stays active until a flush succeeds.
        known = await draftIds();
        await pressOverlay(secondLabel, "New note on this view");
        const unflushed = await newDraft(known);
        await notes.type("Saved before the disk failure");
        await until(() => draftById(unflushed.id), draft => draft?.text === "Saved before the disk failure");
        const flushedBefore = await draftById(unflushed.id);
        const recordsBeforeFailure = await outboxIds();
        const newestText = "Saved before the disk failure, edited after it";
        // Same staging path as the stroke-flush fixture, but as a directory:
        // the store's open(…, "w") fails at once with EISDIR rather than stalling.
        await placeStagingBlocker("directory");
        try {
          await notes.type(", edited after it");
          await notes.ink();
          await until(() => notes.run('document.getElementById("error").textContent'), value => /EISDIR/.test(value ?? ""));
          await until(() => notes.run("strokes.length"), count => count === 1);
          assert.deepEqual(await draftById(unflushed.id), flushedBefore, "The failed autosave committed nothing");
          await pressOverlay(secondLabel, "Recent notes");
          await until(() => evaluate("document.body.innerText"), value => /EISDIR/.test(value ?? ""));
          assert.equal(await notes.run("active?.id"), unflushed.id, "A failed flush keeps the original draft active");
          assert.equal(await composerText(notes), newestText, "The newest typed text remains visible");
          assert.equal(await notes.run("strokes.length"), 1, "The newest ink remains visible");
          assert(await notes.run('!document.getElementById("tools").hidden && ready && !document.getElementById("text").disabled'),
            "Editing is restored on the original draft");
          const failedState = await localState();
          assert.deepEqual(draftsOf(failedState).find(draft => draft.id === unflushed.id), flushedBefore,
            "No preview or edit is committed by the failed transition");
          assert.deepEqual(draftsOf(failedState).map(draft => draft.id).sort(), [...known, unflushed.id].sort(),
            "No replacement draft is created");
          assert.deepEqual(failedState.notes.records.map(note => note.revision.revisionId), recordsBeforeFailure,
            "No saved note or request is created");
        } catch (error) {
          await abandonStagingBlockers(error);
        }
        // Store writes cannot unlink the directory, so it is still this test's.
        await removeStagingBlocker("directory");
        await pressOverlay(secondLabel, "Recent notes");
        await until(() => notes.run('document.getElementById("tools").hidden && !active'), Boolean);
        const recovered = await draftById(unflushed.id);
        assert.equal(recovered.text, newestText, "After the fixture clears, the transition flushes the newest text");
        assert.equal(recovered.frame.strokes.length, 1, "and the newest ink");
        assert.deepEqual(await outboxIds(), recordsBeforeFailure, "Recent notes saves no note or request");
        await notes.resume(unflushed.id);
        await until(() => composerText(notes), value => value === newestText);
        await until(() => notes.run("ready && strokes.length === 1"), Boolean);
        await notes.press("cancel");
        await until(localState, state => !draftsOf(state).some(draft => draft.id === unflushed.id));

        // External navigation while Done is still persisting, and that Done
        // later fails. Edits made while autosave fails (staging directory)
        // exist only in the composer and in Done's payload. The existing
        // staging FIFO then holds Done's write (wait_for_partner); opening and
        // closing its reader fails that write with EPIPE. The latest text/ink
        // must stay on the active draft, and an ordinary Done retry saves them.
        known = await draftIds();
        await pressOverlay(secondLabel, "New note on this view");
        const pendingDone = await newDraft(known);
        await notes.type("Pending Done note");
        await until(() => draftById(pendingDone.id), draft => draft?.text === "Pending Done note");
        const persistedPending = await draftById(pendingDone.id);
        const pendingText = "Pending Done note with unsaved edits";
        const recordsBeforePending = await outboxIds();
        const heldStaging = stagingPath;
        let pendingStrokes;
        // Observe the composer's own Notes command seam from the test side:
        // each command's action, payload and settlement. Product code is unchanged.
        assert(await notes.run(`(() => {
          if (typeof command !== "function") return false;
          const send = command;
          window.e2eCommands = [];
          command = input => {
            const entry = { action: input.action, text: input.text, strokes: input.strokes?.length, settled: false };
            window.e2eCommands.push(entry);
            const result = send(input);
            result.then(() => { entry.settled = "resolved"; }, () => { entry.settled = "rejected"; });
            return result;
          };
          return true;
        })()`), "The composer sends Notes commands through its command seam");
        const commandLog = () => notes.run("structuredClone(window.e2eCommands)");
        await placeStagingBlocker("directory");
        try {
          await notes.type(" with unsaved edits");
          await notes.ink();
          await until(() => notes.run('document.getElementById("error").textContent'), value => /EISDIR/.test(value ?? ""));
          pendingStrokes = await until(() => notes.run("strokes.map(stroke => stroke.strokeId)"), ids => ids?.length === 1);
          // Keep the failing directory until the text and ink autosaves have
          // both been rejected and nothing else is outstanding, so the FIFO
          // can only hold Done's write.
          await until(commandLog, log => log.every(entry => entry.settled) &&
            log.some(entry => entry.action === "update" && entry.text === pendingText && entry.strokes === 0 && entry.settled === "rejected") &&
            log.some(entry => entry.action === "update" && entry.text === pendingText && entry.strokes === 1 && entry.settled === "rejected"));
          await until(() => notes.run("Promise.allSettled([...pendingCommands]).then(() => pendingCommands.size)"),
            size => size === 0);
          assert.deepEqual(await draftById(pendingDone.id), persistedPending, "The newest edits are only in the composer");
          await removeStagingBlocker("directory");
          await placeStagingBlocker("fifo");
          // Observe when the external entry point reaches the composer; the
          // product's own navigation preparation still runs unchanged.
          assert(await notes.run(`(() => {
            if (typeof window.prepareNotesNavigation !== "function") return false;
            const prepare = window.prepareNotesNavigation;
            window.prepareNotesNavigation = (...args) => { window.e2eNavigationRequested = true; return prepare(...args); };
            return true;
          })()`), "The composer prepares external navigation");
          await notes.press("done");
          // Done is the composer's only outstanding command, and its Store write is held on the FIFO.
          const doneSent = await until(commandLog, log => log.filter(entry => !entry.settled).length === 1 &&
            log.find(entry => !entry.settled)?.action === "done");
          const doneEntry = doneSent.findIndex(entry => !entry.settled);
          assert.equal(doneSent[doneEntry].text, pendingText, "Done carries the latest text");
          assert.equal(doneSent[doneEntry].strokes, 1, "Done carries the latest ink");
          await until(() => notes.run('pendingCommands.size === 1 && document.getElementById("done").disabled'), Boolean);
          const taskDir = `/proc/${desktop.pid}/task`;
          await until(async () => Promise.all((await readdir(taskDir)).map((thread) =>
            readFile(join(taskDir, thread, "wchan"), "utf8").then((name) => name.trim()).catch(() => ""))),
          (waits) => waits.includes("wait_for_partner"));
          const atBarrier = await commandLog();
          assert.deepEqual(atBarrier.filter(entry => !entry.settled).map(entry => entry.action), ["done"],
            "Done's held write is the only outstanding command when navigation starts");
          await pressOverlay(secondLabel, "Recent notes");
          await until(() => notes.run("window.e2eNavigationRequested === true"), Boolean);
          // Release the held Done writer into a closed pipe: that write fails.
          await (await openFile(heldStaging, "r")).close();
          await until(commandLog, log => log[doneEntry]?.settled === "rejected");
          await until(() => notes.run('document.getElementById("error").textContent'), value => /EPIPE/.test(value ?? ""));
        } catch (error) {
          await abandonStagingBlockers(error);
        }
        // Done's rejection settled after the Store's own cleanup of the FIFO.
        await removeStagingBlocker("fifo");
        await until(() => notes.run('ready && !document.getElementById("done").disabled'), Boolean);
        assert.equal(await notes.run("active?.id"), pendingDone.id, "A failed pending Done keeps its draft active");
        assert.equal(await composerText(notes), pendingText, "A failed pending Done keeps the latest text");
        assert.deepEqual(await notes.run("strokes.map(stroke => stroke.strokeId)"), pendingStrokes,
          "A failed pending Done keeps the latest ink");
        assert.deepEqual(await outboxIds(), recordsBeforePending, "The failed Done saved no note or request");
        assert(await draftById(pendingDone.id), "The private draft survives the failed Done");
        await notes.press("done");
        const retried = (await until(localState, state => !draftsOf(state).some(draft => draft.id === pendingDone.id) &&
          state.notes.records.some(note => note.revision.text === pendingText))).notes.records
          .find(note => note.revision.text === pendingText);
        assert.equal(retried.requestId, undefined, "The retried Done stays quiet");
        assert.deepEqual(retried.revision.views[0].strokes.map(stroke => stroke.strokeId), pendingStrokes);
        // From the retried Done to the saved view's repaint each wait is named
        // and bounded with the composer's own state, like the relaunch steps.
        const savedStep = (what, operation) => relaunchStep(what, operation, 60_000, "In the saved view journey");
        await savedStep("Recent notes after the retried Done", () => pressOverlay(secondLabel, "Recent notes"));
        await savedStep("the retried note in Recent notes", () => until(() => notes.run(`document.getElementById("tools").hidden &&
          state.notes.some(note => note.id === ${JSON.stringify(retried.revision.revisionId)})`), Boolean));

        responder = new WS(address);
        try {
          await savedStep("the responder connection", () => once(responder, "open"));
          await savedStep("the responder hello", () => exchange("hello", { role: "agent", controllerId: "e2e-notes-composer",
            fleetId: null, build: { version: "0.0.0-e2e", commit: process.env.SURF_ACE_BUILD_COMMIT ?? "display-journey", platform: "e2e" },
            capabilities: { actions: [], contentKinds: [], annotations: [], binaryParts: true } }));
          for (const quiet of [saved, blankSaved]) {
            const history = await savedStep("a quiet note's fleet history", () => exchange("notes.get", { noteId: quiet.revision.noteId }));
            assert(history.revisions.some(revision => revision.revisionId === quiet.revision.revisionId),
              "Done is durable in the fleet store");
            assert.deepEqual(history.requests, [], "Composer Done never wakes anyone");
          }

          // Recent notes reopens a saved view together with its replies.
          await savedStep("opening the answered saved view", () => notes.openSaved(pendingSend.revision.revisionId));
          await savedStep("the saved view's replies", () => until(() => notes.run('document.getElementById("replies").textContent'),
            value => value?.includes("The captured view is understood.")));
          assert(await savedStep("the saved view's read-only state",
            () => notes.run('document.getElementById("text").readOnly && !document.getElementById("saved-actions").hidden')));
          // The viewer writes the replies before it decodes the clean image and
          // marks the same saved view ready only after painting it.
          await savedStep("the saved view's repaint", () => until(() => notes.run(`ready &&
            selected?.id === ${JSON.stringify(pendingSend.revision.revisionId)} && !active`), Boolean));
          assert(await savedStep("the saved view's picture read", () => notes.run("picture?.naturalWidth > 0")),
            "The saved view repaints from its own clean image");

          // Explicit Send from the pane marker, offline, then retry.
          partitioned = true;
          for (const socket of desktopSockets) socket.terminate();
          await until(() => call("list"), value => value.windows?.[0]?.online === false);
          await pressOverlay(secondLabel, "Notes");
          await until(() => notes.run(`state.notes.some(note => note.id === ${JSON.stringify(saved.revision.revisionId)})`),
            Boolean); // the pane's Notes marker lists the composer note saved from this pane
          await notes.openSaved(saved.revision.revisionId);
          await until(() => composerText(notes), value => value === "Composer typed note");
          await notes.press("send-saved");
          const pendingComposer = await until(() => recordOf(saved.revision.revisionId), note => note?.requestId);
          assert.deepEqual(pendingComposer.revision, saved.revision, "Send targets the exact saved revision");
          assert.equal(pendingComposer.sendReceipt, undefined);
          await until(() => composerStatus(notes), value => value?.includes("Send pending"));
          await notes.press("retry");
          await until(() => composerStatus(notes), value => value?.includes("Send pending"));
          assert.equal((await recordOf(saved.revision.revisionId)).requestId, pendingComposer.requestId,
            "Retry keeps the request identity");
          partitioned = false;
          for (const socket of desktopSockets) socket.terminate();
          const sentComposer = await until(() => recordOf(saved.revision.revisionId), note => note?.sendReceipt);
          assert.equal(sentComposer.requestId, pendingComposer.requestId);
          assert.deepEqual(sentComposer.revision, saved.revision);
          await until(() => composerStatus(notes), value => value === "Sent · Waiting for agent");
          const sentHistory = await exchange("notes.get", { noteId: saved.revision.noteId });
          assert.deepEqual(sentHistory.requests.filter(request => request.requestId === pendingComposer.requestId)
            .map(request => request.revisionId), [saved.revision.revisionId], "One durable request for the exact revision");
          assert.equal(sentHistory.requests.length, 1, "Retry does not duplicate the request");
          await exchange("notes.accept", { requestId: pendingComposer.requestId, responderId: "e2e-composer-responder" });
          await until(() => composerStatus(notes), value => value === "Accepted by agent");
          await exchange("notes.reply", { requestId: pendingComposer.requestId, responderId: "e2e-composer-responder",
            replyId: "e2e-composer-reply", text: "Composer note answered." });
          await until(() => composerStatus(notes), value => value === "Answered");
          await until(() => notes.run('document.getElementById("replies").textContent'),
            value => value?.includes("Composer note answered."));

          // An edit is a parent-linked child; the sent original and its reply stay.
          known = await draftIds();
          await notes.press("edit");
          const edit = await newDraft(known);
          assert.equal(edit.parent?.revision.revisionId, saved.revision.revisionId);
          assert.equal(edit.text, "Composer typed note");
          assert.equal(edit.frame.strokes.length, 1);
          await notes.ink(80);
          await until(() => draftById(edit.id), draft => draft?.frame.strokes.length === 2);
          await notes.press("done");
          const child = (await until(localState, state => state.notes.records.some(note =>
            note.revision.parentRevisionId === saved.revision.revisionId))).notes.records.find(note =>
            note.revision.parentRevisionId === saved.revision.revisionId);
          assert.equal(child.revision.noteId, saved.revision.noteId, "An edit continues the same note");
          assert.notEqual(child.revision.revisionId, saved.revision.revisionId);
          assert.equal(child.requestId, undefined, "Editing after Send creates no request");
          assert.equal(child.revision.views[0].strokes.length, 2);
          assert.equal(child.revision.views[0].viewId, saved.revision.views[0].viewId, "Edit keeps the saved view identity");
          assert.deepEqual(child.revision.views[0].cleanImage, saved.revision.views[0].cleanImage,
            "Edit keeps the original clean image");
          const sentOriginal = await recordOf(saved.revision.revisionId);
          assert.deepEqual(sentOriginal.revision, saved.revision, "A later edit cannot change what was sent");
          assert.equal(sentOriginal.requestId, pendingComposer.requestId);
          await until(() => recordOf(child.revision.revisionId), note => note?.saveReceipt);
          const editedHistory = await exchange("notes.get", { noteId: saved.revision.noteId });
          assert(editedHistory.revisions.some(revision => revision.revisionId === child.revision.revisionId));
          assert(editedHistory.revisions.some(revision => revision.revisionId === saved.revision.revisionId));
          assert.deepEqual(editedHistory.requests.map(request => [request.requestId, request.revisionId]),
            [[pendingComposer.requestId, saved.revision.revisionId]], "The sent request keeps its original revision");
          assert(editedHistory.replies.some(reply => reply.replyId === "e2e-composer-reply"), "The edit keeps the reply");
          await writeFile(join(out, "notes-composer.json"), JSON.stringify({
            saved: saved.revision, blank: blankSaved.revision, child: child.revision,
            requestId: pendingComposer.requestId, parkedDrafts: draftsOf(await localState()).map(draft => draft.id),
          }, null, 2));
        } finally { responder.close(); }
        await notes.close();
        id = await windowId();
        console.log("The Notes composer kept its captured view while the pane displayed new content, parked private drafts across relaunch, saved quietly on Done and sent its exact revision with one stable request through retry.");
      }

      const beforeClose = await localState();
      const existingChrome = await debugTarget(({ url }) => url.endsWith("/chrome.html"));
      chrome.close();
      chrome = existingChrome.socket;
      partitioned = true;
      for (const socket of desktopSockets) socket.terminate();
      await until(() => call("list"), (value) => value.windows?.[0]?.online === false);
      await evaluate('window.localEdit({ action: "open", windowRef })');
      const newChrome = await debugTarget(({ id, url }) => id !== existingChrome.target.id && url.endsWith("/chrome.html"));
      chrome.close();
      chrome = newChrome.socket;
      // Offline panes share "Pending name". Select this window's stable pane,
      // otherwise a click can open Draw in an older pane while we await this canvas.
      const offlinePane = await until(async () => (await localState()).windows
        .find(({ ref }) => ref === beforeClose.nextRef)?.tree, (tree) => !!tree?.blankEntryId);
      // The new window's chrome page can be selected before chrome.js has
      // registered this pane (run 52919831513 snapshotted it still titled with
      // its URL), and a toggle evaluated then is a silent ReferenceError. Bound
      // every offline Draw step and report the selected renderer, the toggle
      // outcome and canvas readiness at the boundary that failed.
      const offlinePaneId = JSON.stringify(offlinePane.blankEntryId);
      let lastOfflineProbe, lastOfflineToggle;
      // Each request has its own CDP ID and its listener is removed on reply or
      // timeout, so a late reply to an earlier probe can never answer a later
      // probe or the toggle (command() reuses ID 1).
      let offlineRequestId = 1_000_000;
      const offlineCdp = (expression, awaitPromise = false, ms = 5_000) => new Promise((resolve) => {
        const id = ++offlineRequestId;
        const socket = chrome;
        const finish = (value) => {
          clearTimeout(timer);
          socket.removeEventListener("message", reply);
          resolve(value);
        };
        const reply = ({ data }) => {
          const response = JSON.parse(data);
          if (response.id !== id) return;
          if (response.error) finish({ cdp: "error", error: response.error.message });
          else if (response.result.exceptionDetails) finish({ cdp: "exception",
            error: response.result.exceptionDetails.exception?.description ?? response.result.exceptionDetails.text });
          else finish({ cdp: "ok", value: response.result.result.value });
        };
        const timer = setTimeout(() => finish({ cdp: "no response" }), ms);
        socket.addEventListener("message", reply);
        try {
          socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise } }));
        } catch (error) { finish({ cdp: "send failed", error: String(error) }); }
      });
      async function offlineReady(what, ready, ms = 30_000) {
        const deadline = Date.now() + ms;
        for (;;) {
          lastOfflineProbe = await offlineCdp(`({ title: document.title, readyState: document.readyState,
            toggle: typeof toggleDrawing, pane: typeof rects === "object" && rects.has(${offlinePaneId}),
            drawings: typeof drawings === "object" ? drawings.size : null, toggling: typeof toggling === "object" ? toggling.size : null,
            canvas: (() => {
              const canvas = document.querySelector("canvas.drawing");
              if (!canvas) return null;
              const rect = canvas.getBoundingClientRect();
              return { stroke: [rect.x + 45, rect.y + 125], width: rect.width, height: rect.height };
            })() })`);
          if (lastOfflineProbe.cdp === "ok" && ready(lastOfflineProbe.value)) return lastOfflineProbe.value;
          if (Date.now() > deadline) throw new Error(`Offline window: ${what} not reached: ` + JSON.stringify({
            selected: { id: newChrome.target.id, title: newChrome.target.title, url: newChrome.target.url },
            paneViewId: offlinePane.blankEntryId, probe: lastOfflineProbe, toggle: lastOfflineToggle }));
          await pause(100);
        }
      }
      async function offlineToggle() {
        await offlineReady("chrome registered this pane", value => value.toggle === "function" && value.pane);
        lastOfflineToggle = await offlineCdp(`toggleDrawing(${offlinePaneId}).then(() => "settled")`, true, 30_000);
        if (lastOfflineToggle.cdp !== "ok") throw new Error("Offline window: Draw toggle failed: " + JSON.stringify({
          selected: { id: newChrome.target.id, url: newChrome.target.url }, paneViewId: offlinePane.blankEntryId, toggle: lastOfflineToggle }));
      }
      async function offlineCanvas() {
        // The stroke position comes from the same bounded probe that saw the canvas.
        return (await offlineReady("drawing canvas", value => value.canvas?.width > 0 && value.canvas.height > 0)).canvas.stroke;
      }
      await writeFile(join(out, "offline-window-targets.json"), JSON.stringify({
        paneViewId: offlinePane.blankEntryId,
        targets: (await targetList()).map(({ id, title, url }) => ({ id, title, url })),
      }, null, 2));
      console.log("Offline window: opening Draw on its stable pane ID.");
      await offlineToggle();
      const offlineStroke = await offlineCanvas();
      console.log("Offline window: its drawing canvas is ready.");
      await drawStroke(offlineStroke, true);
      await offlineToggle();
      console.log("Offline window: Done clicked; waiting for its durable frame.");
      const closedSource = await until(async () => {
        const state = await localState();
        const window = state.windows.find(({ ref }) => ref === beforeClose.nextRef);
        const source = state.annotations.windows.find(({ windowRef }) => windowRef === window?.ref);
        const completed = source?.pending.find(({ kind }) => kind === "frame_commit");
        return completed && { windowRef: window.ref, paneRef: completed.paneRef, eventId: completed.sourceEventId };
      }, Boolean);
      console.log("Offline window: its frame is durable; reopening Draw before final close.");
      // Explicit final close retains its original behavior even while a new draft is open.
      await offlineToggle();
      await drawStroke(await offlineCanvas(), true);
      assert(await evaluate('Boolean(document.querySelector("canvas.drawing"))'));
      // Closing destroys this renderer. Do not await its IPC promise through CDP;
      // the persisted window/release state below is the observable completion.
      await evaluate('void window.localEdit({ action: "close", windowRef, paneRef: [...rects.keys()][0] })');
      await until(localState, (state) => !state.windows.some(({ ref }) => ref === closedSource.windowRef) &&
        [closedSource.windowRef, closedSource.paneRef].every((ref) => state.releases.some((release) => release.ref === ref && release.assignment === null)));
      console.log("Offline window: final close preserved the frame and released its local identities.");
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      const closed = await until(() => journal.find(({ record }) => record?.sourceEventId === closedSource.eventId), Boolean);
      assert.equal(closed.record.source.windowId, null);
      assert.equal(closed.record.source.paneId, null);
      await writeFile(join(out, "journal.jsonl"), journal.map((event) => JSON.stringify(event)).join("\n") + "\n");
      console.log("Done in a never-claimed window survived final close. Its null window and pane releases qualified the preserved frame for the public journal.");
      await stop(observer);
    } finally {
      chrome.close();
    }
  }

  const gatedUrl = `http://127.0.0.1:${site.address().port}/gated`;
  await call("show", label, `${gatedUrl}?paint`);
  await until(() => gatedPage, Boolean);
  const delayedPath = join(out, "delayed-new-entry.png");
  const delayed = await call("capture", label, "--out", delayedPath);
  assert.equal(delayed.state, "pending");
  assert.equal((await call("status", delayed.requestId)).state, "pending");
  gatedPage.writeHead(200, { "content-type": "text/html" });
  gatedPage.end(`<!doctype html><title>Delayed entry</title><style>body{background:#356627}</style><h1>New entry</h1>`);
  const delayedDone = await until(() => call("status", delayed.requestId), ({ state }) => state !== "pending");
  assert.equal(delayedDone.state, "displayed");
  pixelEvidence.inspectScreenshotPixels((await readFile(delayedPath)).toString("base64"), ["356627"]);
  gatedPage = undefined;

  const gated = await call("show", label, `${gatedUrl}?crash`);
  await until(() => gatedPage, Boolean);
  const interrupted = await call("capture", label, "--out", join(out, "interrupted.png"));
  assert.equal(interrupted.state, "pending");
  const statePath = join(profile, "outbound", "installation.json");
  const reserved = await until(async () => {
    const { state } = JSON.parse(await readFile(statePath, "utf8"));
    return Object.values(state.receipts).find((receipt) => receipt.requestId === interrupted.requestId)?.captureReservation;
  }, Boolean);
  assert.equal(reserved.entryId, (await call("inspect", label)).entryId);
  assert(gated.requestId);
  const crashed = once(desktop, "exit");
  desktop.kill("SIGKILL");
  await crashed;
  gatedPage.end();
  desktop = launch(buildB, "desktop-capture-recovery.log");
  await until(() => call("list"), (value) => value.windows?.[0]?.online);
  if (xdotool) {
    const x = (...args) => exec(xdotool, args);
    const id = (await x("search", "--name", "Surf Ace")).stdout.trim().split("\n").at(-1);
    await x("windowsize", id, "904", "680");
    await until(() => call("read", label), ({ viewport }) => viewport?.width > reserved.viewport.width);
  }
  assert.equal((await call("inspect", label)).entryId, reserved.entryId);
  const oldCapture = await call("status", interrupted.requestId);
  assert.equal(oldCapture.state, "failed");
  assert.equal(oldCapture.code, "capture_unavailable");
  assert.match(oldCapture.message, /original capture frame is unavailable after relaunch/);
  await assert.rejects(stat(join(out, "interrupted.png")), { code: "ENOENT" });
  gatedPage?.end();

  const rollback = process.env.SURF_ACE_TEST_ROLLBACK;
  if (rollback === "1" || rollback === "quarantine") {
    const before = await call("list");
    const extra = before.windows[0].panes.find((item) => item.paneId !== pane.paneId);
    assert(extra, "The rollback exercise requires the X11 proof's second pane");
    const extraLabel = `${first.windowLabel}${extra.paneLabel}`;
    const snapshot = await readFile(statePath);
    const savedState = JSON.parse(snapshot).state;
    const saved = (await call("inspect", extraLabel)).entryId;
    await call("close", extraLabel);
    await until(() => call("list"), (value) => value.windows?.[0]?.panes.length === 1);
    let newerReservation, newEntry;
    if (rollback === "1") {
      let lost;
      dropAssignment = (message) => {
        if (message.type !== "assign" || message.windows.length !== 2) return false;
        lost = message;
        dropAssignment = undefined;
        return true;
      };
      await call("open", label);
      const current = await until(() => call("list"), (value) => value.windows?.length === 2 && value.windows.every((window) => window.online));
      newerReservation = current.windows.find((window) => window.windowId !== first.windowId);
      const replayed = lost.windows.find((window) => window.windowId !== first.windowId);
      assert.equal(newerReservation.windowId, replayed.windowId);
      assert.equal(newerReservation.panes[0].paneId, replayed.panes[0].paneId);
      await writeFile(join(out, "lost-assignment.json"), JSON.stringify({ lost, replayed: newerReservation }) + "\n");
    }
    await stop(desktop);
    await writeFile(statePath, snapshot);
    if (rollback === "1") partitioned = true;
    desktop = launch(buildB, "desktop-rollback.log");
    const rollbackTrace = async () => (await readFile(join(out, "desktop-rollback.log"), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    }))
      .split("\n").filter((line) => line.startsWith("{") && line.endsWith("}")).map((line) => JSON.parse(line));
    if (rollback === "1") {
      const x = (...args) => exec(xdotool, args);
      await until(async () => (await rollbackTrace()).find(({ type }) => type === "badgeTrace"), Boolean);
      const windowIds = async () => (await x("search", "--name", "^Surf Ace$").catch(() => ({ stdout: "" })))
        .stdout.trim().split("\n").filter(Boolean);
      await until(windowIds, (ids) => ids.length === 1);
      const oldChrome = await debugTarget(({ url }) => url.endsWith("/chrome.html"));
      await command(oldChrome.socket, "Runtime.evaluate", { expression: 'window.localEdit({ action: "open", windowRef })' });
      oldChrome.socket.close();
      const offlineUrl = `${siteUrl}?distinct-offline=1`;
      const newChrome = await debugTarget(({ url, id }) => url.endsWith("/chrome.html") && id !== oldChrome.target.id);
      const expression = `(() => {
        const paneRef = [...rects.keys()][0];
        if (!paneRef || windowRef !== ${JSON.stringify(savedState.nextRef)}) return false;
        void window.localEdit({ action: "url", windowRef, paneRef, url: ${JSON.stringify(offlineUrl)} });
        return true;
      })()`;
      await until(() => command(newChrome.socket, "Runtime.evaluate", { expression, returnByValue: true }), ({ result }) => result.value === true);
      newChrome.socket.close();
      newEntry = await until(async () => {
        const { state } = JSON.parse(await readFile(statePath, "utf8"));
        const next = state.windows.find(({ ref }) => ref === savedState.nextRef);
        return next?.tree.history.find(({ url }) => url === offlineUrl);
      }, Boolean);
      partitioned = false;
      for (const socket of desktopSockets) socket.terminate();
      const recovered = await until(() => call("list"), (value) => value.windows?.[0]?.online && value.windows[0].panes.length === 2);
      assert.equal(recovered.windows[0].windowId, first.windowId);
      const replacement = recovered.windows[0].panes.find((item) => item.paneId !== pane.paneId);
      assert.notEqual(replacement.paneId, extra.paneId);
      const reboundLabel = `${first.windowLabel}${replacement.paneLabel}`;
      assert.equal((await call("inspect", reboundLabel)).entryId, saved);
      const repaired = recovered.windows.find(({ windowId }) => windowId !== first.windowId && windowId !== newerReservation.windowId);
      assert(repaired);
      assert.notEqual(repaired.panes[0].paneId, newerReservation.panes[0].paneId);
      const repairedLabel = `${repaired.windowLabel}${repaired.panes[0].paneLabel}`;
      const idFor = async (windowLabel) => until(() => x("search", "--name", `^Surf Ace · ${windowLabel}$`)
        .then(({ stdout }) => stdout.trim().split("\n").at(-1)).catch(() => null), Boolean);
      const oldId = await idFor(first.windowLabel);
      const repairedId = await idFor(repaired.windowLabel);
      await x("windowmove", oldId, "0", "0", "windowsize", oldId, "780", "680");
      await x("windowmove", repairedId, "800", "0", "windowsize", repairedId, "780", "680");
      await until(() => call("read", reboundLabel), (observed) => observed.viewport?.width === 388);
      await until(() => call("read", repairedLabel), (observed) => observed.viewport?.width === 780);
      assert.equal((await screenshot("rollback-restored.png", ["206c9e"], reboundLabel)).entryId, saved);
      assert.equal((await screenshot("distinct-offline.png", ["206c9e"], repairedLabel)).entryId, newEntry.entryId);
      console.log("A rolled-back snapshot recovered its retired pane with a fresh ID. A new offline window colliding with newer live refs also kept its own content and received distinct IDs.");
    } else {
      const blocked = await until(async () => (await rollbackTrace()).find((event) => event.type === "inventoryReconciliation"), Boolean);
      assert.equal(blocked.code, "stale_inventory");
      assert.equal((await call("list")).windows[0].online, false);
      const { state } = JSON.parse(await readFile(statePath, "utf8"));
      assert(JSON.stringify(state.windows).includes(saved));
      assert.equal((await rollbackTrace()).filter(({ message }) => message?.type === "announce").length, 1);
      console.log("An older snapshot stayed unnamed and kept local content when the service lacked the accepted-revision recovery detail.");
    }
    const traces = (await rollbackTrace()).filter((event) => event.type === "badgeTrace");
    assert(traces.every((trace) => trace.windows.every((window) => window.panes.every((item) => item.paneId !== extra.paneId))));
  }
  console.log("Real service and CLI drove protected Chromium, immediate binary PDF capture, and receipt/history restoration across clean quit.");
  if (process.env.SURF_ACE_TEST_XDOTOOL) console.log("Native X11 pointer and keyboard input reached the page; resize changed actual capture geometry.");
} finally {
  await Promise.all([...children].map(stop));
  for (const socket of desktopSockets) socket.terminate();
  desktopProxy?.close();
  proxyHTTP?.close();
  site.closeAllConnections();
  site.close();
}
