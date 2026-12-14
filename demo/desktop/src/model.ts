import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

export type Entry = { entryId: string; kind: "url"; url: string } |
  { entryId: string; kind: "pdf" };
export type Pane = {
  ref: string;
  history: Entry[];
  index: number;
};
export type Tree = Pane | { first: Tree; second: Tree; axis: "x" | "y" };
export type LocalWindow = { ref: string; tree: Tree };
export type Target = {
  fleetId: string;
  installationId: string;
  windowId: string;
  windowGeneration: number;
  paneId: string;
  paneGeneration: number;
};
export type PaneName = { ref: string; paneId: string; paneLabel: number; paneGeneration: number };
export type WindowName = {
  ref: string;
  windowId: string;
  windowLabel: string;
  windowGeneration: number;
  panes: PaneName[];
};
export type Receipt = {
  controllerId: string;
  requestId: string;
  target: Target;
  paneRef?: string;
  action: string;
  state: "pending" | "committed" | "loaded" | "displayed" | "failed" | "superseded";
  entryId?: string | null;
  history?: Entry[];
  revision?: number;
  capture?: { asset: string; width: number; height: number };
  message?: string;
};
export type State = {
  nextRef: number;
  revision: number;
  windows: LocalWindow[];
  releases: { ref: string }[];
  confirmed: number;
  binding?: { fleetId: string; installationId: string; url: string };
  previousReleases: Record<string, { ref: string }[]>;
  names: WindowName[];
  receipts: Record<string, Receipt>;
};

function makeRef(state: State) {
  return String(state.nextRef++);
}

function createPane(state: State): Pane {
  return { ref: makeRef(state), history: [], index: -1 };
}

export function createWindow(state: State) {
  const window = { ref: makeRef(state), tree: createPane(state) };
  state.windows.push(window);
  return window;
}

export function panes(tree: Tree): Pane[] {
  return "ref" in tree ? [tree] : [...panes(tree.first), ...panes(tree.second)];
}

export function split(state: State, tree: Tree, ref: string, depth = 0): Tree {
  if ("ref" in tree) {
    return tree.ref === ref
      ? { first: tree, second: createPane(state), axis: depth % 2 === 0 ? "x" : "y" }
      : tree;
  }
  return { ...tree, first: split(state, tree.first, ref, depth + 1), second: split(state, tree.second, ref, depth + 1) };
}

export function remove(tree: Tree, ref: string): Tree | undefined {
  if ("ref" in tree) return tree.ref === ref ? undefined : tree;
  const first = remove(tree.first, ref);
  const second = remove(tree.second, ref);
  return first && second ? { ...tree, first, second } : first ?? second;
}

export function changeInventory(state: State) {
  if (state.confirmed === state.revision) state.releases = [];
  state.revision++;
}

export function closePane(state: State, window: LocalWindow, pane: Pane) {
  const tree = remove(window.tree, pane.ref);
  if (!tree) {
    closeWindow(state, window);
    return;
  }
  changeInventory(state);
  state.releases.push({ ref: pane.ref });
  window.tree = tree;
  const names = state.names.find((entry) => entry.ref === window.ref);
  if (names) names.panes = names.panes.filter((entry) => entry.ref !== pane.ref);
}

export function closeWindow(state: State, window: LocalWindow) {
  changeInventory(state);
  state.releases.push({ ref: window.ref }, ...panes(window.tree).map(({ ref }) => ({ ref })));
  state.names = state.names.filter(({ ref }) => ref !== window.ref);
  state.windows = state.windows.filter(({ ref }) => ref !== window.ref);
}

export function locate(state: State, windowRef: string, paneRef: string) {
  const window = state.windows.find(({ ref }) => ref === windowRef);
  const pane = window && panes(window.tree).find(({ ref }) => ref === paneRef);
  return window && pane ? { window, pane } : undefined;
}

