import { app, dialog, Menu, protocol } from "electron";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve as absolute } from "node:path";
import { fileURLToPath } from "node:url";
import { Fleet, type Command } from "./fleet.js";
import {
  Store, type Entry, type Pane, type Receipt, type State, type Target, changeInventory, closePane,
  closeWindow, createWindow, current, locate, makeEntry, panes, resolve, sameTarget, split,
} from "./model.js";
import { type LocalEdit, Views } from "./views.js";

const root = absolute(process.env.SURF_ACE_DEMO_STATE ?? join(app.getPath("appData"), "Surf Ace Demo"));
mkdirSync(root, { recursive: true });
app.setPath("userData", root);
protocol.registerSchemesAsPrivileged([
  { scheme: "surf-view", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const directory = fileURLToPath(new URL("..", import.meta.url));
let store: Store;
let views: Views;
let fleet: Fleet;
const inFlight = new Map<string, Target>();

function historyEdit(state: State, pane: Pane, entry?: Entry, delta = 0) {
  if (entry) {
    pane.history.push(entry);
    pane.index = pane.history.length - 1;
  } else {
    const next = pane.index + delta;
    if (next < 0 || next >= pane.history.length) return;
    pane.index = next;
  }
  for (const receipt of Object.values(state.receipts)) {
    if (receipt.paneRef !== pane.ref || receipt.entryId === current(pane)?.entryId) continue;
    if ((receipt.action === "show" || receipt.action === "capture") &&
        (receipt.state === "pending" || receipt.state === "committed" || receipt.state === "loaded")) {
      receipt.state = "superseded";
    }
  }
}

function refresh() {
  views.redraw();
  fleet.changed();
}

function keyOf(command: Command) {
  return JSON.stringify([command.controllerId, command.requestId]);
}

function finishClosedWork(state: State) {
  const activePanes = new Set(state.windows.flatMap(({ tree }) => panes(tree).map(({ ref }) => ref)));
  for (const receipt of Object.values(state.receipts)) {
    const unfinished = receipt.state === "pending" || receipt.state === "committed" || receipt.state === "loaded";
    if (unfinished && receipt.paneRef && !activePanes.has(receipt.paneRef) &&
        (receipt.action === "show" || receipt.action === "capture")) receipt.state = "superseded";
  }
}

async function localEdit(edit: LocalEdit) {
  let entry: Entry | undefined;
  if (edit.action === "url") entry = makeEntry({ kind: "url", url: edit.url });
  if (edit.action === "pdf") {
    const picked = await dialog.showOpenDialog({
      properties: ["openFile"], filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (picked.canceled) return;
    entry = { kind: "pdf", entryId: randomUUID() };
    await store.writeAsset(entry.entryId, await readFile(picked.filePaths[0]));
  }
  await store.order(async () => {
    const state = structuredClone(store.state);
    if (edit.action === "open") {
      changeInventory(state);
      createWindow(state);
    } else if (edit.action === "closeWindow") {
      const window = state.windows.find(({ ref }) => ref === edit.windowRef);
      if (!window) return;
      closeWindow(state, window);
      finishClosedWork(state);
    } else if ("paneRef" in edit) {
      const target = locate(state, edit.windowRef, edit.paneRef);
      if (!target) return;
      if (edit.action === "close") {
        closePane(state, target.window, target.pane);
        finishClosedWork(state);
      } else if (edit.action === "split") {
        changeInventory(state);
        target.window.tree = split(state, target.window.tree, target.pane.ref);
      } else {
        historyEdit(state, target.pane, entry, edit.action === "back" ? -1 : 1);
      }
    }
    await store.save(state);
    views.setError("");
    refresh();
  });
}

function resultFor(message: Command, state: "failed" | "pending" | "not_committed", reason?: string) {
  return { controllerId: message.controllerId, requestId: message.requestId, state, message: reason };
}

async function wireReceipt(message: Command, receipt: Receipt) {
  if (!sameTarget(receipt.target, message.target)) {
    return resultFor(message, "failed", "Request belongs to a different assignment");
  }
  const { target: _target, paneRef: _pane, action: _action, capture, ...fields } = receipt;
  if (!capture) return fields;
  const png = (await readFile(store.assetPath(capture.asset))).toString("base64");
  return { ...fields, png, width: capture.width, height: capture.height };
}

async function command(message: Command) {
  const { controllerId, requestId, target, action } = message;
  const key = keyOf(message);
  const existing = store.state.receipts[key];
  if (existing) return wireReceipt(message, existing);
  const pending = () => {
    const active = inFlight.get(key);
    if (!active) return;
    return sameTarget(active, target) ? resultFor(message, "pending") :
      resultFor(message, "failed", "Request belongs to a different assignment");
  };
  const active = pending();
  if (active) return active;

  if (message.type === "status") {
    // Absence is a reconciliation result, so establish it in local order.
    return store.order(() => {
      const receipt = store.state.receipts[key];
      return receipt ? wireReceipt(message, receipt) : pending() ?? resultFor(message, "not_committed");
    });
  }

  if (action === "inspect") {
    const found = resolve(store.state, target);
    if (!found) return resultFor(message, "failed", "The resolved assignment is no longer live");
    return { controllerId, requestId, state: "committed", history: found.pane.history, entryId: current(found.pane)?.entryId ?? null };
  }

  inFlight.set(key, target);
  const execution = store.order(() => commitCommand(message, key)).finally(() => inFlight.delete(key));
  if (action === "capture") {
    void execution.catch((error) => views.setError("Could not save capture receipt · " + String(error)));
    return resultFor(message, "pending");
  }
  return wireReceipt(message, await execution);
}

async function commitCommand(message: Command, key: string) {
  const { controllerId, requestId, target, action } = message;
  const state = structuredClone(store.state);
  const found = resolve(state, target);
  const receipt: Receipt = { controllerId, requestId, target, action, state: "committed" };
  if (!found) {
    receipt.state = "failed";
    receipt.message = "The resolved assignment is no longer live";
  } else {
    const { pane, window } = found;
    receipt.paneRef = pane.ref;
    switch (action) {
      case "show": {
        let entry: Entry;
        try {
          entry = makeEntry(message.args);
        } catch (error) {
          receipt.state = "failed";
          receipt.message = String(error);
          break;
        }
        if (entry.kind === "pdf") {
          await store.writeAsset(entry.entryId, Buffer.from(message.args.data!, "base64"));
        }
        historyEdit(state, pane, entry);
        receipt.entryId = entry.entryId;
        break;
      }
      case "open":
        changeInventory(state);
        createWindow(state);
        receipt.revision = state.revision;
        break;
      case "split":
        changeInventory(state);
        window.tree = split(state, window.tree, pane.ref);
        receipt.revision = state.revision;
        break;
      case "close":
        closePane(state, window, pane);
        finishClosedWork(state);
        receipt.revision = state.revision;
        break;
      case "capture":
        receipt.state = "pending";
        receipt.entryId = current(pane)?.entryId ?? null;
        break;
      default:
        receipt.state = "failed";
        receipt.message = `Unsupported action: ${action}`;
    }
  }
  state.receipts[key] = receipt;
  await store.save(state);
  refresh();
  if (receipt.action === "capture" && receipt.state === "pending") void finishCapture(key, receipt);
  return receipt;
}

async function finishCapture(key: string, receipt: Receipt) {
  let update: Partial<Receipt>;
  try {
    const image = await views.capture(receipt.paneRef!, receipt.entryId ?? null);
    const asset = randomUUID();
    await store.writeAsset(asset, image.bytes);
    update = { state: "displayed", capture: { asset, width: image.width, height: image.height } };
  } catch (error) {
    update = { state: "failed", message: String(error) };
  }
  await store.order(async () => {
    const state = structuredClone(store.state);
    if (state.receipts[key]?.state !== "pending") return;
    Object.assign(state.receipts[key], update);
    await store.save(state);
  }).catch((error) => views.setError("Could not save capture receipt · " + String(error)));
}

function handleAssets() {
  const chrome = new Set(["chrome.html", "chrome.css", "chrome.js", "empty.html", "pdf.html", "pdf.js"]);
  const mime: Record<string, string> = { html: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript", wasm: "application/wasm", pdf: "application/pdf" };
  protocol.handle("surf-view", async (request) => {
    const path = new URL(request.url).pathname.slice(1);
    let file: string;
    if (chrome.has(path)) {
      file = join(directory, "ui", path);
    } else if (/^pdfjs\/pdf(?:\.worker)?\.mjs$/.test(path)) {
      file = join(directory, "node_modules/pdfjs-dist/build", path.slice(6));
    } else if (/^(fonts|cmaps|wasm)\/[\w.-]+$/.test(path) && !path.endsWith("/..")) {
      const resources = path.startsWith("fonts/") ? path.replace("fonts/", "standard_fonts/") : path;
      file = join(directory, "node_modules/pdfjs-dist", resources);
    } else if (/^assets\/[0-9a-f-]+$/.test(path)) {
      file = store.assetPath(path.slice(7));
      try {
        return new Response(Uint8Array.from(await readFile(file)), { headers: { "content-type": mime.pdf } });
      } catch {
        return new Response("Saved PDF unavailable", { status: 404 });
      }
    } else {
      return new Response("Viewer resource unavailable", { status: 404 });
    }
    try {
      return new Response(Uint8Array.from(await readFile(file)), {
        headers: { "content-type": mime[file.split(".").at(-1)!] ?? "application/octet-stream" },
      });
    } catch {
      return new Response("Viewer resource unavailable", { status: 404 });
    }
  });
}

app.on("window-all-closed", () => {
  // Keep the installation reachable for retirement confirmation and receipts.
});
app.on("activate", () => {
  if (!store || store.state.windows.length) return;
  void localEdit({ action: "open", windowRef: "" }).catch((error) => views.setError(String(error)));
});
app.on("before-quit", () => {
  if (views) views.quitting = true;
  fleet?.stop();
});

async function start() {
  await app.whenReady();
  store = await Store.restore(root);
  handleAssets();
  views = new Views(() => store.state, localEdit, (event) => {
    void store.order(async () => {
      const state = structuredClone(store.state);
      let changed = false;
      for (const receipt of Object.values(state.receipts)) {
        if (receipt.action !== "show" || receipt.paneRef !== event.paneRef || receipt.entryId !== event.entryId ||
            receipt.state === "superseded") continue;
        if (receipt.state === "displayed" && event.phase === "loaded") continue;
        receipt.state = event.phase;
        receipt.message = event.message;
        changed = true;
      }
      if (changed) await store.save(state);
    }).catch((error) => views.setError("Could not save viewer receipt · " + String(error)));
  });
  const menu = Menu.buildFromTemplate([
    { label: "Surf Ace", submenu: [
      { label: "New Window", accelerator: "CommandOrControl+N", click: () => {
        void localEdit({ action: "open", windowRef: "" }).catch((error) => views.setError(String(error)));
      } },
      { role: "quit" },
    ] },
    { role: "editMenu" },
  ]);
  Menu.setApplicationMenu(menu);
  fleet = new Fleet(
    store, process.env.SURF_ACE_DEMO_URL, command, (status) => views.setStatus(status), () => views.present(),
    app.commandLine.getSwitchValue("move-to") || undefined,
  );
  await views.present();
  fleet.start();
  for (const [key, receipt] of Object.entries(store.state.receipts)) {
    if (receipt.action === "capture" && receipt.state === "pending") void finishCapture(key, receipt);
  }
}

if (app.requestSingleInstanceLock()) {
  void start().catch((error: unknown) => {
    console.error(error);
    app.exit(1);
  });
} else {
  app.quit();
}
