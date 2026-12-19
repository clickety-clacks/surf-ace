import type { WebContents } from "electron";
import {
  BROWSER_CONTROL_ACTIONS,
  BROWSER_KEYS,
  isBrowserControlEnabled,
  type BrowserExpect,
  type BrowserFrame,
  type BrowserHit,
  type BrowserNode,
  type BrowserPointTarget,
  type BrowserRef,
  type BrowserRefTarget,
  type BrowserResult,
  type BrowserView,
  type Capabilities,
  type Point,
  type Rect,
  type Target,
  type Viewport,
} from "@surf-ace/protocol/outbound";
import { sameTarget } from "./model.js";

export type BrowserNodeState = BrowserNode["states"][number];
export type BrowserDialogKind = "alert" | "confirm" | "prompt" | "beforeunload";
export type BrowserDialogInfo = { kind: BrowserDialogKind; message: string };
export type BrowserBlockedState =
  | { blockedBy: "dialog"; dialog: BrowserDialogInfo }
  | { blockedBy: "unresponsive"; dialog?: undefined };

export class BrowserActionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const BROWSER_ACTION_SET = new Set<string>(BROWSER_CONTROL_ACTIONS);

export function isBrowserAction(action: string): boolean {
  return BROWSER_ACTION_SET.has(action);
}

export function resolveAvailableActions(
  baseActions: readonly Capabilities["actions"][number][],
  hasApplianceBridge: boolean,
  env?: Record<string, string | undefined>,
): Capabilities["actions"] {
  const combined: Capabilities["actions"] = isBrowserControlEnabled(env)
    ? [...baseActions, ...BROWSER_CONTROL_ACTIONS]
    : [...baseActions];
  return hasApplianceBridge
    ? [...combined, "native.list", "native.launch", "native.status", "target.register", "target.apply"]
    : combined;
}

export function paneAssignmentKeyOf(target: Target): string {
  return JSON.stringify([
    target.fleetId,
    target.installationId,
    target.windowId,
    target.windowGeneration,
    target.paneId,
    target.paneGeneration,
  ]);
}

// --- Key parsing & CDP keyboard event construction (§6.3, §6.4) ---

export const MODIFIER_BITS: Readonly<Record<string, number>> = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
};

export type CdpKeyEventParams = {
  type: "keyDown" | "rawKeyDown" | "keyUp";
  key: string;
  modifiers: number;
  code?: string;
  windowsVirtualKeyCode?: number;
  nativeVirtualKeyCode?: number;
  text?: string;
  unmodifiedText?: string;
  commands?: string[];
};

export type ParsedPressKey = {
  key: string;
  modifiers: number;
  producesText: boolean;
  down: CdpKeyEventParams;
  up: CdpKeyEventParams;
};

export type TypeStep =
  | { kind: "key"; down: CdpKeyEventParams; up: CdpKeyEventParams }
  | { kind: "insertText"; text: string };

function isPrintableSingleChar(value: string): boolean {
  const chars = [...value];
  if (chars.length !== 1) return false;
  const codePoint = chars[0].codePointAt(0);
  if (codePoint === undefined) return false;
  return codePoint >= 0x20 && codePoint !== 0x7f;
}

function macEditingCommands(domKey: string, modifiers: number, platform: string): string[] | undefined {
  if (platform !== "darwin") return undefined;
  const hasMeta = (modifiers & MODIFIER_BITS.Meta) !== 0;
  const hasControlOrAlt = (modifiers & (MODIFIER_BITS.Control | MODIFIER_BITS.Alt)) !== 0;
  if (!hasMeta || hasControlOrAlt) return undefined;
  const hasShift = (modifiers & MODIFIER_BITS.Shift) !== 0;
  const lower = domKey.toLowerCase();
  if (!hasShift) {
    switch (lower) {
      case "a": return ["selectAll"];
      case "c": return ["copy"];
      case "x": return ["cut"];
      case "v": return ["paste"];
      case "z": return ["undo"];
    }
  } else if (lower === "z") {
    return ["redo"];
  }
  return undefined;
}

export function parsePressKey(rawKey: string, platform: string = process.platform): ParsedPressKey {
  if (typeof rawKey !== "string" || rawKey.length === 0) {
    throw new BrowserActionError("invalid_key", "Key expression must not be empty", { key: rawKey });
  }

  let prefixParts: string[];
  let baseKey: string;
  if (rawKey === "+") {
    prefixParts = [];
    baseKey = "+";
  } else if (rawKey.endsWith("++")) {
    const before = rawKey.slice(0, -2);
    if (before.length === 0) {
      throw new BrowserActionError("invalid_key", `Invalid key expression: ${rawKey}`, { key: rawKey });
    }
    prefixParts = before.split("+");
    baseKey = "+";
  } else {
    const parts = rawKey.split("+");
    baseKey = parts.pop() ?? "";
    prefixParts = parts;
  }

  if (baseKey.length === 0) {
    throw new BrowserActionError("invalid_key", `Invalid key expression: ${rawKey}`, { key: rawKey });
  }

  let modifiers = 0;
  for (const mod of prefixParts) {
    if (!Object.hasOwn(MODIFIER_BITS, mod)) {
      throw new BrowserActionError("invalid_key", `Unrecognized key modifier: ${mod}`, { key: rawKey });
    }
    modifiers |= MODIFIER_BITS[mod];
  }

  const spec = Object.hasOwn(BROWSER_KEYS, baseKey) ? BROWSER_KEYS[baseKey] : undefined;
  const effectiveModifiers = modifiers | (spec?.shift ? MODIFIER_BITS.Shift : 0);
  const shiftHeld = (effectiveModifiers & MODIFIER_BITS.Shift) !== 0;
  const hasCtrlOrMeta = (effectiveModifiers & (MODIFIER_BITS.Control | MODIFIER_BITS.Meta)) !== 0;

  let domKey = spec?.key ?? baseKey;
  let text: string | undefined;
  let unmodifiedText: string | undefined;

  if (!hasCtrlOrMeta) {
    if (spec?.text !== undefined) {
      if (shiftHeld && baseKey.length === 1 && baseKey >= "a" && baseKey <= "z") {
        domKey = baseKey.toUpperCase();
        text = domKey;
        unmodifiedText = baseKey;
      } else {
        text = spec.text;
        unmodifiedText = spec.text;
      }
    } else if (isPrintableSingleChar(domKey)) {
      text = domKey;
      unmodifiedText = domKey;
    }
  }

  const producesText = text !== undefined;
  const codeFields = spec
    ? { code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode }
    : {};
  const commands = producesText ? undefined : macEditingCommands(domKey, effectiveModifiers, platform);

  const down: CdpKeyEventParams = producesText
    ? {
        type: "keyDown",
        key: domKey,
        modifiers: effectiveModifiers,
        ...codeFields,
        text,
        unmodifiedText,
      }
    : {
        type: "rawKeyDown",
        key: domKey,
        modifiers: effectiveModifiers,
        ...codeFields,
        ...(commands ? { commands } : {}),
      };

  const up: CdpKeyEventParams = {
    type: "keyUp",
    key: domKey,
    modifiers: effectiveModifiers,
    ...codeFields,
  };

  return { key: domKey, modifiers: effectiveModifiers, producesText, down, up };
}

export function buildTypeSteps(text: string): TypeStep[] {
  const steps: TypeStep[] = [];
  for (const ch of [...text]) {
    if (ch === "\n" || ch === "\r") {
      const enter = BROWSER_KEYS["Enter"];
      steps.push({
        kind: "key",
        down: {
          type: "keyDown",
          key: "Enter",
          code: enter.code,
          windowsVirtualKeyCode: enter.keyCode,
          nativeVirtualKeyCode: enter.keyCode,
          modifiers: 0,
          text: "\r",
          unmodifiedText: "\r",
        },
        up: {
          type: "keyUp",
          key: "Enter",
          code: enter.code,
          windowsVirtualKeyCode: enter.keyCode,
          nativeVirtualKeyCode: enter.keyCode,
          modifiers: 0,
        },
      });
      continue;
    }
    if (Object.hasOwn(BROWSER_KEYS, ch)) {
      const spec = BROWSER_KEYS[ch];
      const modifiers = spec.shift ? MODIFIER_BITS.Shift : 0;
      const domKey = spec.key ?? ch;
      const emittedText = spec.text ?? ch;
      steps.push({
        kind: "key",
        down: {
          type: "keyDown",
          key: domKey,
          code: spec.code,
          windowsVirtualKeyCode: spec.keyCode,
          nativeVirtualKeyCode: spec.keyCode,
          modifiers,
          text: emittedText,
          unmodifiedText: emittedText,
        },
        up: {
          type: "keyUp",
          key: domKey,
          code: spec.code,
          windowsVirtualKeyCode: spec.keyCode,
          nativeVirtualKeyCode: spec.keyCode,
          modifiers,
        },
      });
    } else {
      steps.push({ kind: "insertText", text: ch });
    }
  }
  return steps;
}

// --- Ref Space (§3.4) ---

export type RefEntry = {
  ref: BrowserRef;
  num: number;
  frameId: string;
  loaderId: string;
  backendDOMNodeId: number;
  role: string;
  name: string;
};

type NumberInterval = { min: number; max: number };

const REF_PATTERN = /^@e([1-9][0-9]*)$/;

function appendNumberInterval(intervals: NumberInterval[], num: number) {
  const last = intervals[intervals.length - 1];
  if (last && last.max + 1 === num) {
    last.max = num;
  } else {
    intervals.push({ min: num, max: num });
  }
}

function inIntervals(intervals: readonly NumberInterval[], num: number): boolean {
  for (const range of intervals) {
    if (num >= range.min && num <= range.max) return true;
  }
  return false;
}

export type RefLookupResult =
  | { status: "found"; entry: RefEntry }
  | { status: "stale"; reason: "document_replaced" | "detached" | "unknown" };

export class BrowserRefSpace {
  private nextNumber = 1;
  private nodeToRef = new Map<string, BrowserRef>();
  private refToEntry = new Map<BrowserRef, RefEntry>();
  private frameLoader = new Map<string, string>();
  private frameIntervals = new Map<string, NumberInterval[]>();
  private replacedIntervals: NumberInterval[] = [];
  private detachedNumbers = new Set<number>();
  private frameAliases = new Map<string, string>();
  private nextFrameAlias = 2;

  private nodeKey(frameId: string, backendDOMNodeId: number) {
    return `${frameId}\0${backendDOMNodeId}`;
  }

  frameAlias(frameId: string, isMain = false): string {
    const existing = this.frameAliases.get(frameId);
    if (existing) return existing;
    const alias = isMain ? "f1" : `f${this.nextFrameAlias++}`;
    this.frameAliases.set(frameId, alias);
    return alias;
  }

  assign(
    frameId: string,
    loaderId: string,
    backendDOMNodeId: number,
    role: string,
    name: string,
  ): BrowserRef {
    const previousLoader = this.frameLoader.get(frameId);
    if (previousLoader !== undefined && previousLoader !== loaderId) {
      this.replaceFrameDocument(frameId, loaderId);
    } else {
      this.frameLoader.set(frameId, loaderId);
    }

    const key = this.nodeKey(frameId, backendDOMNodeId);
    const existingRef = this.nodeToRef.get(key);
    if (existingRef) {
      const entry = this.refToEntry.get(existingRef);
      if (entry) {
        entry.role = role;
        entry.name = name;
        entry.loaderId = loaderId;
        return existingRef;
      }
    }

    const num = this.nextNumber++;
    const ref: BrowserRef = `@e${num}`;
    const entry: RefEntry = { ref, num, frameId, loaderId, backendDOMNodeId, role, name };
    this.nodeToRef.set(key, ref);
    this.refToEntry.set(ref, entry);
    let intervals = this.frameIntervals.get(frameId);
    if (!intervals) {
      intervals = [];
      this.frameIntervals.set(frameId, intervals);
    }
    appendNumberInterval(intervals, num);
    return ref;
  }

  findByNode(frameId: string, backendDOMNodeId: number): RefEntry | undefined {
    const ref = this.nodeToRef.get(this.nodeKey(frameId, backendDOMNodeId));
    return ref ? this.refToEntry.get(ref) : undefined;
  }

  lookup(ref: string): RefLookupResult {
    const match = REF_PATTERN.exec(ref);
    if (!match) return { status: "stale", reason: "unknown" };
    const entry = this.refToEntry.get(ref);
    if (entry) return { status: "found", entry };
    const num = Number.parseInt(match[1], 10);
    if (inIntervals(this.replacedIntervals, num)) {
      return { status: "stale", reason: "document_replaced" };
    }
    if (this.detachedNumbers.has(num)) {
      return { status: "stale", reason: "detached" };
    }
    return { status: "stale", reason: "unknown" };
  }

  markDetached(ref: BrowserRef): void {
    const entry = this.refToEntry.get(ref);
    if (!entry) return;
    this.refToEntry.delete(ref);
    this.nodeToRef.delete(this.nodeKey(entry.frameId, entry.backendDOMNodeId));
    this.detachedNumbers.add(entry.num);
  }

