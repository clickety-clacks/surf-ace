import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Layout, PaneKey, SavedAssignment, Target, Viewport, WindowAssignment, PaneAssignment } from "@surf-ace/protocol/outbound";
import type { BlobInfo } from "./transfers.js";
import type { NativeTarget } from "./appliance-host.js";
import { emptyAnnotationOutbox, finalizeWindow, reparentUnsubmittedAnnotations, type AnnotationOutboxState, type CompletedAnnotationFrame } from "./annotations/outbox.js";

export type { Layout, PaneKey, Target, Viewport };
export type WindowName = WindowAssignment;
type PaneName = PaneAssignment;
type AssignmentKey = SavedAssignment;

export type FileKind = "html" | "markdown" | "pdf" | "image" | "video" | "canvas";
export type Entry = { entryId: string; provenance?: { controllerId: string; requestId: string } } & (
  { kind: "url" | "terminal"; url: string } |
  ({ kind: FileKind } & Pick<BlobInfo, "mediaType" | "name">) |
  { kind: "native_app" | "compositor_app"; targetId: string }
);
export type Pane = {
  ref: string;
  history: Entry[];
  index: number;
  contentRevision: number;
  blankEntryId: string;
  scale: number;
  name?: string | null;
  targets?: Record<string, NativeTarget>;
  targetEpoch?: number;
  drawings?: Record<string, { eventId: string; frame: CompletedAnnotationFrame }>;
};
export type Tree = Pane | {
  splitId: string; children: Tree[]; direction: "horizontal" | "vertical"; weights: number[];
};
export type LocalWindow = {
  ref: string;
  viewId?: string;
  historicalRefs?: string[];
  localNativeClose?: { paneId?: string };
  tree: Tree; topologyRevision: number; name?: string | null;
  bounds?: { x: number; y: number; width: number; height: number };
};
export type Release = { ref: string; assignment: AssignmentKey | null };
export type Inventory = {
  revision: number;
  windows: { ref: string; assignment: AssignmentKey | null; panes: { ref: string; assignment: AssignmentKey | null }[] }[];
  releases: Release[];
};
export type CaptureReservation = {
  windowRef: string;
  windowIncarnation: string;
  paneRef: string;
  guestId: number;
  epoch: number;
  entryId: string | null;
  presentationRevision: number;
  windowBounds: { x: number; y: number; width: number; height: number };
  viewport: Viewport;
  drawingId?: string;
};
export type Receipt = {
  controllerId: string;
  requestId: string;
  target: Target;
  paneRef?: string;
  action: string;
  fingerprint?: string;
  state: "pending" | "committed" | "loading" | "loaded" | "displayed" | "failed" | "superseded";
  entryId?: string | null;
  contentRevision?: number;
  presentationRevision?: number;
  includeDrawings?: boolean;
  captureReservation?: CaptureReservation;
  nativeIntent?: import("./appliance-host.js").NativeIntent;
  nativeClose?: import("./fleet.js").Command;
  capture?: { asset: string; width: number; height: number; viewport: Viewport; blob: BlobInfo; composition?: import("@surf-ace/protocol/outbound").Composition };
  fields?: Record<string, unknown>;
  code?: string;
  stage?: "save" | "launch" | "load" | "paint" | "capture";
  message?: string;
};
export type Binding = { fleetId: string; installationId: string; url: string };
export type PresentingSession = Pick<Binding, "fleetId" | "installationId"> & { sessionId: string };
export type ParkedFleet = { binding: Binding; names: WindowName[]; releases: Release[] };
type FleetOwnership = {
  names: WindowName[];
  offeredPanes: Record<string, string[]>;
  lastOffer?: Inventory;
};
export type State = {
  annotations: AnnotationOutboxState;
  nextRef: string;
  unsubmittedRefs?: string[];
  revision: number;
  windows: LocalWindow[];
  releases: Release[];
  confirmed: number;
  binding?: Binding;
  selectedFleet?: string;
  selectedUrl?: string;
  parkedFleets: Record<string, ParkedFleet>;
  fleetOwnership?: Record<string, FleetOwnership>;
  announce?: Inventory;
  presentingSession?: PresentingSession;
  names: WindowName[];
  receipts: Record<string, Receipt>;
};