export function resolve(state: State, target: Target) {
  if (state.binding?.fleetId !== target.fleetId || state.binding.installationId !== target.installationId) return;
  const name = state.names.find((entry) => entry.windowId === target.windowId && entry.windowGeneration === target.windowGeneration);
  const paneName = name?.panes.find((entry) => entry.paneId === target.paneId && entry.paneGeneration === target.paneGeneration);
  return name && paneName ? locate(state, name.ref, paneName.ref) : undefined;
}

export function sameTarget(a: Target, b: Target) {
  return a.fleetId === b.fleetId && a.installationId === b.installationId &&
    a.windowId === b.windowId && a.windowGeneration === b.windowGeneration &&
    a.paneId === b.paneId && a.paneGeneration === b.paneGeneration;
}

export function current(pane: Pane) {
  return pane.history[pane.index];
}

async function atomicFile(path: string, data: string | Uint8Array) {
  const staging = path + ".new";
  try {
    const handle = await open(staging, "w");
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(staging, path);
  } catch (error) {
    await unlink(staging).catch(() => {});
    throw error;
  }
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

type Document = Pick<State, "nextRef" | "windows">;
type Installation = { root: string; inode: string; state: State };

function document({ nextRef, windows }: State): Document {
  return { nextRef, windows };
}

async function readJSON<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export class Store {
  private tail = Promise.resolve();
  private constructor(readonly path: string, private inode: string, public state: State) {}

  static async restore(path: string) {
    await mkdir(join(path, "assets"), { recursive: true });
    const root = await realpath(path);
    const inode = (await stat(root, { bigint: true })).ino.toString();
    const installation = await readJSON<Installation>(join(root, "installation.json"));
    const saved = await readJSON<Document>(join(root, "state.json"));
    if (installation?.root === root && installation.inode === inode) {
      // The local transaction is authoritative after a crash between its
      // commit and portable export, or after an old document was copied back.
      const store = new Store(root, inode, installation.state);
      if (JSON.stringify(saved) !== JSON.stringify(document(store.state))) await store.exportDocument();
      return store;
    }

    // A document copied to a new installation carries content and layout
    // only. An installation record copied to a different root has no custody.
    const state: State = {
      nextRef: saved?.nextRef ?? 1, windows: saved?.windows ?? [],
      revision: 1, confirmed: 0, releases: [], previousReleases: {}, names: [], receipts: {},
    };
    if (!saved || !state.windows.length) createWindow(state);
    const store = new Store(root, inode, state);
    await store.save(state, true);
    return store;
  }

  order<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async save(state: State, exportDocument = false) {
    const file = join(this.path, "installation.json");
    const serialized = JSON.stringify({ root: this.path, inode: this.inode, state } satisfies Installation);
    const exportChanged = exportDocument || JSON.stringify(document(this.state)) !== JSON.stringify(document(state));
    try {
      await atomicFile(file, serialized);
    } catch (error) {
      // A directory sync error can follow rename. Reconcile the visible file
      // before another operation is allowed to use the previous revision.
      if (await readFile(file, "utf8").catch(() => "") === serialized) this.state = state;
      throw error;
    }
    this.state = state;
    if (exportChanged) await this.exportDocument();
  }

  private async exportDocument() {
    await atomicFile(join(this.path, "state.json"), JSON.stringify(document(this.state))).catch((error) => {
      // The local commit is already durable. Rebuild the portable projection
      // from that commit on the next launch.
      console.error("Desktop document export:", String(error));
    });
  }

  assetPath(id: string) {
    return join(this.path, "assets", id);
  }

  async writeAsset(id: string, bytes: Uint8Array) {
    await atomicFile(this.assetPath(id), bytes);
  }
}

export function makeEntry(args: { kind?: string; url?: string; data?: string }): Entry {
  const entryId = randomUUID();
  if (args.kind === "pdf" && typeof args.data === "string") return { entryId, kind: "pdf" };
  if (args.kind === "url" && typeof args.url === "string") {
    const url = new URL(args.url);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return { entryId, kind: "url", url: url.href };
    }
  }
  throw new Error("Show requires an HTTP(S) URL or PDF data.");
}