  replaceFrameDocument(frameId: string, newLoaderId?: string): void {
    for (const [ref, entry] of this.refToEntry) {
      if (entry.frameId !== frameId) continue;
      this.refToEntry.delete(ref);
      this.nodeToRef.delete(this.nodeKey(entry.frameId, entry.backendDOMNodeId));
    }
    const intervals = this.frameIntervals.get(frameId);
    if (intervals?.length) {
      this.replacedIntervals.push(...intervals);
      for (const range of intervals) {
        for (const detached of this.detachedNumbers) {
          if (detached >= range.min && detached <= range.max) {
            this.detachedNumbers.delete(detached);
          }
        }
      }
    }
    this.frameIntervals.delete(frameId);
    if (newLoaderId !== undefined) {
      this.frameLoader.set(frameId, newLoaderId);
    } else {
      this.frameLoader.delete(frameId);
    }
  }

  replaceAllDocuments(): void {
    for (const frameId of [...this.frameIntervals.keys(), ...this.frameLoader.keys()]) {
      this.replaceFrameDocument(frameId);
    }
  }
}

export class BrowserRefSpaceManager {
  private spaces = new Map<string, { paneAssignmentKey: string; entryId: string; space: BrowserRefSpace }>();

  private key(paneAssignmentKey: string, entryId: string) {
    return `${paneAssignmentKey}\0${entryId}`;
  }

  getOrCreate(paneAssignmentKey: string, entryId: string): BrowserRefSpace {
    const k = this.key(paneAssignmentKey, entryId);
    const existing = this.spaces.get(k);
    if (existing) return existing.space;
    const space = new BrowserRefSpace();
    this.spaces.set(k, { paneAssignmentKey, entryId, space });
    return space;
  }

  get(paneAssignmentKey: string, entryId: string): BrowserRefSpace | undefined {
    return this.spaces.get(this.key(paneAssignmentKey, entryId))?.space;
  }

  discardOtherEntries(paneAssignmentKey: string, visibleEntryId?: string): void {
    for (const [k, item] of this.spaces) {
      if (item.paneAssignmentKey === paneAssignmentKey && item.entryId !== visibleEntryId) {
        this.spaces.delete(k);
      }
    }
  }

  replaceDocumentsForPane(paneAssignmentKey: string): void {
    for (const item of this.spaces.values()) {
      if (item.paneAssignmentKey === paneAssignmentKey) {
        item.space.replaceAllDocuments();
      }
    }
  }

  discardPane(paneAssignmentKey: string): void {
    for (const [k, item] of this.spaces) {
      if (item.paneAssignmentKey === paneAssignmentKey) {
        this.spaces.delete(k);
      }
    }
  }

  pruneAssignments(liveAssignmentKeys: ReadonlySet<string>): void {
    for (const [k, item] of this.spaces) {
      if (!liveAssignmentKeys.has(item.paneAssignmentKey)) {
        this.spaces.delete(k);
      }
    }
  }
}

// --- In-memory Browser Ledger (§5.3) ---

export type BrowserLedgerEntry = {
  target: Target;
  paneAssignmentKey: string;
  fingerprint: string;
  result: Record<string, unknown>;
};

export class BrowserLedger {
  private entries = new Map<string, BrowserLedgerEntry>();

  get(key: string): BrowserLedgerEntry | undefined {
    return this.entries.get(key);
  }

  lookup(
    key: string,
    target: Target,
    fingerprint?: string,
  ): { conflict: true } | { conflict: false; result: Record<string, unknown> } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (!sameTarget(entry.target, target) || (fingerprint !== undefined && fingerprint !== entry.fingerprint)) {
      return { conflict: true };
    }
    return { conflict: false, result: entry.result };
  }

  set(key: string, entry: BrowserLedgerEntry): void {
    this.entries.set(key, entry);
  }

  updateResult(key: string, result: Record<string, unknown>): void {
    const entry = this.entries.get(key);
    if (entry) entry.result = result;
  }

  pruneAssignments(liveAssignmentKeys: ReadonlySet<string>): void {
    for (const [key, entry] of this.entries) {
      if (!liveAssignmentKeys.has(entry.paneAssignmentKey)) {
        this.entries.delete(key);
      }
    }
  }
}

export async function withInFlightWindowSeam<T>(
  inFlight: Map<string, { target: Target; fingerprint: string }>,
  key: string,
  entry: { target: Target; fingerprint: string },
  windowEdit: <R>(op: () => Promise<R>) => Promise<R>,
  seamOp: () => Promise<T>,
): Promise<T> {
  inFlight.set(key, entry);
  let cleared = false;
  const clear = () => {
    if (!cleared) {
      cleared = true;
      inFlight.delete(key);
    }
  };
  try {
    return await windowEdit(async () => {
      try {
        return await seamOp();
      } finally {
        clear();
      }
    });
  } catch (error) {
    clear();
    throw error;
  }
}

// --- Per-pane Browser Queue & Blocked State (§5.2) ---

export class PerPaneBrowserQueue {
  private tail: Promise<void> = Promise.resolve();
  private blocked?: BrowserBlockedState;
  private disposed = false;
  private unblockWaiters: Array<() => void> = [];
  private activeBlockListeners = new Set<(blocked: BrowserBlockedState) => void>();

  get blockedState(): BrowserBlockedState | undefined {
    return this.blocked;
  }

  setBlocked(blocked?: BrowserBlockedState): void {
    this.blocked = blocked;
    if (blocked) {
      for (const listener of [...this.activeBlockListeners]) {
        listener(blocked);
      }
    } else {
      const waiters = this.unblockWaiters.splice(0);
      for (const wake of waiters) wake();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.blocked = undefined;
    const waiters = this.unblockWaiters.splice(0);
    for (const wake of waiters) wake();
  }

  private waitUntilUnblocked(): Promise<void> {
    if (!this.blocked || this.disposed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.unblockWaiters.push(resolve);
    });
  }

  enqueueAct<T>(task: {
    onBlockedReply: (blocked: BrowserBlockedState) => T;
    run: () => Promise<T>;
  }): Promise<T> {
    const caller = Promise.withResolvers<T>();
    let settled = false;
    const settleCaller = (value: T) => {
      if (!settled) {
        settled = true;
        caller.resolve(value);
      }
    };

    if (this.blocked) {
      settleCaller(task.onBlockedReply(this.blocked));
    }

    const onBlock = (blocked: BrowserBlockedState) => {
      settleCaller(task.onBlockedReply(blocked));
    };
    this.activeBlockListeners.add(onBlock);

    this.tail = this.tail
      .then(async () => {
        try {
          // A dialog waits for a person. An unresponsive page gets its act, which gives up by itself.
          while (this.blocked?.blockedBy === "dialog" && !this.disposed) {
            await this.waitUntilUnblocked();
          }
          const finalResult = await task.run();
          settleCaller(finalResult);
        } finally {
          this.activeBlockListeners.delete(onBlock);
        }
      })
      .catch((error) => {
        this.activeBlockListeners.delete(onBlock);
        if (!settled) {
          settled = true;
          caller.reject(error);
        }
      });

    return caller.promise;
  }

  enqueueSnapshot<T>(task: {
    onBlockedReply: (blocked: BrowserBlockedState) => T;
    run: () => Promise<T>;
  }): Promise<T> {
    if (this.blocked) {
      return Promise.resolve(task.onBlockedReply(this.blocked));
    }
    const caller = Promise.withResolvers<T>();
    let settled = false;
    const settleCaller = (value: T) => {
      if (!settled) {
        settled = true;
        caller.resolve(value);
      }
    };
    const onBlock = (blocked: BrowserBlockedState) => {
      settleCaller(task.onBlockedReply(blocked));
    };
    this.activeBlockListeners.add(onBlock);

    this.tail = this.tail
      .then(async () => {
        try {
          if (this.blocked) {
            settleCaller(task.onBlockedReply(this.blocked));
            return;
          }
          const result = await task.run();
          settleCaller(result);
        } finally {
          this.activeBlockListeners.delete(onBlock);
        }
      })
      .catch((error) => {
        this.activeBlockListeners.delete(onBlock);
        if (!settled) {
          settled = true;
          caller.reject(error);
        }
      });

    return caller.promise;
  }
}

// --- AX Tree & Geometry Helpers (§6.2) ---

export const ACTIONABLE_ROLES = new Set<string>([
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "slider",
  "spinbutton",
  "treeitem",
]);

const STRUCTURAL_DROP_ROLES = new Set<string>([
  "none",
  "generic",
  "GenericContainer",
  "StaticText",
  "InlineTextBox",
  "LineBreak",
  "RootWebArea",
  "Ignored",
  "MenuListPopup",
  "presentation",
]);

export function normalizeAxRole(rawRole?: string): string {
  switch (rawRole) {
    case "Iframe":
      return "iframe";
    case "MenuListOption":
      return "option";
    case "GenericContainer":
      return "generic";
    default:
      return rawRole && rawRole.length > 0 ? rawRole : "generic";
  }
}

export type CdpAxProperty = {
  name: string;
  value?: { type?: string; value?: unknown };
};

export type CdpAxNode = {
  nodeId: string;
  ignored?: boolean;
  role?: { type?: string; value?: string };
  name?: { type?: string; value?: string };
  description?: { type?: string; value?: string };
  value?: { type?: string; value?: unknown };
  properties?: CdpAxProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
};

export function extractAxStatesAndLevel(
  axNode: CdpAxNode,
  isActiveElement: boolean,
): { states: BrowserNodeState[]; level?: number } {
  const stateSet = new Set<BrowserNodeState>();
  let level: number | undefined;

  for (const prop of axNode.properties ?? []) {
    const val = prop.value?.value;
    switch (prop.name) {
      case "focused":
        if (val === true) stateSet.add("focused");
        break;
      case "focusable":
        if (val === true) stateSet.add("focusable");
        break;
      case "editable":
        if (val === true || (typeof val === "string" && val !== "" && val !== "false" && val !== "none")) {
          stateSet.add("editable");
        }
        break;
      case "disabled":
        if (val === true) stateSet.add("disabled");
        break;
      case "readonly":
        if (val === true) stateSet.add("readonly");
        break;
      case "required":
        if (val === true) stateSet.add("required");
        break;
      case "invalid":
        if (val === true || (typeof val === "string" && val !== "" && val !== "false")) {
          stateSet.add("invalid");
        }
        break;
      case "checked":
        if (val === "true" || val === true) stateSet.add("checked");
        else if (val === "mixed") stateSet.add("mixed");
        break;
      case "pressed":
        if (val === "true" || val === true) stateSet.add("pressed");
        else if (val === "mixed") stateSet.add("mixed");
        break;
      case "selected":
        if (val === true) stateSet.add("selected");
        break;
      case "expanded":
        if (val === true) stateSet.add("expanded");
        else if (val === false) stateSet.add("collapsed");
        break;
      case "multiselectable":
        if (val === true) stateSet.add("multiselectable");
        break;
      case "busy":
        if (val === true) stateSet.add("busy");
        break;
      case "level":
        if (typeof val === "number" && Number.isFinite(val) && val >= 1) {
          level = Math.trunc(val);
        }
        break;
    }
  }

  if (isActiveElement) {
    stateSet.add("focused");
  }

  return { states: [...stateSet], level };
}

/**
 * Runs on an element (rect null: its own border box) or on a frame owner (rect: a box in the
 * child frame's viewport). Centres that box, with instant scrolling, in every scroll container
 * of this document and in the document itself, and returns the box in this document's viewport.
 * It never scrolls another document, so nothing is left to propagate asynchronously.
 */
export const CENTRE_IN_DOCUMENT_FUNCTION = `function(rect, inline) {
  const doc = this.ownerDocument;
  const win = doc.defaultView;
  const own = this.getBoundingClientRect();
  let r;
  if (rect) {
    const style = win.getComputedStyle(this);
    r = {
      x: own.left + this.clientLeft + (parseFloat(style.paddingLeft) || 0) + rect.x,
      y: own.top + this.clientTop + (parseFloat(style.paddingTop) || 0) + rect.y,
      width: rect.width,
      height: rect.height,
    };
  } else {
    r = { x: own.left, y: own.top, width: own.width, height: own.height };
  }
  const delta = (start, size, viewStart, viewSize, mode) => {
    if (mode !== "nearest") return start + size / 2 - (viewStart + viewSize / 2);
    if (start >= viewStart && start + size <= viewStart + viewSize) return 0;
    return size > viewSize || start < viewStart ? start - viewStart : start + size - (viewStart + viewSize);
  };
  const scrollable = (value) => value !== "visible" && value !== "clip";
  const parentOf = (el) => el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
  for (let el = parentOf(this); el; el = parentOf(el)) {
    if (el === doc.body || el === doc.documentElement) continue;
    const style = win.getComputedStyle(el);
    const canX = scrollable(style.overflowX) && el.scrollWidth > el.clientWidth;
    const canY = scrollable(style.overflowY) && el.scrollHeight > el.clientHeight;
    if (!canX && !canY) continue;
    const box = el.getBoundingClientRect();
    const left = el.scrollLeft;
    const top = el.scrollTop;
    el.scrollBy({
      left: canX ? delta(r.x, r.width, box.left + el.clientLeft, el.clientWidth, inline) : 0,
      top: canY ? delta(r.y, r.height, box.top + el.clientTop, el.clientHeight, "center") : 0,
      behavior: "instant",
    });
    r.x -= el.scrollLeft - left;
    r.y -= el.scrollTop - top;
  }
  const root = doc.documentElement;
  const x = win.scrollX;
  const y = win.scrollY;
  win.scrollBy({
    left: delta(r.x, r.width, 0, (root && root.clientWidth) || win.innerWidth, inline),
    top: delta(r.y, r.height, 0, (root && root.clientHeight) || win.innerHeight, "center"),
    behavior: "instant",
  });
  r.x -= win.scrollX - x;
  r.y -= win.scrollY - y;
  return r;
}`;