function makeRef(state: State) {
  const ref = state.nextRef;
  state.nextRef = String(BigInt(ref) + 1n);
  return ref;
}

function makeCreationRef(state: State) {
  const ref = makeRef(state);
  (state.unsubmittedRefs ??= []).push(ref);
  return ref;
}

function createPane(state: State): Pane {
  return { ref: makeCreationRef(state), history: [], index: -1, contentRevision: 1, blankEntryId: randomUUID(), scale: 1 };
}

export function createWindow(state: State) {
  const window = { ref: makeCreationRef(state), viewId: randomUUID(), tree: createPane(state), topologyRevision: 1 };
  state.windows.push(window);
  return window;
}

export function windowViewId(window: LocalWindow) {
  return window.viewId ?? window.ref;
}

export function panes(tree: Tree): Pane[] {
  return "ref" in tree ? [tree] : tree.children.flatMap(panes);
}

export function split(state: State, tree: Tree, ref: string, direction: "horizontal" | "vertical", count: number): Tree {
  if ("ref" in tree) {
    if (tree.ref !== ref) return tree;
    const splitId = makeRef(state);
    const children = [tree, ...Array.from({ length: count - 1 }, () => createPane(state))];
    return { splitId, direction, children, weights: children.map(() => 1) };
  }
  return { ...tree, children: tree.children.map((child) => split(state, child, ref, direction, count)) };
}

export function nearestSplit(tree: Tree, paneRef: string): Exclude<Tree, Pane> | undefined {
  if ("ref" in tree) return;
  if (tree.children.some((child) => "ref" in child && child.ref === paneRef)) return tree;
  for (const child of tree.children) {
    const found = nearestSplit(child, paneRef);
    if (found) return found;
  }
}

export function findSplit(tree: Tree, id: string): Exclude<Tree, Pane> | undefined {
  if ("ref" in tree) return;
  if (tree.splitId === id) return tree;
  for (const child of tree.children) {
    const found = findSplit(child, id);
    if (found) return found;
  }
}

export function remove(tree: Tree, ref: string): Tree | undefined {
  if ("ref" in tree) return tree.ref === ref ? undefined : tree;
  const children: Tree[] = [];
  const weights: number[] = [];
  for (const [index, child] of tree.children.entries()) {
    const surviving = remove(child, ref);
    if (!surviving) continue;
    children.push(surviving);
    weights.push(tree.weights[index]);
  }
  if (children.length < 2) return children[0];
  return { ...tree, children, weights };
}

export function changeInventory(state: State) {
  state.announce = undefined;
  state.revision++;
}

function claim(item?: PaneName | WindowName): AssignmentKey | null {
  if (!item) return null;
  if ("paneId" in item) return { id: item.paneId, generation: item.paneGeneration };
  return { id: item.windowId, generation: item.windowGeneration };
}

export function inventory(state: State): Inventory {
  return {
    revision: state.revision,
    windows: state.windows.map(({ ref, tree }) => {
      const existing = state.names.find((item) => item.ref === ref);
      return {
        ref, assignment: claim(existing), panes: panes(tree).map((pane) => ({
          ref: pane.ref, assignment: claim(existing?.panes.find((item) => item.ref === pane.ref)),
        })),
      };
    }),
    releases: state.releases,
  };
}

export function recordPublication(state: State, announce: Inventory) {
  const offered = new Set(announce.windows.flatMap(({ ref, panes }) => [ref, ...panes.map((pane) => pane.ref)]));
  for (const release of announce.releases) offered.add(release.ref);
  const next = { ...state, announce, unsubmittedRefs: state.unsubmittedRefs?.filter((ref) => !offered.has(ref)) };
  if (state.binding) {
    const { fleetId } = state.binding;
    next.fleetOwnership = { ...state.fleetOwnership };
    const ownership: FleetOwnership = structuredClone(next.fleetOwnership[fleetId] ?? { names: [], offeredPanes: {} });
    for (const window of announce.windows) {
      for (const pane of window.panes) {
        const parents = ownership.offeredPanes[pane.ref] ??= [];
        if (!parents.includes(window.ref)) parents.push(window.ref);
      }
    }
    ownership.lastOffer = announce;
    next.fleetOwnership[fleetId] = ownership;
  }
  return next;
}

export function rememberFleetAssignments(state: State, fleetId: string, windows: WindowName[]) {
  const ownership = (state.fleetOwnership ??= {})[fleetId] ??= { names: [], offeredPanes: {} };
  for (const assigned of windows) {
    const known = ownership.names.find(({ ref }) => ref === assigned.ref);
    if (!known) {
      ownership.names.push(structuredClone(assigned));
      continue;
    }
    const children = new Map(known.panes.map(pane => [pane.ref, pane]));
    for (const pane of assigned.panes) children.set(pane.ref, { ...pane });
    Object.assign(known, assigned, { panes: [...children.values()] });
  }
}

export function forgetReleasedOwnership(state: State, fleetId: string, released: ReadonlySet<string>) {
  const owned = state.fleetOwnership?.[fleetId];
  if (!owned || !released.size) return;
  owned.names = owned.names.filter(({ ref }) => !released.has(ref));
  for (const window of owned.names) window.panes = window.panes.filter(({ ref }) => !released.has(ref));
  for (const [ref, parents] of Object.entries(owned.offeredPanes)) {
    const remaining = parents.filter(parent => !released.has(parent));
    if (released.has(ref) || !remaining.length) delete owned.offeredPanes[ref];
    else owned.offeredPanes[ref] = remaining;
  }
}

export function reactivationOffer(state: State, fleetId: string) {
  const offer = state.fleetOwnership?.[fleetId]?.lastOffer;
  if (!offer) return;
  const history = new Set(state.windows.flatMap(({ historicalRefs }) => historicalRefs ?? []));
  const resolvesOldSource = state.annotations.windows.some((source) =>
    source.fleetId === fleetId && history.has(source.windowRef) &&
    source.pending.some((record) => record.kind !== "source_gap" && record.paneAssignment === undefined &&
      offer.windows.some((window) => window.ref === source.windowRef && window.panes.some(({ ref }) => ref === record.paneRef))));
  if (resolvesOldSource) return offer;
}

export function reparentReturningAnnotations(state: State, fleetId: string) {
  const offeredPanes = state.fleetOwnership?.[fleetId]?.offeredPanes ?? {};
  for (const window of state.windows) {
    for (const previous of window.historicalRefs ?? []) {
      // An offer on another fleet does not claim a pane under this fleet's old parent.
      const freshPanes = new Set(panes(window.tree).filter(({ ref }) =>
        !offeredPanes[ref]?.includes(previous)).map(({ ref }) => ref));
      reparentUnsubmittedAnnotations(state.annotations, fleetId, previous, window.ref, freshPanes);
    }
  }
}

function retire(names: WindowName[], releases: Release[], windowRef: string, paneRef?: string) {
  const window = names.find((entry) => entry.ref === windowRef);
  if (!paneRef) {
    releases.push({ ref: windowRef, assignment: claim(window) });
    return names.filter(({ ref }) => ref !== windowRef);
  }
  releases.push({ ref: paneRef, assignment: claim(window?.panes.find(({ ref }) => ref === paneRef)) });
  if (window) window.panes = window.panes.filter(({ ref }) => ref !== paneRef);
  return names;
}

export function closePane(state: State, window: LocalWindow, pane: Pane) {
  const tree = remove(window.tree, pane.ref);
  if (!tree) {
    closeWindow(state, window);
    return;
  }
  changeInventory(state);
  window.tree = tree;
  window.topologyRevision++;
  state.names = retire(state.names, state.releases, window.ref, pane.ref);
  for (const fleet of Object.values(state.parkedFleets)) {
    fleet.names = retire(fleet.names, fleet.releases, window.ref, pane.ref);
  }
}