export function quadBounds(quad: readonly number[]): Rect {
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function quadCenter(quad: readonly number[]): Point {
  return {
    x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
    y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4,
  };
}

export function cssRectToViewportRect(
  docBounds: readonly [number, number, number, number],
  frameOriginCss: Point,
  scrollOffsetCss: Point,
  zoom: number,
): Rect {
  const safeZoom = zoom > 0 ? zoom : 1;
  const cssX = frameOriginCss.x + (docBounds[0] - scrollOffsetCss.x);
  const cssY = frameOriginCss.y + (docBounds[1] - scrollOffsetCss.y);
  return {
    x: cssX * safeZoom,
    y: cssY * safeZoom,
    width: docBounds[2] * safeZoom,
    height: docBounds[3] * safeZoom,
  };
}

export function viewportPointToCssPoint(point: Point, zoom: number): Point {
  const safeZoom = zoom > 0 ? zoom : 1;
  return { x: point.x / safeZoom, y: point.y / safeZoom };
}

export function isRectInViewport(rect: Rect | null, viewport: { width: number; height: number }): boolean {
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  return (
    rect.x + rect.width > 0 &&
    rect.y + rect.height > 0 &&
    rect.x < viewport.width &&
    rect.y < viewport.height
  );
}

export function isPointInViewport(point: Point, viewport: { width: number; height: number }): boolean {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  if (viewport.width <= 0 || viewport.height <= 0) return false;
  return point.x >= 0 && point.y >= 0 && point.x <= viewport.width && point.y <= viewport.height;
}

export function filterInteractiveNodes(nodes: readonly BrowserNode[]): BrowserNode[] {
  const result: BrowserNode[] = [];
  const walk = (list: readonly BrowserNode[]) => {
    for (const node of list) {
      if (
        ACTIONABLE_ROLES.has(node.role) ||
        node.states.includes("focusable") ||
        node.states.includes("editable")
      ) {
        const { children: _children, ...flat } = node;
        result.push(flat);
      }
      if (node.children?.length) walk(node.children);
    }
  };
  walk(nodes);
  return result;
}

// --- Live CDP Adapter per Pane WebContents (§6.1 - §6.3) ---

export type CdpDebuggerLike = {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  detach(): void;
  sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  on(event: "message", listener: (event: any, method: string, params: any, sessionId?: string) => void): unknown;
  on(event: "detach", listener: (event: any, reason: string) => void): unknown;
  removeListener(event: "message", listener: (event: any, method: string, params: any, sessionId?: string) => void): unknown;
  removeListener(event: "detach", listener: (event: any, reason: string) => void): unknown;
};

export type PaneWebContentsLike = {
  debugger: CdpDebuggerLike;
  isDestroyed(): boolean;
  getZoomFactor(): number;
  reload(): void;
  navigationHistory: {
    canGoBack(): boolean;
    canGoForward(): boolean;
    goBack(): void;
    goForward(): void;
  };
};

type TrackedFrame = {
  frameId: string;
  parentId: string | null;
  loaderId: string;
  url: string;
  origin: string;
  sessionId?: string;
  isSessionRoot: boolean;
};

type FrameTreePayload = {
  frame: {
    id: string;
    parentId?: string;
    loaderId: string;
    url: string;
    securityOrigin?: string;
  };
  childFrames?: FrameTreePayload[];
};

type DomSnapshotDocument = {
  frameId?: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
  nodes?: {
    backendNodeId?: number[];
  };
  layout?: {
    nodeIndex?: number[];
    bounds?: number[][];
  };
};

type DomSnapshotResult = {
  documents?: DomSnapshotDocument[];
  strings?: string[];
};

function normalizeOrigin(securityOrigin?: string, url?: string): string {
  if (securityOrigin && securityOrigin !== "://" && securityOrigin !== "null") {
    return securityOrigin;
  }
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.origin && parsed.origin !== "null") return parsed.origin;
    } catch {
      // ignore non-standard URLs
    }
  }
  return "";
}

export type AdapterCallbacks = {
  onBlockedChange: (blocked?: BrowserBlockedState) => void;
  onFrameDocumentReplaced: (frameId: string, newLoaderId?: string) => void;
  onDiscarded: () => void;
};

// The same time a page is given to load.
const PAGE_ANSWER_LIMIT_MS = 30_000;

export type ViewProvider = {
  currentView: () => BrowserView | undefined;
  currentDocumentId: () => string | undefined;
  updateScrollOffset?: (offset: Point) => void;
};

export class PaneCdpAdapter {
  private attached = false;
  private attaching?: Promise<void>;
  private discarded = false;
  private childSessions = new Set<string>();
  private pendingSessionInits = new Set<Promise<void>>();
  private frames = new Map<string, TrackedFrame>();
  private mainFrameId?: string;
  private boundMainDocument?: { documentId: string; loaderId?: string };
  private consumedMainLoaderId?: string;
  private dialog?: BrowserDialogInfo;
  private unresponsive = false;
  /** Set once the page has left a command unanswered for too long. */
  notAnswering?: BrowserActionError;

  private readonly messageListener = (
    _event: unknown,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ) => {
    this.handleDebuggerMessage(method, params, sessionId);
  };

  private readonly detachListener = () => {
    this.discard();
  };

  constructor(
    private readonly contents: PaneWebContentsLike,
    private readonly callbacks: AdapterCallbacks,
    initialUnresponsive = false,
  ) {
    this.unresponsive = initialUnresponsive;
  }

  get isDiscarded(): boolean {
    return this.discarded || this.contents.isDestroyed();
  }

  get blockedState(): BrowserBlockedState | undefined {
    if (this.dialog) return { blockedBy: "dialog", dialog: this.dialog };
    if (this.unresponsive) return { blockedBy: "unresponsive" };
    return undefined;
  }

  setUnresponsive(unresponsive: boolean): void {
    if (this.unresponsive === unresponsive) return;
    this.unresponsive = unresponsive;
    this.callbacks.onBlockedChange(this.blockedState);
  }

  onMainDocumentNavigated(documentId: string): void {
    if (this.boundMainDocument?.loaderId) {
      this.consumedMainLoaderId = this.boundMainDocument.loaderId;
    }
    if (this.mainFrameId) {
      this.callbacks.onFrameDocumentReplaced(this.mainFrameId);
      const mainFrame = this.frames.get(this.mainFrameId);
      const freshLoaderId =
        mainFrame?.loaderId && mainFrame.loaderId !== this.consumedMainLoaderId
          ? mainFrame.loaderId
          : undefined;
      this.boundMainDocument = { documentId, loaderId: freshLoaderId };
      if (freshLoaderId) {
        this.consumedMainLoaderId = freshLoaderId;
      }
    } else {
      this.boundMainDocument = { documentId };
    }
  }

  discard(): void {
    if (this.discarded) return;
    this.discarded = true;
    this.attached = false;
    this.dialog = undefined;
    try {
      this.contents.debugger.removeListener("message", this.messageListener);
      this.contents.debugger.removeListener("detach", this.detachListener);
    } catch {
      // WebContents may already be destroyed
    }
    this.callbacks.onBlockedChange(undefined);
    this.callbacks.onDiscarded();
  }

  private requireLive(): void {
    if (this.notAnswering) throw this.notAnswering;
    if (this.isDiscarded) {
      throw new BrowserActionError("browser_unavailable", "The pane browser process is unavailable");
    }
  }

  async ensureAttached(currentDocumentId?: string): Promise<void> {
    this.requireLive();
    if (this.attached) return;
    if (this.attaching) {
      await this.attaching;
      return;
    }
    this.attaching = (async () => {
      const dbg = this.contents.debugger;
      if (!dbg.isAttached()) {
        dbg.attach("1.3");
      }
      dbg.on("message", this.messageListener);
      dbg.on("detach", this.detachListener);
      this.attached = true;
      await this.initSession(undefined, currentDocumentId);
      await this.awaitPendingSessions();
    })().finally(() => {
      this.attaching = undefined;
    });
    await this.attaching;
  }