export function closeWindow(state: State, window: LocalWindow) {
  changeInventory(state);
  finalizeWindow(state.annotations, window.ref);
  const retireTree = (names: WindowName[], releases: Release[]) => {
    const named = names.find(({ ref }) => ref === window.ref);
    for (const pane of panes(window.tree)) {
      if (!named?.panes.some(({ ref }) => ref === pane.ref) && !releases.some(({ ref }) => ref === pane.ref)) {
        releases.push({ ref: pane.ref, assignment: null });
      }
    }
    return retire(names, releases, window.ref);
  };
  const retireHistory = (fleetId: string, names: WindowName[], releases: Release[]) => {
    const ownership = state.fleetOwnership?.[fleetId];
    for (const previous of window.historicalRefs ?? []) {
      const journal = state.annotations.windows.find(({ windowRef, fleetId: owner }) => windowRef === previous && owner === fleetId);
      const known = ownership?.names.find(({ ref }) => ref === previous) ?? names.find(({ ref }) => ref === previous);
      if (!known && !journal?.pending.length && !journal?.trailingGap) continue;
      const queued = journal?.pending.flatMap((event) => event.kind !== "source_gap" && event.paneAssignment === undefined ?
        [event.paneRef] : []) ?? [];
      for (const ref of new Set(queued)) {
        if (!known?.panes.some((pane) => pane.ref === ref) && !releases.some((item) => item.ref === ref)) {
          releases.push({ ref, assignment: null });
        }
      }
      if (!releases.some(({ ref }) => ref === previous)) releases.push({ ref: previous, assignment: claim(known) });
    }
  };
  if (state.binding) retireHistory(state.binding.fleetId, state.names, state.releases);
  state.names = retireTree(state.names, state.releases);
  for (const [fleetId, fleet] of Object.entries(state.parkedFleets)) {
    retireHistory(fleetId, fleet.names, fleet.releases);
    fleet.names = retireTree(fleet.names, fleet.releases);
  }
  for (const previous of window.historicalRefs ?? []) finalizeWindow(state.annotations, previous);
  state.windows = state.windows.filter(({ ref }) => ref !== window.ref);
}

function clearLaunchBindings(pane: Pane) {
  for (const target of Object.values(pane.targets ?? {})) {
    if (!target.detachPending) delete target.launchToken;
  }
}

export function reserveRefs(state: State, highestRef: string) {
  const floor = BigInt(highestRef);
  const raised = BigInt(state.nextRef) <= floor;
  if (raised) state.nextRef = String(floor + 1n);
  const collisions = (state.unsubmittedRefs ?? []).filter((ref) => BigInt(ref) <= floor);
  if (!collisions.length) return raised;
  const replacements = new Map(collisions.map((ref) => [ref, makeRef(state)]));
  const rewrite = (ref: string) => replacements.get(ref) ?? ref;
  for (const window of state.windows) {
    if (replacements.has(window.ref)) window.viewId ??= window.ref;
    window.ref = rewrite(window.ref);
    for (const pane of panes(window.tree)) pane.ref = rewrite(pane.ref);
  }
  for (const partition of [state, ...Object.values(state.parkedFleets)]) {
    for (const release of partition.releases) release.ref = rewrite(release.ref);
  }
  // These creation refs have never been submitted, so they cannot have
  // appeared in an allocated or a terminal source on any fleet.
  for (const source of state.annotations.windows) {
    if (source.windowAssignment === undefined) source.windowRef = rewrite(source.windowRef);
    for (const pending of source.pending) {
      if (pending.kind !== "source_gap" && pending.paneAssignment === undefined) pending.paneRef = rewrite(pending.paneRef);
    }
  }
  state.unsubmittedRefs = state.unsubmittedRefs?.map(rewrite);
  changeInventory(state);
  return true;
}

export function replaceRetiredRefs(state: State, refs: string[], highestRef?: string) {
  const retired = new Set(refs);
  const unsubmitted = new Set(state.unsubmittedRefs);
  const fleetId = state.binding?.fleetId ?? state.selectedFleet ?? null;
  const highest = highestRef === undefined ? undefined : BigInt(highestRef);
  for (const window of state.windows) {
    const leaves = panes(window.tree);
    if (retired.has(window.ref)) {
      const old = window.ref;
      window.viewId ??= old;
      window.ref = makeCreationRef(state);
      // The rejected offer removed its refs from the local unpublished set.
      // A ref above the service's high-water mark could not have been allocated.
      const freshPanes = new Set(leaves.filter(({ ref }) => !retired.has(ref) &&
        (unsubmitted.has(ref) || (highest !== undefined && BigInt(ref) > highest))).map(({ ref }) => ref));
      reparentUnsubmittedAnnotations(state.annotations, fleetId, old, window.ref, freshPanes);
      (window.historicalRefs ??= []).push(old);
      for (const pane of leaves) clearLaunchBindings(pane);
    }
    for (const pane of leaves) {
      if (!retired.has(pane.ref)) continue;
      pane.ref = makeCreationRef(state);
      clearLaunchBindings(pane);
    }
  }
  for (const ref of retired) {
    if (!state.releases.some((release) => release.ref === ref)) state.releases.push({ ref, assignment: null });
  }
  forgetClaims(state, retired);
}

export function forgetClaims(state: State, refs: Set<string>) {
  state.names = state.names.filter(({ ref }) => !refs.has(ref));
  for (const window of state.names) window.panes = window.panes.filter(({ ref }) => !refs.has(ref));
  state.releases = state.releases.map((release) => refs.has(release.ref) ? { ...release, assignment: null } : release);
}

export function paneKey(state: State, window: LocalWindow, paneRef: string): PaneKey | null {
  const item = state.names.find(({ ref }) => ref === window.ref)?.panes.find(({ ref }) => ref === paneRef);
  return item ? { paneId: item.paneId, paneGeneration: item.paneGeneration } : null;
}

export function layoutState(state: State, window: LocalWindow, tree = window.tree): Layout {
  if ("ref" in tree) return { pane: { ref: tree.ref, assignment: paneKey(state, window, tree.ref) } };
  const { splitId, direction, weights, children } = tree;
  return { splitId, direction, weights, children: children.map((child) => layoutState(state, window, child)) };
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
  await syncDirectory(dirname(path));
}

async function syncDirectory(path: string) {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

type Document = Pick<State, "nextRef" | "windows">;
type Installation = { root: string; inode: string; state: State };

function document({ nextRef, windows }: State): Document {
  const portable = (tree: Tree): Tree => {
    if (!("ref" in tree)) return { ...tree, children: tree.children.map(portable) };
    const { drawings: _drawings, ...pane } = tree;
    if (pane.targets) pane.targets = Object.fromEntries(Object.entries(pane.targets).map(([id, target]) => {
      const { launchToken: _launchToken, detachPending: _detachPending, ...descriptor } = target;
      return [id, descriptor];
    }));
    return pane;
  };
  return { nextRef, windows: windows.map(({ viewId: _viewId, historicalRefs: _historicalRefs, localNativeClose: _localNativeClose, tree, ...window }) => ({ ...window, tree: portable(tree) })) };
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
      annotations: emptyAnnotationOutbox(), nextRef: saved?.nextRef ?? "1", windows: saved?.windows ?? [],
      unsubmittedRefs: saved?.windows.flatMap(({ ref, tree }) => [ref, ...panes(tree).map((pane) => pane.ref)]),
      revision: 1, confirmed: 0, releases: [], parkedFleets: {}, names: [], receipts: {},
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

  async adoptAsset(id: string, staged: string) {
    await rename(staged, this.assetPath(id));
    await syncDirectory(join(this.path, "assets"));
  }
}

export function makeEntry(args: { kind?: string; url?: string; file?: BlobInfo }): Entry {
  const entryId = randomUUID();
  const kind = args.kind;
  if ((kind === "url" || kind === "terminal") && typeof args.url === "string") {
    const url = new URL(args.url);
    if (url.protocol === "http:" || url.protocol === "https:") return { entryId, kind, url: url.href };
  }
  if (args.file && (kind === "pdf" || kind === "html" || kind === "markdown" ||
      kind === "image" || kind === "video" || kind === "canvas")) {
    return { entryId, kind, mediaType: args.file.mediaType, name: args.file.name };
  }
  throw new Error("Show requires a supported content kind and its URL or file.");
}