  private async send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    this.requireLive();
    let timer: ReturnType<typeof setTimeout>;
    const silence = new Promise<never>((_resolve, reject) => {
      const giveUp = () => {
        // A dialog waits for a person, and the caller has been told so.
        if (this.dialog) {
          timer = setTimeout(giveUp, PAGE_ANSWER_LIMIT_MS);
          return;
        }
        this.notAnswering ??= new BrowserActionError("page_blocked",
          `The page has not answered for ${PAGE_ANSWER_LIMIT_MS / 1000} seconds`, { blockedBy: "unresponsive" });
        reject(this.notAnswering);
        // The rest of this request must not reach the page when it recovers.
        if (this.isDiscarded) return;
        this.contents.debugger.detach();
        this.discard();
      };
      timer = setTimeout(giveUp, PAGE_ANSWER_LIMIT_MS);
    });
    try {
      return await Promise.race([this.contents.debugger.sendCommand(method, params, sessionId), silence]);
    } finally {
      clearTimeout(timer!);
    }
  }

  private allSessions(): Array<string | undefined> {
    return [undefined, ...this.childSessions];
  }

  private async initSession(sessionId?: string, currentDocumentId?: string): Promise<void> {
    await this.send("Page.enable", {}, sessionId);
    const { frameTree } = (await this.send("Page.getFrameTree", {}, sessionId)) as { frameTree: FrameTreePayload };
    this.ingestFrameTree(frameTree, sessionId, true, currentDocumentId);
    await this.send(
      "Target.setAutoAttach",
      { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
      sessionId,
    );
  }

  private ingestFrameTree(
    tree: FrameTreePayload,
    sessionId: string | undefined,
    isSessionRoot: boolean,
    currentDocumentId?: string,
  ): void {
    const f = tree.frame;
    const isMain = sessionId === undefined && isSessionRoot;
    if (isMain) {
      this.mainFrameId = f.id;
      if (currentDocumentId && (!this.boundMainDocument || this.boundMainDocument.documentId === currentDocumentId)) {
        this.boundMainDocument = { documentId: currentDocumentId, loaderId: f.loaderId };
        this.consumedMainLoaderId = f.loaderId;
      } else if (!this.boundMainDocument) {
        this.consumedMainLoaderId = f.loaderId;
      }
    }
    const existing = this.frames.get(f.id);
    // Do not overwrite an OOPIF frame's child session with the parent's stub entry.
    const shouldUpdateSession = !existing || existing.sessionId === sessionId || isSessionRoot;
    if (shouldUpdateSession) {
      this.frames.set(f.id, {
        frameId: f.id,
        parentId: f.parentId ?? existing?.parentId ?? null,
        loaderId: f.loaderId,
        url: f.url,
        origin: normalizeOrigin(f.securityOrigin, f.url),
        sessionId,
        isSessionRoot,
      });
    } else if (f.parentId && !existing.parentId) {
      existing.parentId = f.parentId;
    }

    for (const child of tree.childFrames ?? []) {
      this.ingestFrameTree(child, sessionId, false);
    }
  }

  private async awaitPendingSessions(): Promise<void> {
    while (this.pendingSessionInits.size > 0) {
      await Promise.allSettled([...this.pendingSessionInits]);
    }
  }

  private handleDebuggerMessage(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): void {
    if (this.discarded) return;
    switch (method) {
      case "Target.attachedToTarget": {
        const childSessionId = params.sessionId as string | undefined;
        const targetInfo = params.targetInfo as { type?: string } | undefined;
        if (!childSessionId || targetInfo?.type !== "iframe") return;
        this.childSessions.add(childSessionId);
        const init = this.initSession(childSessionId)
          .catch(() => {
            this.childSessions.delete(childSessionId);
          })
          .finally(() => {
            this.pendingSessionInits.delete(init);
          });
        this.pendingSessionInits.add(init);
        break;
      }
      case "Target.detachedFromTarget": {
        const childSessionId = params.sessionId as string | undefined;
        if (!childSessionId) return;
        this.childSessions.delete(childSessionId);
        for (const [frameId, frame] of this.frames) {
          if (frame.sessionId === childSessionId) {
            this.frames.delete(frameId);
            this.callbacks.onFrameDocumentReplaced(frameId);
          }
        }
        break;
      }
      case "Page.frameNavigated": {
        const frame = params.frame as {
          id?: string;
          parentId?: string;
          loaderId?: string;
          url?: string;
          securityOrigin?: string;
        } | undefined;
        if (!frame?.id || !frame.loaderId) return;
        const prev = this.frames.get(frame.id);
        const loaderChanged = prev !== undefined && prev.loaderId !== frame.loaderId;
        const isSessionRoot = prev?.isSessionRoot ?? (sessionId === undefined && !frame.parentId);
        this.frames.set(frame.id, {
          frameId: frame.id,
          parentId: frame.parentId ?? prev?.parentId ?? null,
          loaderId: frame.loaderId,
          url: frame.url ?? "",
          origin: normalizeOrigin(frame.securityOrigin, frame.url),
          sessionId,
          isSessionRoot,
        });
        if (loaderChanged) {
          this.callbacks.onFrameDocumentReplaced(frame.id, frame.loaderId);
        }
        if (frame.id === this.mainFrameId && this.boundMainDocument && this.boundMainDocument.loaderId === undefined) {
          this.boundMainDocument.loaderId = frame.loaderId;
          this.consumedMainLoaderId = frame.loaderId;
        }
        break;
      }
      case "Page.navigatedWithinDocument": {
        const frameId = params.frameId as string | undefined;
        const url = params.url as string | undefined;
        if (frameId && url !== undefined) {
          const existing = this.frames.get(frameId);
          if (existing) existing.url = url;
        }
        break;
      }
      case "Page.frameDetached": {
        const frameId = params.frameId as string | undefined;
        const reason = params.reason as string | undefined;
        if (!frameId) return;
        const existing = this.frames.get(frameId);
        if (reason !== "swap") {
          if (existing && existing.sessionId === sessionId) {
            this.frames.delete(frameId);
          }
          this.callbacks.onFrameDocumentReplaced(frameId);
        }
        break;
      }
      case "Page.javascriptDialogOpening": {
        const rawType = params.type as string | undefined;
        const kind: BrowserDialogKind =
          rawType === "alert" || rawType === "confirm" || rawType === "prompt" || rawType === "beforeunload"
            ? rawType
            : "alert";
        this.dialog = { kind, message: String(params.message ?? "") };
        this.callbacks.onBlockedChange(this.blockedState);
        break;
      }
      case "Page.javascriptDialogClosed": {
        if (this.dialog) {
          this.dialog = undefined;
          this.callbacks.onBlockedChange(this.blockedState);
        }
        break;
      }
    }
  }

  private async refreshAllFrameTrees(currentDocumentId?: string): Promise<void> {
    await this.awaitPendingSessions();
    const sessions = this.allSessions();
    const seenFrames = new Set<string>();
    for (const sid of sessions) {
      try {
        const { frameTree } = (await this.send("Page.getFrameTree", {}, sid)) as { frameTree: FrameTreePayload };
        this.ingestFrameTree(frameTree, sid, true, sid === undefined ? currentDocumentId : undefined);
        const collectIds = (node: FrameTreePayload) => {
          seenFrames.add(node.frame.id);
          for (const child of node.childFrames ?? []) collectIds(child);
        };
        collectIds(frameTree);
      } catch {
        if (sid !== undefined) this.childSessions.delete(sid);
      }
    }
    for (const frameId of [...this.frames.keys()]) {
      if (!seenFrames.has(frameId)) {
        this.frames.delete(frameId);
      }
    }
  }

  private async computeFrameGeometry(): Promise<{
    sessionRootOffsets: Map<string | undefined, Point>;
    frameOrigins: Map<string, Point>;
    frameRectsCss: Map<string, Rect>;
    ownerBackendByChildFrame: Map<string, { parentFrameId: string; ownerBackendNodeId: number }>;
    childFrameByOwnerKey: Map<string, string>;
  }> {
    const sessionRootOffsets = new Map<string | undefined, Point>([[undefined, { x: 0, y: 0 }]]);
    const frameOrigins = new Map<string, Point>();
    const frameRectsCss = new Map<string, Rect>();
    const ownerBackendByChildFrame = new Map<string, { parentFrameId: string; ownerBackendNodeId: number }>();
    const childFrameByOwnerKey = new Map<string, string>();

    const orderedFrames = this.topologicalFrames();
    for (const frame of orderedFrames) {
      if (frame.frameId === this.mainFrameId || !frame.parentId) {
        frameOrigins.set(frame.frameId, { x: 0, y: 0 });
        if (frame.isSessionRoot) sessionRootOffsets.set(frame.sessionId, { x: 0, y: 0 });
        continue;
      }
      const parent = this.frames.get(frame.parentId);
      if (!parent) continue;
      const parentSessionOffset = sessionRootOffsets.get(parent.sessionId) ?? { x: 0, y: 0 };
      try {
        const owner = (await this.send("DOM.getFrameOwner", { frameId: frame.frameId }, parent.sessionId)) as {
          backendNodeId?: number;
        };
        if (owner.backendNodeId === undefined) continue;
        ownerBackendByChildFrame.set(frame.frameId, {
          parentFrameId: parent.frameId,
          ownerBackendNodeId: owner.backendNodeId,
        });
        childFrameByOwnerKey.set(`${parent.frameId}\0${owner.backendNodeId}`, frame.frameId);
        const { model } = (await this.send(
          "DOM.getBoxModel",
          { backendNodeId: owner.backendNodeId },
          parent.sessionId,
        )) as { model?: { content?: number[] } };
        if (model?.content && model.content.length >= 8) {
          const box = quadBounds(model.content);
          const origin: Point = {
            x: parentSessionOffset.x + box.x,
            y: parentSessionOffset.y + box.y,
          };
          frameOrigins.set(frame.frameId, origin);
          frameRectsCss.set(frame.frameId, {
            x: origin.x,
            y: origin.y,
            width: box.width,
            height: box.height,
          });
          if (frame.isSessionRoot) {
            sessionRootOffsets.set(frame.sessionId, origin);
          }
        }
      } catch {
        // Cross-frame owner box may not be measurable if detached or hidden
      }
    }

    return {
      sessionRootOffsets,
      frameOrigins,
      frameRectsCss,
      ownerBackendByChildFrame,
      childFrameByOwnerKey,
    };
  }

  private topologicalFrames(): TrackedFrame[] {
    const result: TrackedFrame[] = [];
    const visited = new Set<string>();
    const visit = (frame: TrackedFrame) => {
      if (visited.has(frame.frameId)) return;
      if (frame.parentId && this.frames.has(frame.parentId)) {
        visit(this.frames.get(frame.parentId)!);
      }
      visited.add(frame.frameId);
      result.push(frame);
    };
    if (this.mainFrameId && this.frames.has(this.mainFrameId)) {
      visit(this.frames.get(this.mainFrameId)!);
    }
    for (const frame of this.frames.values()) visit(frame);
    return result;
  }

  private async withFocusEmulation<T>(fn: () => Promise<T>): Promise<T> {
    const sessions = this.allSessions();
    for (const sid of sessions) {
      await this.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sid).catch(() => {});
    }
    try {
      return await fn();
    } finally {
      for (const sid of this.allSessions()) {
        await this.send("Emulation.setFocusEmulationEnabled", { enabled: false }, sid).catch(() => {});
      }
    }
  }

  private requireCurrentView(viewProvider: ViewProvider): BrowserView {
    const view = viewProvider.currentView();
    if (!view) {
      throw new BrowserActionError("browser_unavailable", "The pane browser process is unavailable");
    }
    return view;
  }

  private async recheckMainDocument(expect: BrowserExpect, viewProvider: ViewProvider): Promise<void> {
    const view = this.requireCurrentView(viewProvider);
    if (
      view.browserEpoch !== expect.browserEpoch ||
      view.entryId !== expect.entryId ||
      view.documentId !== expect.documentId
    ) {
      throw new BrowserActionError("stale_view", "The page view has changed since the last observation", { view });
    }
    const { frameTree } = (await this.send("Page.getFrameTree", {}, undefined)) as { frameTree: FrameTreePayload };
    const liveLoaderId = frameTree.frame.loaderId;
    this.mainFrameId = frameTree.frame.id;
    if (this.boundMainDocument?.documentId === expect.documentId) {
      if (this.boundMainDocument.loaderId && this.boundMainDocument.loaderId !== liveLoaderId) {
        this.callbacks.onFrameDocumentReplaced(frameTree.frame.id, liveLoaderId);
        const latestView = viewProvider.currentView() ?? view;
        throw new BrowserActionError("stale_view", "The main-frame document changed before dispatch", {
          view: latestView,
        });
      }
      this.boundMainDocument.loaderId = liveLoaderId;
      this.consumedMainLoaderId = liveLoaderId;
    } else {
      this.boundMainDocument = { documentId: expect.documentId, loaderId: liveLoaderId };
      this.consumedMainLoaderId = liveLoaderId;
    }
    // Confirm display-side documentId did not advance while querying Page.getFrameTree.
    const afterView = this.requireCurrentView(viewProvider);
    if (
      afterView.browserEpoch !== expect.browserEpoch ||
      afterView.entryId !== expect.entryId ||
      afterView.documentId !== expect.documentId
    ) {
      throw new BrowserActionError("stale_view", "The page view has changed since the last observation", {
        view: afterView,
      });
    }
  }

  private async resolveRefTarget(
    refSpace: BrowserRefSpace,
    ref: BrowserRef,
    expect: BrowserExpect,
    viewProvider: ViewProvider,
  ): Promise<{
    entry: RefEntry;
    frame: TrackedFrame;
    sessionId?: string;
    objectId: string;
  }> {
    const lookup = refSpace.lookup(ref);
    if (lookup.status === "stale") {
      const view = this.requireCurrentView(viewProvider);
      throw new BrowserActionError("stale_ref", "The target element reference is no longer valid", {
        ref,
        reason: lookup.reason,
        view,
      });
    }
    const entry = lookup.entry;
    const frame = this.frames.get(entry.frameId);
    if (!frame || (frame.sessionId !== undefined && !this.childSessions.has(frame.sessionId))) {
      throw new BrowserActionError("frame_unavailable", "The target element's frame is unavailable", {
        ref,
        frame: refSpace.frameAlias(entry.frameId, entry.frameId === this.mainFrameId),
      });
    }

    // Re-check the target frame's loaderId inside the engine right before dispatch (§3.3).
    let liveLoaderId: string | undefined;
    try {
      const { frameTree } = (await this.send("Page.getFrameTree", {}, frame.sessionId)) as {
        frameTree: FrameTreePayload;
      };
      const findLoader = (node: FrameTreePayload): string | undefined => {
        if (node.frame.id === entry.frameId) return node.frame.loaderId;
        for (const child of node.childFrames ?? []) {
          const found = findLoader(child);
          if (found) return found;
        }
        return undefined;
      };
      liveLoaderId = findLoader(frameTree);
    } catch {
      throw new BrowserActionError("frame_unavailable", "The target element's frame is unavailable", {
        ref,
        frame: refSpace.frameAlias(entry.frameId, entry.frameId === this.mainFrameId),
      });
    }

    if (!liveLoaderId) {
      refSpace.replaceFrameDocument(entry.frameId);
      const view = this.requireCurrentView(viewProvider);
      throw new BrowserActionError("stale_ref", "The target element's frame document was replaced", {
        ref,
        reason: "document_replaced",
        view,
      });
    }

    if (liveLoaderId !== entry.loaderId) {
      refSpace.replaceFrameDocument(entry.frameId, liveLoaderId);
      const view = this.requireCurrentView(viewProvider);
      if (entry.frameId === this.mainFrameId) {
        throw new BrowserActionError("stale_view", "The main-frame document changed before dispatch", { view });
      }
      throw new BrowserActionError("stale_ref", "The target frame document was replaced", {
        ref,
        reason: "document_replaced",
        view,
      });
    }

    // Check main-frame expect as well if subframe ref.
    if (entry.frameId !== this.mainFrameId) {
      await this.recheckMainDocument(expect, viewProvider);
    }

    let objectId: string | undefined;
    try {
      const resolved = (await this.send(
        "DOM.resolveNode",
        { backendNodeId: entry.backendDOMNodeId },
        frame.sessionId,
      )) as { object?: { objectId?: string } };
      objectId = resolved.object?.objectId;
    } catch {
      objectId = undefined;
    }

    if (!objectId) {
      refSpace.markDetached(ref);
      const view = this.requireCurrentView(viewProvider);
      throw new BrowserActionError("stale_ref", "The target element is no longer connected", {
        ref,
        reason: "detached",
        view,
      });
    }

    const connected = (await this.send(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: "function() { return Boolean(this && this.isConnected); }",
        returnByValue: true,
      },
      frame.sessionId,
    )) as { result?: { value?: boolean } };

    if (connected.result?.value !== true) {
      refSpace.markDetached(ref);
      const view = this.requireCurrentView(viewProvider);
      throw new BrowserActionError("stale_ref", "The target element is no longer connected", {
        ref,
        reason: "detached",
        view,
      });
    }

    return { entry, frame, sessionId: frame.sessionId, objectId };
  }

  /**
   * Where to send trusted mouse input for a ref target. A target inside an out-of-process frame
   * gets its input on that frame's own session, in the session root's viewport points. Input sent
   * to the top-level page is routed into child frames by the compositor's hit-test data, which
   * can still describe the frame's position from before the scroll that just brought the target
   * into view; the input then misses the target.
   */
  private async inputTargetFor(
    frame: TrackedFrame,
    cssPoint: Point,
  ): Promise<{ sessionId?: string; point: Point } | undefined> {
    if (frame.sessionId === undefined) return undefined;
    const { sessionRootOffsets } = await this.computeFrameGeometry();
    const offset = sessionRootOffsets.get(frame.sessionId);
    if (!offset) return undefined;
    return { sessionId: frame.sessionId, point: { x: cssPoint.x - offset.x, y: cssPoint.y - offset.y } };
  }

  /**
   * Bring a target into view with instant scrolling that completes before measurement.
   * A main-frame target uses scrollIntoView. A target inside a child frame is centred in its
   * own document and then, frame by frame, in each ancestor document through the frame owner.
   * Element.scrollIntoView would also scroll ancestor documents, but across a process boundary
   * that propagation is asynchronous and can land after the point has been measured.
   */
  private async scrollTargetIntoView(
    frame: TrackedFrame,
    objectId: string,
    inline: "center" | "nearest",
  ): Promise<void> {
    if (frame.frameId === this.mainFrameId || !frame.parentId) {
      await this.send(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() { this.scrollIntoView({ block: 'center', inline: '${inline}', behavior: 'instant' }); }`,
        },
        frame.sessionId,
      );
      return;
    }
    const centre = async (sessionId: string | undefined, target: string, rect: Rect | null): Promise<Rect | undefined> => {
      const res = (await this.send(
        "Runtime.callFunctionOn",
        {
          objectId: target,
          functionDeclaration: CENTRE_IN_DOCUMENT_FUNCTION,
          arguments: [{ value: rect }, { value: inline }],
          returnByValue: true,
        },
        sessionId,
      )) as { result?: { value?: Rect } };
      return res.result?.value;
    };
    let rect = await centre(frame.sessionId, objectId, null);
    const visited = new Set<string>();
    let current: TrackedFrame | undefined = frame;
    while (rect && current?.parentId && current.frameId !== this.mainFrameId && !visited.has(current.frameId)) {
      visited.add(current.frameId);
      const parent = this.frames.get(current.parentId);
      if (!parent) break;
      try {
        const owner = (await this.send("DOM.getFrameOwner", { frameId: current.frameId }, parent.sessionId)) as {
          backendNodeId?: number;
        };
        if (owner.backendNodeId === undefined) break;
        const resolved = (await this.send(
          "DOM.resolveNode",
          { backendNodeId: owner.backendNodeId },
          parent.sessionId,
        )) as { object?: { objectId?: string } };
        if (!resolved.object?.objectId) break;
        rect = await centre(parent.sessionId, resolved.object.objectId, rect);
      } catch {
        break;
      }
      current = parent;
    }
  }

  private async isElementClippedByAncestor(sessionId: string | undefined, objectId: string): Promise<boolean> {
    try {
      const check = (await this.send(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() {
            if (!this || typeof this.getBoundingClientRect !== "function") return false;
            const r = this.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return true;
            let cx = r.left + r.width / 2;
            let cy = r.top + r.height / 2;
            let doc = this.ownerDocument || document;
            let win = doc.defaultView;
            if (win) {
              const vw = doc.documentElement ? doc.documentElement.clientWidth || win.innerWidth : win.innerWidth;
              const vh = doc.documentElement ? doc.documentElement.clientHeight || win.innerHeight : win.innerHeight;
              if (cx < 0 || cy < 0 || cx > vw || cy > vh) return true;
            }
            const clipsAxis = (ov) => ov === "auto" || ov === "scroll" || ov === "hidden" || ov === "clip";
            const visitedDocs = new Set([doc]);
            let cur = this;
            while (cur) {
              const curWin = (cur.ownerDocument || doc).defaultView;
              const curStyle = curWin && curWin.getComputedStyle ? curWin.getComputedStyle(cur) : null;
              const isFixed = curStyle && curStyle.position === "fixed";
              let parent = null;
              if (!isFixed) {
                parent = cur.parentElement;
                if (!parent && cur.getRootNode) {
                  const root = cur.getRootNode();
                  if (root && root.host) parent = root.host;
                }
              }
              if (parent) {
                if (parent !== doc.body && parent !== doc.documentElement) {
                  const pWin = (parent.ownerDocument || doc).defaultView;
                  const style = pWin && pWin.getComputedStyle ? pWin.getComputedStyle(parent) : null;
                  if (style) {
                    const clipX = clipsAxis(style.overflowX) || clipsAxis(style.overflow);
                    const clipY = clipsAxis(style.overflowY) || clipsAxis(style.overflow);
                    if (clipX || clipY) {
                      const pr = parent.getBoundingClientRect();
                      const left = pr.left + (parent.clientLeft || 0);
                      const top = pr.top + (parent.clientTop || 0);
                      const right = parent.clientWidth > 0 ? left + parent.clientWidth : pr.right;
                      const bottom = parent.clientHeight > 0 ? top + parent.clientHeight : pr.bottom;
                      if (clipX && (cx < left || cx > right)) return true;
                      if (clipY && (cy < top || cy > bottom)) return true;
                    }
                  }
                }
                cur = parent;
                continue;
              }
              const frameEl = win && win.frameElement;
              if (!frameEl || typeof frameEl.getBoundingClientRect !== "function") break;
              const parentDoc = frameEl.ownerDocument;
              if (!parentDoc || visitedDocs.has(parentDoc)) break;
              visitedDocs.add(parentDoc);
              const fr = frameEl.getBoundingClientRect();
              const pWin = parentDoc.defaultView;
              const fStyle = pWin && pWin.getComputedStyle ? pWin.getComputedStyle(frameEl) : null;
              const bl = fStyle ? parseFloat(fStyle.borderLeftWidth) || 0 : 0;
              const bt = fStyle ? parseFloat(fStyle.borderTopWidth) || 0 : 0;
              const pl = fStyle ? parseFloat(fStyle.paddingLeft) || 0 : 0;
              const pt = fStyle ? parseFloat(fStyle.paddingTop) || 0 : 0;
              cx += fr.left + bl + pl;
              cy += fr.top + bt + pt;
              if (cx < fr.left || cx > fr.right || cy < fr.top || cy > fr.bottom) return true;
              doc = parentDoc;
              win = pWin;
              if (win) {
                const vw = doc.documentElement ? doc.documentElement.clientWidth || win.innerWidth : win.innerWidth;
                const vh = doc.documentElement ? doc.documentElement.clientHeight || win.innerHeight : win.innerHeight;
                if (cx < 0 || cy < 0 || cx > vw || cy > vh) return true;
              }
              cur = frameEl;
            }
            return false;
          }`,
          returnByValue: true,
        },
        sessionId,
      )) as { result?: { value?: boolean } };
      return check.result?.value === true;
    } catch {
      return false;
    }
  }

  private async getElementTopCssCenter(
    entry: RefEntry,
    frame: TrackedFrame,
    objectId: string,
    viewport: Viewport,
    zoom: number,
    viewProvider: ViewProvider,
  ): Promise<Point> {
    const readCenter = async (): Promise<{ center?: Point; frameRectsCss: Map<string, Rect> }> => {
      const { sessionRootOffsets, frameRectsCss } = await this.computeFrameGeometry();
      const sessionOffset = sessionRootOffsets.get(frame.sessionId) ?? { x: 0, y: 0 };
      try {
        const { quads } = (await this.send(
          "DOM.getContentQuads",
          { backendNodeId: entry.backendDOMNodeId },
          frame.sessionId,
        )) as { quads?: number[][] };
        const valid = quads?.find((q) => {
          if (q.length < 8) return false;
          const b = quadBounds(q);
          return b.width > 0 && b.height > 0;
        });
        if (valid) {
          const c = quadCenter(valid);
          return { center: { x: sessionOffset.x + c.x, y: sessionOffset.y + c.y }, frameRectsCss };
        }
      } catch {
        // Fallback to getBoxModel below
      }
      try {
        const { model } = (await this.send(
          "DOM.getBoxModel",
          { backendNodeId: entry.backendDOMNodeId },
          frame.sessionId,
        )) as { model?: { content?: number[]; border?: number[] } };
        const q = model?.content ?? model?.border;
        if (q && q.length >= 8) {
          const c = quadCenter(q);
          return { center: { x: sessionOffset.x + c.x, y: sessionOffset.y + c.y }, frameRectsCss };
        }
      } catch {
        // ignore
      }
      return { center: undefined, frameRectsCss };
    };

    const isInsideAncestorFrameRects = (pt: Point, frameRectsCss: Map<string, Rect>): boolean => {
      const visited = new Set<string>();
      let fid: string | null = frame.frameId;
      while (fid && fid !== this.mainFrameId && !visited.has(fid)) {
        visited.add(fid);
        const rect = frameRectsCss.get(fid);
        if (rect && (pt.x < rect.x || pt.x > rect.x + rect.width || pt.y < rect.y || pt.y > rect.y + rect.height)) {
          return false;
        }
        fid = this.frames.get(fid)?.parentId ?? null;
      }
      return true;
    };

    const safeZoom = zoom > 0 ? zoom : 1;
    let { center, frameRectsCss } = await readCenter();
    let inView =
      center !== undefined &&
      isPointInViewport({ x: center.x * safeZoom, y: center.y * safeZoom }, viewport) &&
      isInsideAncestorFrameRects(center, frameRectsCss);

    if (inView) {
      const clipped = await this.isElementClippedByAncestor(frame.sessionId, objectId);
      if (clipped) inView = false;
    }

    if (!inView) {
      await this.scrollTargetIntoView(frame, objectId, "center");
      ({ center } = await readCenter());
    }

    if (!center) {
      throw new BrowserActionError("outside_viewport", "The target element has no visible geometry", {
        view: this.requireCurrentView(viewProvider),
      });
    }
    return center;
  }

  private async hitTest(
    cssX: number,
    cssY: number,
    refSpace: BrowserRefSpace,
    expectedTarget?: { entry: RefEntry; frame: TrackedFrame; objectId: string },
  ): Promise<BrowserHit> {
    const { childFrameByOwnerKey } = await this.computeFrameGeometry();

    let currentSession: string | undefined = undefined;
    let localX = cssX;
    let localY = cssY;
    let hitBackendNodeId: number | undefined;
    let hitFrameId: string | undefined;
    const visitedSessions = new Set<string | undefined>();

    while (!visitedSessions.has(currentSession)) {
      visitedSessions.add(currentSession);
      let loc: { backendNodeId?: number; frameId?: string } | undefined;
      // DOM.getNodeForLocation hit-tests in document coordinates; localX/localY are viewport points.
      const scroll = (await this.readScrollOffset(currentSession)) ?? { x: 0, y: 0 };
      try {
        loc = (await this.send(
          "DOM.getNodeForLocation",
          {
            x: Math.round(localX + scroll.x),
            y: Math.round(localY + scroll.y),
            includeUserAgentShadowDOM: false,
          },
          currentSession,
        )) as { backendNodeId?: number; frameId?: string };
      } catch {
        break;
      }
      if (loc.backendNodeId === undefined) break;
      hitBackendNodeId = loc.backendNodeId;
      hitFrameId = loc.frameId ?? this.sessionRootFrameId(currentSession);

      // If hit node owns an OOPIF child frame, translate into child session and descend.
      const ownerKey: string | undefined = hitFrameId ? `${hitFrameId}\0${hitBackendNodeId}` : undefined;
      const childFrameId: string | undefined = ownerKey ? childFrameByOwnerKey.get(ownerKey) : undefined;
      const childFrame: TrackedFrame | undefined = childFrameId ? this.frames.get(childFrameId) : undefined;
      if (childFrame && childFrame.sessionId !== currentSession && !visitedSessions.has(childFrame.sessionId)) {
        try {
          const { model } = (await this.send(
            "DOM.getBoxModel",
            { backendNodeId: hitBackendNodeId },
            currentSession,
          )) as { model?: { content?: number[] } };
          if (model?.content && model.content.length >= 8) {
            const box = quadBounds(model.content);
            localX -= box.x;
            localY -= box.y;
            currentSession = childFrame.sessionId;
            continue;
          }
        } catch {
          break;
        }
      }
      break;
    }

    if (hitBackendNodeId === undefined || !hitFrameId) {
      return { ref: null, matched: !expectedTarget };
    }

    const hitRefEntry = refSpace.findByNode(hitFrameId, hitBackendNodeId);

    if (expectedTarget) {
      if (hitFrameId === expectedTarget.entry.frameId && hitBackendNodeId === expectedTarget.entry.backendDOMNodeId) {
        return {
          ref: expectedTarget.entry.ref,
          role: expectedTarget.entry.role,
          name: expectedTarget.entry.name,
          matched: true,
        };
      }
      if (!hitRefEntry && hitFrameId === expectedTarget.entry.frameId) {
        // Check whether the topmost hit node is a non-ref descendant inside the target element (e.g. <span> inside <button>).
        const contained = await this.isBackendNodeInside(
          expectedTarget.frame.sessionId,
          expectedTarget.objectId,
          hitBackendNodeId,
        );
        if (contained) {
          return {
            ref: expectedTarget.entry.ref,
            role: expectedTarget.entry.role,
            name: expectedTarget.entry.name,
            matched: true,
          };
        }
      }
      if (hitRefEntry) {
        return {
          ref: hitRefEntry.ref,
          role: hitRefEntry.role,
          name: hitRefEntry.name,
          matched: hitRefEntry.ref === expectedTarget.entry.ref,
        };
      }
      const cover = await this.describeUnrefNode(currentSession, hitBackendNodeId);
      return {
        ref: null,
        ...(cover.role ? { role: cover.role } : {}),
        ...(cover.name !== undefined ? { name: cover.name } : {}),
        matched: false,
      };
    }

    // Coordinate (point) click: matched is true because input lands on the requested viewport point.
    if (hitRefEntry) {
      return {
        ref: hitRefEntry.ref,
        role: hitRefEntry.role,
        name: hitRefEntry.name,
        matched: true,
      };
    }
    return { ref: null, matched: true };
  }

  private sessionRootFrameId(sessionId?: string): string | undefined {
    for (const frame of this.frames.values()) {
      if (frame.sessionId === sessionId && frame.isSessionRoot) return frame.frameId;
    }
    return undefined;
  }

  private async isBackendNodeInside(
    sessionId: string | undefined,
    ancestorObjectId: string,
    candidateBackendNodeId: number,
  ): Promise<boolean> {
    try {
      const resolved = (await this.send(
        "DOM.resolveNode",
        { backendNodeId: candidateBackendNodeId },
        sessionId,
      )) as { object?: { objectId?: string } };
      if (!resolved.object?.objectId) return false;
      const check = (await this.send(
        "Runtime.callFunctionOn",
        {
          objectId: ancestorObjectId,
          arguments: [{ objectId: resolved.object.objectId }],
          functionDeclaration: "function(candidate) { return Boolean(candidate && this.contains(candidate)); }",
          returnByValue: true,
        },
        sessionId,
      )) as { result?: { value?: boolean } };
      return check.result?.value === true;
    } catch {
      return false;
    }
  }

  private async describeUnrefNode(
    sessionId: string | undefined,
    backendNodeId: number,
  ): Promise<{ role?: string; name?: string }> {
    try {
      const resolved = (await this.send("DOM.resolveNode", { backendNodeId }, sessionId)) as {
        object?: { objectId?: string };
      };
      if (!resolved.object?.objectId) return {};
      const info = (await this.send(
        "Runtime.callFunctionOn",
        {
          objectId: resolved.object.objectId,
          functionDeclaration: `function() {
            const role = this.getAttribute && this.getAttribute("role") || (this.tagName ? this.tagName.toLowerCase() : "");
            const name = (this.getAttribute && (this.getAttribute("aria-label") || this.getAttribute("title"))) || (this.textContent || "").trim().slice(0, 80);
            return { role, name };
          }`,
          returnByValue: true,
        },
        sessionId,
      )) as { result?: { value?: { role?: string; name?: string } } };
      return info.result?.value ?? {};
    } catch {
      return {};
    }
  }

  private async findActiveElementSessionAndInfo(
    refSpace: BrowserRefSpace,
  ): Promise<{ sessionId?: string; editable: boolean; focused: BrowserHit | null }> {
    let currentSession: string | undefined = undefined;
    const { childFrameByOwnerKey } = await this.computeFrameGeometry();
    const visitedSessions = new Set<string | undefined>();

    while (!visitedSessions.has(currentSession)) {
      visitedSessions.add(currentSession);
      const evalRes = (await this.send(
        "Runtime.evaluate",
        {
          expression: `(() => {
            let doc = document;
            const visitedDocs = new Set([doc]);
            while (doc.activeElement && (doc.activeElement.tagName || "").toUpperCase() === 'IFRAME' && doc.activeElement.contentDocument) {
              const nextDoc = doc.activeElement.contentDocument;
              if (visitedDocs.has(nextDoc)) break;
              visitedDocs.add(nextDoc);
              doc = nextDoc;
            }
            return doc.activeElement;
          })()`,
          returnByValue: false,
        },
        currentSession,
      )) as { result?: { objectId?: string } };
      const objectId = evalRes.result?.objectId;
      if (!objectId) return { sessionId: currentSession, editable: false, focused: null };

      const described = (await this.send("DOM.describeNode", { objectId }, currentSession)) as {
        node?: { backendNodeId?: number; nodeName?: string; frameId?: string };
      };
      const backendNodeId = described.node?.backendNodeId;
      const nodeName = described.node?.nodeName?.toUpperCase();

      if (nodeName === "IFRAME" && backendNodeId !== undefined) {
        // Check if this iframe owns an OOPIF child session.
        let matchedChild: TrackedFrame | undefined;
        for (const [ownerKey, childFrameId] of childFrameByOwnerKey) {
          if (ownerKey.endsWith(`\0${backendNodeId}`)) {
            const candidate = this.frames.get(childFrameId);
            if (candidate && candidate.sessionId !== currentSession && !visitedSessions.has(candidate.sessionId)) {
              matchedChild = candidate;
              break;
            }
          }
        }
        if (matchedChild) {
          currentSession = matchedChild.sessionId;
          continue;
        }
      }

      const check = (await this.send(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() {
            if (!this || this.nodeType !== 1) return { editable: false, isBody: false };
            const doc = this.ownerDocument || document;
            if (this === doc.documentElement) return { editable: false, isBody: false };
            if (this === doc.body && !this.isContentEditable) return { editable: false, isBody: true };
            if (this.isContentEditable) return { editable: true, isBody: false };
            const tag = (this.tagName || "").toUpperCase();
            if (tag === "TEXTAREA") return { editable: !this.disabled && !this.readOnly, isBody: false };
            if (tag === "INPUT") {
              const nonText = new Set(["button","submit","reset","checkbox","radio","file","image","hidden","range","color"]);
              return { editable: !this.disabled && !this.readOnly && !nonText.has((this.type || "text").toLowerCase()), isBody: false };
            }
            return { editable: false, isBody: false };
          }`,
          returnByValue: true,
        },
        currentSession,
      )) as { result?: { value?: { editable: boolean; isBody: boolean } } };

      const editable = check.result?.value?.editable === true;
      const isBody = check.result?.value?.isBody === true;
      if (isBody || backendNodeId === undefined) {
        return { sessionId: currentSession, editable, focused: null };
      }

      // Find ref entry across frames in this session.
      let foundEntry: RefEntry | undefined;
      for (const frame of this.frames.values()) {
        if (frame.sessionId !== currentSession) continue;
        const candidate = refSpace.findByNode(frame.frameId, backendNodeId);
        if (candidate) {
          foundEntry = candidate;
          break;
        }
      }
      const focused: BrowserHit = foundEntry
        ? { ref: foundEntry.ref, role: foundEntry.role, name: foundEntry.name, matched: true }
        : { ref: null, matched: true };
      return { sessionId: currentSession, editable, focused };
    }

    return { sessionId: currentSession, editable: false, focused: null };
  }

  private async isElementEditable(sessionId: string | undefined, objectId: string): Promise<boolean> {
    const check = (await this.send(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: `function() {
          if (!this || this.nodeType !== 1) return false;
          if (this.isContentEditable) return true;
          const tag = (this.tagName || "").toUpperCase();
          if (tag === "TEXTAREA") return !this.disabled && !this.readOnly;
          if (tag === "INPUT") {
            const nonText = new Set(["button","submit","reset","checkbox","radio","file","image","hidden","range","color"]);
            return !this.disabled && !this.readOnly && !nonText.has((this.type || "text").toLowerCase());
          }
          return false;
        }`,
        returnByValue: true,
      },
      sessionId,
    )) as { result?: { value?: boolean } };
    return check.result?.value === true;
  }

  private async sendKeyOrInsert(
    sessionId: string | undefined,
    method: "Input.dispatchKeyEvent" | "Input.insertText",
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.send(method, params, sessionId);
    } catch (error) {
      if (sessionId !== undefined) {
        await this.send(method, params, undefined);
      } else {
        throw error;
      }
    }
  }

  private async readMainScrollOffset(): Promise<Point | undefined> {
    return this.readScrollOffset(undefined);
  }

  /** Scroll offset of the document at the root of a target session (the page for the main session). */
  private async readScrollOffset(sessionId: string | undefined): Promise<Point | undefined> {
    try {
      const res = (await this.send(
        "Runtime.evaluate",
        { expression: "({ x: window.scrollX || 0, y: window.scrollY || 0 })", returnByValue: true },
        sessionId,
      )) as { result?: { value?: Point } };
      const val = res.result?.value;
      if (val && Number.isFinite(val.x) && Number.isFinite(val.y)) return val;
    } catch {
      // ignore
    }
    return undefined;
  }

  // --- Public Actions ---

  async snapshot(
    refSpace: BrowserRefSpace,
    interactive: boolean,
    viewProvider: ViewProvider,
    expectedEntryId: string,
    expectedDocumentId: string,
  ): Promise<BrowserResult> {
    await this.ensureAttached(expectedDocumentId);
    await this.refreshAllFrameTrees(expectedDocumentId);

    const startView = this.requireCurrentView(viewProvider);
    if (startView.entryId !== expectedEntryId || startView.documentId !== expectedDocumentId) {
      throw new BrowserActionError("stale_view", "The page changed during snapshot", { view: startView });
    }

    const zoom = this.contents.getZoomFactor() || 1;
    const sessions = this.allSessions();
    const enabledAccessibilitySessions: Array<string | undefined> = [];

    try {
      for (const sid of sessions) {
        try {
          await this.send("Accessibility.enable", {}, sid);
          enabledAccessibilitySessions.push(sid);
        } catch {
          // Session may have detached
        }
      }

      // 1. Capture DOMSnapshot bulk geometry per session + activeElement backendNodeIds.
      const docGeometryByFrame = new Map<
        string,
        { rects: Map<number, readonly [number, number, number, number]>; scroll: Point }
      >();
      const activeBackendIdsBySession = new Map<string | undefined, Set<number>>();

      for (const sid of sessions) {
        try {
          const snap = (await this.send(
            "DOMSnapshot.captureSnapshot",
            { computedStyles: [], includeDOMRects: true },
            sid,
          )) as DomSnapshotResult;
          const strings = snap.strings ?? [];
          for (const doc of snap.documents ?? []) {
            const frameId = doc.frameId !== undefined ? strings[doc.frameId] : undefined;
            if (!frameId) continue;
            const backendIds = doc.nodes?.backendNodeId ?? [];
            const nodeIndices = doc.layout?.nodeIndex ?? [];
            const bounds = doc.layout?.bounds ?? [];
            const rects = new Map<number, readonly [number, number, number, number]>();
            for (let i = 0; i < nodeIndices.length; i++) {
              const nodeIdx = nodeIndices[i];
              const backendId = backendIds[nodeIdx];
              const b = bounds[i];
              if (backendId !== undefined && b && b.length >= 4 && !rects.has(backendId)) {
                rects.set(backendId, [b[0], b[1], b[2], b[3]]);
              }
            }
            docGeometryByFrame.set(frameId, {
              rects,
              scroll: { x: doc.scrollOffsetX ?? 0, y: doc.scrollOffsetY ?? 0 },
            });
          }
        } catch {
          // Continue with partial geometry if a subframe session detached
        }

        // Identify the activeElement in this session without firing any focus events.
        const activeSet = new Set<number>();
        try {
          const evalRes = (await this.send(
            "Runtime.evaluate",
            {
              expression: `(() => {
                let doc = document;
                const visitedDocs = new Set([doc]);
                while (doc.activeElement && (doc.activeElement.tagName || "").toUpperCase() === 'IFRAME' && doc.activeElement.contentDocument) {
                  const nextDoc = doc.activeElement.contentDocument;
                  if (visitedDocs.has(nextDoc)) break;
                  visitedDocs.add(nextDoc);
                  doc = nextDoc;
                }
                const el = doc.activeElement;
                if (!el || el === doc.documentElement) return null;
                if (el === doc.body && !el.isContentEditable && el.tabIndex < 0) return null;
                if ((el.tagName || "").toUpperCase() === 'IFRAME') return null;
                return el;
              })()`,
              returnByValue: false,
            },
            sid,
          )) as { result?: { objectId?: string } };
          if (evalRes.result?.objectId) {
            const desc = (await this.send("DOM.describeNode", { objectId: evalRes.result.objectId }, sid)) as {
              node?: { backendNodeId?: number };
            };
            if (desc.node?.backendNodeId !== undefined) activeSet.add(desc.node.backendNodeId);
          }
        } catch {
          // ignore
        }
        activeBackendIdsBySession.set(sid, activeSet);
      }

      // 2. Compose frame offsets in top-level viewport CSS pixels.
      const { frameOrigins, frameRectsCss, ownerBackendByChildFrame } = await this.computeFrameGeometry();

      // Update main-frame scrollOffset on the snapshot's view so scrollOffset is immediately fresh.
      const mainGeom = this.mainFrameId ? docGeometryByFrame.get(this.mainFrameId) : undefined;
      if (mainGeom) {
        viewProvider.updateScrollOffset?.(mainGeom.scroll);
      }

      // 3. Collect Accessibility.getFullAXTree({frameId}) for each frame.
      const orderedFrames = this.topologicalFrames();
      const frameAxNodes = new Map<string, CdpAxNode[]>();
      const frameAvailable = new Map<string, { available: boolean; reason?: string }>();
      const selectOptionsByFrame = new Map<
        string,
        Map<number, Array<{ value: string; label: string; selected: boolean }>>
      >();

      for (const frame of orderedFrames) {
        try {
          const { nodes } = (await this.send(
            "Accessibility.getFullAXTree",
            { frameId: frame.frameId },
            frame.sessionId,
          )) as { nodes?: CdpAxNode[] };
          const list = nodes ?? [];
          frameAxNodes.set(frame.frameId, list);
          frameAvailable.set(frame.frameId, { available: true });

          // Read live <select> options for combobox/listbox nodes.
          const selectMap = new Map<number, Array<{ value: string; label: string; selected: boolean }>>();
          for (const ax of list) {
            const role = normalizeAxRole(ax.role?.value);
            if ((role === "combobox" || role === "listbox") && ax.backendDOMNodeId !== undefined) {
              try {
                const resolved = (await this.send(
                  "DOM.resolveNode",
                  { backendNodeId: ax.backendDOMNodeId },
                  frame.sessionId,
                )) as { object?: { objectId?: string } };
                if (resolved.object?.objectId) {
                  const res = (await this.send(
                    "Runtime.callFunctionOn",
                    {
                      objectId: resolved.object.objectId,
                      functionDeclaration: `function() {
                        if (!this || this.nodeType !== 1 || (this.tagName || "").toUpperCase() !== "SELECT") return null;
                        return Array.from(this.options || []).map((o) => ({
                          value: o.value,
                          label: o.label || (o.textContent || "").trim(),
                          selected: Boolean(o.selected),
                        }));
                      }`,
                      returnByValue: true,
                    },
                    frame.sessionId,
                  )) as { result?: { value?: Array<{ value: string; label: string; selected: boolean }> | null } };
                  if (Array.isArray(res.result?.value)) {
                    selectMap.set(ax.backendDOMNodeId, res.result.value);
                  }
                }
              } catch {
                // Non-select or detached
              }
            }
          }
          selectOptionsByFrame.set(frame.frameId, selectMap);
        } catch (error) {
          frameAxNodes.set(frame.frameId, []);
          frameAvailable.set(frame.frameId, {
            available: false,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // 4. Build trees bottom-up (children before parents) so child frame trees stitch into owning <iframe> nodes,
      //    wait — ref assignment must happen in document order! Let's build top-down so parent nodes and iframe
      //    elements receive lower refs before their child frame's nodes!
      const viewNow = this.requireCurrentView(viewProvider);
      const effectiveViewport: Viewport = mainGeom
        ? { ...viewNow.viewport, scrollOffset: mainGeom.scroll }
        : viewNow.viewport;
      const frameEntries = new Map<string, BrowserFrame>();
      const childrenByParentFrame = new Map<string, TrackedFrame[]>();

      for (const frame of orderedFrames) {
        const isMain = frame.frameId === this.mainFrameId;
        const alias = refSpace.frameAlias(frame.frameId, isMain);
        const parentAlias = frame.parentId && this.frames.has(frame.parentId)
          ? refSpace.frameAlias(frame.parentId, frame.parentId === this.mainFrameId)
          : null;
        const cssRect = frameRectsCss.get(frame.frameId);
        const frameRect: Rect | null = isMain
          ? { x: 0, y: 0, width: effectiveViewport.width, height: effectiveViewport.height }
          : cssRect
            ? {
                x: cssRect.x * zoom,
                y: cssRect.y * zoom,
                width: cssRect.width * zoom,
                height: cssRect.height * zoom,
              }
            : null;
        const avail = frameAvailable.get(frame.frameId) ?? { available: true };
        frameEntries.set(frame.frameId, {
          frame: alias,
          parent: parentAlias,
          owner: null,
          url: frame.url,
          origin: frame.origin,
          rect: frameRect,
          available: avail.available,
          ...(avail.reason ? { reason: avail.reason } : {}),
        });
        if (frame.parentId) {
          let list = childrenByParentFrame.get(frame.parentId);
          if (!list) {
            list = [];
            childrenByParentFrame.set(frame.parentId, list);
          }
          list.push(frame);
        }
      }

      // Build top-down in document order: when we encounter an <iframe> owning a child frame, we build the
      // child frame right inside it so refs strictly follow document order across nested frames!
      const builtFrames = new Set<string>();
      const buildFrameRecursive = (frame: TrackedFrame): BrowserNode[] => {
        if (builtFrames.has(frame.frameId)) return [];
        builtFrames.add(frame.frameId);
        const isMain = frame.frameId === this.mainFrameId;
        const alias = refSpace.frameAlias(frame.frameId, isMain);
        const axNodes = frameAxNodes.get(frame.frameId) ?? [];
        const geom = docGeometryByFrame.get(frame.frameId);
        const frameOriginCss = frameOrigins.get(frame.frameId) ?? { x: 0, y: 0 };
        const scrollOffsetCss = geom?.scroll ?? { x: 0, y: 0 };
        const domRectsCss = geom?.rects ?? new Map<number, readonly [number, number, number, number]>();
        const activeBackendIds = activeBackendIdsBySession.get(frame.sessionId) ?? new Set<number>();
        const selectOptions = selectOptionsByFrame.get(frame.frameId) ?? new Map();

        // Map owner backendNodeId -> child frame record
        const childByOwner = new Map<number, TrackedFrame>();
        for (const child of childrenByParentFrame.get(frame.frameId) ?? []) {
          const ownerInfo = ownerBackendByChildFrame.get(child.frameId);
          if (ownerInfo && ownerInfo.parentFrameId === frame.frameId) {
            childByOwner.set(ownerInfo.ownerBackendNodeId, child);
          }
        }

        const byId = new Map<string, CdpAxNode>();
        const referenced = new Set<string>();
        for (const node of axNodes) {
          byId.set(node.nodeId, node);
          for (const cid of node.childIds ?? []) referenced.add(cid);
        }
        const roots = axNodes.filter((node) => !referenced.has(node.nodeId));
        const visited = new Set<string>();

        const visit = (axNode: CdpAxNode): BrowserNode[] => {
          if (visited.has(axNode.nodeId)) return [];
          visited.add(axNode.nodeId);

          const rawRole = axNode.role?.value;
          const role = normalizeAxRole(rawRole);
          const backendId = axNode.backendDOMNodeId;
          const ownedChildFrame = backendId !== undefined ? childByOwner.get(backendId) : undefined;

          const drop =
            !ownedChildFrame &&
            (axNode.ignored === true ||
              STRUCTURAL_DROP_ROLES.has(rawRole ?? "") ||
              STRUCTURAL_DROP_ROLES.has(role) ||
              backendId === undefined);

          if (drop) {
            const hoisted: BrowserNode[] = [];
            for (const cid of axNode.childIds ?? []) {
              const child = byId.get(cid);
              if (child) hoisted.push(...visit(child));
            }
            return hoisted;
          }

          const effectiveBackendId = backendId!;
          const name = typeof axNode.name?.value === "string" ? axNode.name.value : "";
          const { states, level } = extractAxStatesAndLevel(axNode, activeBackendIds.has(effectiveBackendId));
          const effectiveRole = ownedChildFrame ? "iframe" : role;
          const ref = refSpace.assign(frame.frameId, frame.loaderId, effectiveBackendId, effectiveRole, name);

          const rawRect = domRectsCss.get(effectiveBackendId);
          const rect = rawRect
            ? cssRectToViewportRect(rawRect, frameOriginCss, scrollOffsetCss, zoom)
            : ownedChildFrame
              ? frameEntries.get(ownedChildFrame.frameId)?.rect ?? null
              : null;
          const inViewport = isRectInViewport(rect, effectiveViewport);

          const node: BrowserNode = {
            ref,
            role: effectiveRole,
            name,
            frame: alias,
            rect,
            inViewport,
            states,
          };

          if (axNode.value?.value !== undefined && axNode.value.value !== null) {
            node.value = String(axNode.value.value);
          }
          const desc = axNode.description?.value;
          if (typeof desc === "string" && desc.length > 0) {
            node.description = desc;
          }
          if (level !== undefined) {
            node.level = level;
          }
          const opts = selectOptions.get(effectiveBackendId);
          if (opts) node.options = opts;

          const children: BrowserNode[] = [];
          for (const cid of axNode.childIds ?? []) {
            const child = byId.get(cid);
            if (child) children.push(...visit(child));
          }
          if (ownedChildFrame) {
            const childFrameEntry = frameEntries.get(ownedChildFrame.frameId);
            if (childFrameEntry) childFrameEntry.owner = ref;
            children.push(...buildFrameRecursive(ownedChildFrame));
          }
          if (children.length > 0) node.children = children;
          return [node];
        };

        const out: BrowserNode[] = [];
        for (const root of roots) out.push(...visit(root));

        // If any child frame wasn't visited through an AX <iframe> node, still include its nodes.
        for (const child of childrenByParentFrame.get(frame.frameId) ?? []) {
          if (!builtFrames.has(child.frameId)) {
            out.push(...buildFrameRecursive(child));
          }
        }
        return out;
      };

      const mainFrame = this.mainFrameId ? this.frames.get(this.mainFrameId) : orderedFrames[0];
      const fullTree = mainFrame ? buildFrameRecursive(mainFrame) : [];
      const nodes = interactive ? filterInteractiveNodes(fullTree) : fullTree;
      const frames = orderedFrames
        .map((f) => frameEntries.get(f.frameId))
        .filter((f): f is BrowserFrame => !!f);

      // Parts that could not be read are left out above. A page that stopped answering has no snapshot.
      if (this.notAnswering) throw this.notAnswering;
      // Verify entry/document did not change during collection.
      const finalView = this.requireCurrentView(viewProvider);
      if (finalView.entryId !== expectedEntryId || finalView.documentId !== expectedDocumentId) {
        throw new BrowserActionError("stale_view", "The page changed during snapshot", { view: finalView });
      }

      const view: BrowserView = mainGeom
        ? { ...finalView, viewport: { ...finalView.viewport, scrollOffset: mainGeom.scroll } }
        : finalView;

      return { view, frames, nodes };
    } finally {
      for (const sid of enabledAccessibilitySessions) {
        await this.send("Accessibility.disable", {}, sid).catch(() => {});
      }
    }
  }

  async click(
    refSpace: BrowserRefSpace,
    target: BrowserRefTarget | BrowserPointTarget,
    viewProvider: ViewProvider,
    expect: BrowserExpect,
  ): Promise<BrowserResult> {
    await this.ensureAttached(expect.documentId);
    return this.withFocusEmulation(async () => {
      await this.recheckMainDocument(expect, viewProvider);
      const view = this.requireCurrentView(viewProvider);
      const zoom = this.contents.getZoomFactor() || 1;

      let cssPoint: Point;
      let hit: BrowserHit;
      let input: { sessionId?: string; point: Point } | undefined;

      if ("ref" in target) {
        const resolved = await this.resolveRefTarget(refSpace, target.ref, expect, viewProvider);
        cssPoint = await this.getElementTopCssCenter(
          resolved.entry,
          resolved.frame,
          resolved.objectId,
          view.viewport,
          zoom,
          viewProvider,
        );
        hit = await this.hitTest(cssPoint.x, cssPoint.y, refSpace, resolved);
        input = await this.inputTargetFor(resolved.frame, cssPoint);
      } else {
        if (!isPointInViewport(target.point, view.viewport)) {
          throw new BrowserActionError("outside_viewport", "Coordinate target lies outside the pane viewport", {
            point: target.point,
            view,
          });
        }
        cssPoint = viewportPointToCssPoint(target.point, zoom);
        hit = await this.hitTest(cssPoint.x, cssPoint.y, refSpace);
      }

      const at = input?.point ?? cssPoint;
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: at.x,
        y: at.y,
        button: "none",
        buttons: 0,
      }, input?.sessionId);
      await this.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: at.x,
        y: at.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
      }, input?.sessionId);
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: at.x,
        y: at.y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      }, input?.sessionId);

      const afterView = this.requireCurrentView(viewProvider);
      const dispatchedPoint: Point = "point" in target
        ? target.point
        : { x: cssPoint.x * zoom, y: cssPoint.y * zoom };
      return {
        view: afterView,
        hit,
        dispatched: { point: dispatchedPoint },
      };
    });
  }

  async type(
    refSpace: BrowserRefSpace,
    target: BrowserRefTarget | null,
    text: string,
    viewProvider: ViewProvider,
    expect: BrowserExpect,
  ): Promise<BrowserResult> {
    await this.ensureAttached(expect.documentId);
    return this.withFocusEmulation(async () => {
      await this.recheckMainDocument(expect, viewProvider);
      let sessionId: string | undefined;
      let focused: BrowserHit | null = null;

      if (target) {
        const resolved = await this.resolveRefTarget(refSpace, target.ref, expect, viewProvider);
        const editable = await this.isElementEditable(resolved.sessionId, resolved.objectId);
        if (!editable) {
          throw new BrowserActionError("not_editable", "The target element is not editable", { ref: target.ref });
        }
        await this.send("DOM.focus", { backendNodeId: resolved.entry.backendDOMNodeId }, resolved.sessionId);
        sessionId = resolved.sessionId;
        focused = {
          ref: resolved.entry.ref,
          role: resolved.entry.role,
          name: resolved.entry.name,
          matched: true,
        };
      } else {
        const active = await this.findActiveElementSessionAndInfo(refSpace);
        if (!active.editable) {
          throw new BrowserActionError("not_editable", "The focused element is not editable", {
            ref: active.focused?.ref ?? null,
          });
        }
        sessionId = active.sessionId;
        focused = active.focused;
      }

      for (const step of buildTypeSteps(text)) {
        if (step.kind === "key") {
          await this.sendKeyOrInsert(sessionId, "Input.dispatchKeyEvent", step.down);
          await this.sendKeyOrInsert(sessionId, "Input.dispatchKeyEvent", step.up);
        } else {
          await this.sendKeyOrInsert(sessionId, "Input.insertText", { text: step.text });
        }
      }

      const afterView = this.requireCurrentView(viewProvider);
      return { view: afterView, focused };
    });
  }

  async fill(
    refSpace: BrowserRefSpace,
    target: BrowserRefTarget,
    text: string,
    viewProvider: ViewProvider,
    expect: BrowserExpect,
  ): Promise<BrowserResult> {
    await this.ensureAttached(expect.documentId);
    return this.withFocusEmulation(async () => {
      await this.recheckMainDocument(expect, viewProvider);
      const resolved = await this.resolveRefTarget(refSpace, target.ref, expect, viewProvider);
      const editable = await this.isElementEditable(resolved.sessionId, resolved.objectId);
      if (!editable) {
        throw new BrowserActionError("not_editable", "The target element is not editable", { ref: target.ref });
      }
      await this.send("DOM.focus", { backendNodeId: resolved.entry.backendDOMNodeId }, resolved.sessionId);
      await this.send(
        "Runtime.callFunctionOn",
        {
          objectId: resolved.objectId,
          functionDeclaration: `function() {
            if (!this || this.nodeType !== 1) return;
            const tag = (this.tagName || "").toUpperCase();
            if (tag === "INPUT" || tag === "TEXTAREA") {
              if (typeof this.select === "function") {
                try { this.select(); } catch {}
              }
            } else if (this.isContentEditable) {
              const doc = this.ownerDocument || document;
              const range = doc.createRange();
              range.selectNodeContents(this);
              const sel = doc.getSelection();
              if (sel) {
                sel.removeAllRanges();
                sel.addRange(range);
              }
            }
          }`,
        },
        resolved.sessionId,
      );

      if (text.length > 0) {
        await this.sendKeyOrInsert(resolved.sessionId, "Input.insertText", { text });
      } else {
        const del = BROWSER_KEYS["Delete"];
        await this.sendKeyOrInsert(resolved.sessionId, "Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Delete",
          code: del.code,
          windowsVirtualKeyCode: del.keyCode,
          nativeVirtualKeyCode: del.keyCode,
          modifiers: 0,
        });
        await this.sendKeyOrInsert(resolved.sessionId, "Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Delete",
          code: del.code,
          windowsVirtualKeyCode: del.keyCode,
          nativeVirtualKeyCode: del.keyCode,
          modifiers: 0,
        });
      }

      const afterView = this.requireCurrentView(viewProvider);
      return {
        view: afterView,
        focused: {
          ref: resolved.entry.ref,
          role: resolved.entry.role,
          name: resolved.entry.name,
          matched: true,
        },
      };
    });
  }

  async press(
    refSpace: BrowserRefSpace,
    target: BrowserRefTarget | null,
    key: string,
    viewProvider: ViewProvider,
    expect: BrowserExpect,
  ): Promise<BrowserResult> {
    const parsed = parsePressKey(key);
    await this.ensureAttached(expect.documentId);
    return this.withFocusEmulation(async () => {
      await this.recheckMainDocument(expect, viewProvider);
      let sessionId: string | undefined;
      let focused: BrowserHit | null = null;

      if (target) {
        const resolved = await this.resolveRefTarget(refSpace, target.ref, expect, viewProvider);
        await this.send("DOM.focus", { backendNodeId: resolved.entry.backendDOMNodeId }, resolved.sessionId);
        sessionId = resolved.sessionId;
        focused = {
          ref: resolved.entry.ref,
          role: resolved.entry.role,
          name: resolved.entry.name,
          matched: true,
        };
      } else {
        const active = await this.findActiveElementSessionAndInfo(refSpace);
        sessionId = active.sessionId;
        focused = active.focused;
      }

      await this.sendKeyOrInsert(sessionId, "Input.dispatchKeyEvent", parsed.down);
      await this.sendKeyOrInsert(sessionId, "Input.dispatchKeyEvent", parsed.up);

      const afterView = this.requireCurrentView(viewProvider);
      return { view: afterView, focused };
    });
  }

  async scroll(
    refSpace: BrowserRefSpace,
    target: BrowserRefTarget | BrowserPointTarget | null,
    mode: "by" | "into_view",
    delta: Point | null,
    viewProvider: ViewProvider,
    expect: BrowserExpect,
  ): Promise<BrowserResult> {
    await this.ensureAttached(expect.documentId);
    return this.withFocusEmulation(async () => {
      await this.recheckMainDocument(expect, viewProvider);
      const view = this.requireCurrentView(viewProvider);
      const zoom = this.contents.getZoomFactor() || 1;

      if (mode === "into_view") {
        if (!target || !("ref" in target)) {
          throw new BrowserActionError("invalid_arguments", "scroll into_view requires a ref target");
        }
        const resolved = await this.resolveRefTarget(refSpace, target.ref, expect, viewProvider);
        await this.scrollTargetIntoView(resolved.frame, resolved.objectId, "nearest");
        const liveScroll = await this.readMainScrollOffset();
        if (liveScroll) viewProvider.updateScrollOffset?.(liveScroll);
        const afterView = this.requireCurrentView(viewProvider);
        return {
          view: liveScroll ? { ...afterView, viewport: { ...afterView.viewport, scrollOffset: liveScroll } } : afterView,
        };
      }

      if (!delta || !Number.isFinite(delta.x) || !Number.isFinite(delta.y)) {
        throw new BrowserActionError("invalid_arguments", "scroll by requires a finite delta");
      }

      let cssPoint: Point;
      let input: { sessionId?: string; point: Point } | undefined;
      if (target && "ref" in target) {
        const resolved = await this.resolveRefTarget(refSpace, target.ref, expect, viewProvider);
        cssPoint = await this.getElementTopCssCenter(
          resolved.entry,
          resolved.frame,
          resolved.objectId,
          view.viewport,
          zoom,
          viewProvider,
        );
        input = await this.inputTargetFor(resolved.frame, cssPoint);
      } else if (target && "point" in target) {
        if (!isPointInViewport(target.point, view.viewport)) {
          throw new BrowserActionError("outside_viewport", "Scroll coordinate target lies outside the pane viewport", {
            point: target.point,
            view,
          });
        }
        cssPoint = viewportPointToCssPoint(target.point, zoom);
      } else {
        // No target scrolls the page itself, whatever scroller lies under the viewport centre.
        const cssDelta = viewportPointToCssPoint(delta, zoom);
        await this.send(
          "Runtime.evaluate",
          {
            expression: `window.scrollBy({ left: ${cssDelta.x}, top: ${cssDelta.y}, behavior: "instant" })`,
          },
          undefined,
        );
        const pageScroll = await this.readMainScrollOffset();
        if (pageScroll) viewProvider.updateScrollOffset?.(pageScroll);
        const pageView = this.requireCurrentView(viewProvider);
        return {
          view: pageScroll ? { ...pageView, viewport: { ...pageView.viewport, scrollOffset: pageScroll } } : pageView,
          dispatched: { delta },
        };
      }

      const cssDelta = viewportPointToCssPoint(delta, zoom);
      const at = input?.point ?? cssPoint;
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: at.x,
        y: at.y,
        deltaX: cssDelta.x,
        deltaY: cssDelta.y,
      }, input?.sessionId);

      const liveScroll = await this.readMainScrollOffset();
      if (liveScroll) viewProvider.updateScrollOffset?.(liveScroll);
      const afterView = this.requireCurrentView(viewProvider);
      return {
        view: liveScroll ? { ...afterView, viewport: { ...afterView.viewport, scrollOffset: liveScroll } } : afterView,
        dispatched: {
          point: { x: cssPoint.x * zoom, y: cssPoint.y * zoom },
          delta,
        },
      };
    });
  }

  async select(
    refSpace: BrowserRefSpace,
    target: BrowserRefTarget,
    values: string[],
    viewProvider: ViewProvider,
    expect: BrowserExpect,
  ): Promise<BrowserResult> {
    await this.ensureAttached(expect.documentId);
    return this.withFocusEmulation(async () => {
      await this.recheckMainDocument(expect, viewProvider);
      const resolved = await this.resolveRefTarget(refSpace, target.ref, expect, viewProvider);
      const res = (await this.send(
        "Runtime.callFunctionOn",
        {
          objectId: resolved.objectId,
          arguments: [{ value: values }],
          functionDeclaration: `function(requested) {
            if (!this || this.nodeType !== 1 || (this.tagName || "").toUpperCase() !== "SELECT") {
              return { ok: false, error: "not_select" };
            }
            const opts = Array.from(this.options || []);
            const matched = [];
            const missing = [];
            for (const req of requested) {
              let found = opts.find((o) => o.value === req);
              if (!found) {
                found = opts.find((o) => (o.label || (o.textContent || "").trim()) === req);
              }
              if (!found) {
                missing.push(req);
              } else {
                matched.push(found);
              }
            }
            if (missing.length > 0) {
              return { ok: false, error: "option_not_found", missing };
            }
            const selectedSet = new Set(this.multiple ? matched : matched.slice(-1));
            for (const opt of opts) {
              opt.selected = selectedSet.has(opt);
            }
            const EventCtor = (this.ownerDocument && this.ownerDocument.defaultView && this.ownerDocument.defaultView.Event) || Event;
            this.dispatchEvent(new EventCtor("input", { bubbles: true }));
            this.dispatchEvent(new EventCtor("change", { bubbles: true }));
            return {
              ok: true,
              selected: Array.from(this.selectedOptions || opts.filter((o) => o.selected)).map((o) => o.value),
            };
          }`,
          returnByValue: true,
        },
        resolved.sessionId,
      )) as {
        result?: {
          value?: { ok: true; selected: string[] } | { ok: false; error: "not_select" | "option_not_found"; missing?: string[] };
        };
      };

      const outcome = res.result?.value;
      if (!outcome || !outcome.ok) {
        if (outcome?.error === "option_not_found") {
          throw new BrowserActionError("option_not_found", "Requested option was not found", {
            ref: target.ref,
            missing: outcome.missing ?? [],
          });
        }
        throw new BrowserActionError("not_select", "The target element is not a <select>", {
          ref: target.ref,
        });
      }

      const afterView = this.requireCurrentView(viewProvider);
      return { view: afterView, selected: outcome.selected };
    });
  }

  async back(viewProvider: ViewProvider, expect: BrowserExpect): Promise<BrowserResult> {
    await this.ensureAttached(expect.documentId);
    await this.recheckMainDocument(expect, viewProvider);
    if (!this.contents.navigationHistory.canGoBack()) {
      throw new BrowserActionError("no_page_history", "No previous page in session history", {
        view: this.requireCurrentView(viewProvider),
      });
    }
    this.contents.navigationHistory.goBack();
    return { view: this.requireCurrentView(viewProvider) };
  }

  async forward(viewProvider: ViewProvider, expect: BrowserExpect): Promise<BrowserResult> {
    await this.ensureAttached(expect.documentId);
    await this.recheckMainDocument(expect, viewProvider);
    if (!this.contents.navigationHistory.canGoForward()) {
      throw new BrowserActionError("no_page_history", "No forward page in session history", {
        view: this.requireCurrentView(viewProvider),
      });
    }
    this.contents.navigationHistory.goForward();
    return { view: this.requireCurrentView(viewProvider) };
  }

  async reload(viewProvider: ViewProvider, expect: BrowserExpect): Promise<BrowserResult> {
    await this.ensureAttached(expect.documentId);
    await this.recheckMainDocument(expect, viewProvider);
    this.contents.reload();
    return { view: this.requireCurrentView(viewProvider) };
  }
}

export type BrowserPaneRuntime = {
  queue: PerPaneBrowserQueue;
  adapter?: PaneCdpAdapter;
  webContents?: WebContents;
};
