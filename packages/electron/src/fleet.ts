import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { Bonjour, type Service } from "bonjour-service";
import WebSocket, { type RawData } from "ws";
import {
  changeInventory, forgetClaims, forgetReleasedOwnership, inventory, localWindowRefs, recordPublication,
  rememberFleetAssignments, rememberFleetRefs, replaceRetiredRefs, reserveRefs, restoreFleetRefs,
  type PresentingSession, type Store, type Target, type WindowName,
} from "./model.js";
import { Transfers } from "./transfers.js";
import type { Build as ClientBuild, Capabilities, Cursor } from "@surf-ace/protocol/outbound";
import { bindFirstFleet, reconcileAssignments, reconcileReleases } from "./annotations/outbox.js";
import { AnnotationRecordRejected, type AnnotationSession, type PendingAnnotation } from "./annotations/delivery.js";

import type { NotesSession } from "./notes/delivery.js";
import type { LocalNote } from "./notes/outbox.js";
import { canonicalJson, legacyNoteId } from "@surf-ace/protocol/outbound";
import type { NotesGot, NotesReceipt, NotesRevision, NotesListed } from "@surf-ace/protocol/outbound";

type Envelope = { v: 1; type: string; id: string };
type Reply = Envelope & {
  fleetId: string;
  sessionId: string;
  installationId: string;
  highestRef?: string;
  revision: number;
  windows: WindowName[];
  released?: { ref: string }[];
  code?: string;
  message?: string;
  cursor?: Cursor;
  sourceId?: string;
  noteId?: string;
  revisionId?: string;
};

function annotationAssignments(fleetId: string, windows: WindowName[]) {
  return windows.map((window) => ({
    fleetId, windowRef: window.ref, windowAssignment: { id: window.windowId, generation: window.windowGeneration },
    panes: window.panes.map((pane) => ({
      ref: pane.ref, assignment: { id: pane.paneId, generation: pane.paneGeneration },
    })),
  }));
}

class FleetReplyError extends Error {
  constructor(readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export type Command = Envelope & {
  type: "invoke" | "status";
  target: Target;
  controllerId: string;
  requestId: string;
  action: string;
  args: Record<string, unknown>;
};
export type MediaLane = Pick<Transfers, "accept" | "offer">;

// The service pings every open socket every 30 s, so a live connection receives
// bytes at least that often. A network that drops packets closes nothing; only
// this silence reveals it. Allow two missed pings and half an interval of delay.
const silenceCheck = 5_000;
const silentChecksWhenOpen = 75_000 / silenceCheck;
// Nothing answers a lost connection attempt, and TCP repeats its first packet
// ever less often, so start a new attempt after the packets sent at 0, 1, 3 and 7 s.
const silentChecksWhenConnecting = 10_000 / silenceCheck;

class Connection {
  readonly socket: WebSocket;
  readonly transfers: Transfers;
  readonly lifetime = new AbortController();
  private outgoing = Promise.resolve();
  private pending = new Map<string, { type: string; resolve: (message: Reply) => void; reject: (error: Error) => void }>();
  published = 0;
  blockedRevision?: number;
  publishing = false;
  binding?: PresentingSession;
  joined = false;
  annotationsStarted = false;
  notesSupported = false;

  constructor(url: string, staging: string, onCommand: (message: Command, media: MediaLane) => Promise<object>) {
    this.socket = new WebSocket(url, { maxPayload: 0, perMessageDeflate: false });
    this.transfers = new Transfers(staging, (data) => this.send(data));
    this.socket.on("message", (packet, binary) => this.receive(packet, binary, onCommand));
    this.watchSilence();
    this.socket.on("close", () => {
      this.lifetime.abort();
      this.transfers.close();
      for (const exchange of this.pending.values()) exchange.reject(new Error("Fleet disconnected"));
      this.pending.clear();
    });
  }

  // Counting checks instead of elapsed time keeps a healthy connection after the
  // computer slept or the main thread was busy: either delay counts as one check,
  // and bytes that arrived meanwhile are read before the next. Counting bytes
  // keeps a slow transfer whose current message is still incomplete.
  private watchSilence() {
    let stream: Socket | undefined;
    let seen = 0;
    let silent = 0;
    this.socket.once("upgrade", ({ socket }) => {
      stream = socket;
      silent = 0;
    });
    const check = setInterval(() => {
      const received = stream?.bytesRead ?? 0;
      silent = received === seen ? silent + 1 : 0;
      seen = received;
      if (silent < (stream ? silentChecksWhenOpen : silentChecksWhenConnecting)) return;
      console.error(stream ? "Fleet connection: nothing received for 75 seconds" : "Fleet connection: no answer for 10 seconds");
      this.socket.terminate();
    }, silenceCheck);
    this.socket.once("close", () => clearInterval(check));
  }

  private receive(packet: RawData, binary: boolean, onCommand: (message: Command, media: MediaLane) => Promise<object>) {
    const data = Buffer.isBuffer(packet) ? packet : packet instanceof ArrayBuffer ? Buffer.from(packet) : Buffer.concat(packet);
    if (binary) {
      this.transfers.part(data);
      return;
    }
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      this.socket.close(1002, "Invalid wire message");
      return;
    }
    if (message?.v !== 1) return;
    if (message.type === "transfer.ready" || message.type === "transfer.complete" || message.type === "transfer.abort") {
      this.transfers.control(message);
      return;
    }
    const exchange = this.pending.get(message.id);
    if (exchange) {
      if (message.type === "assign") this.trace("received", message);
      this.pending.delete(message.id);
      if (message.type !== "error") exchange.resolve(message as Reply);
      else if (exchange.type === "annotation.append" &&
        (message.code === "annotation_context_image_invalid" || message.code === "annotation_record_too_large")) {
        exchange.reject(new AnnotationRecordRejected(message.code));
      } else exchange.reject(new FleetReplyError(message.code, message.message ?? message.code ?? "Fleet request failed", message.details));
    } else if (message.type === "invoke" || message.type === "status") {
      void onCommand(message, this.transfers).then(
        (result) => this.send({ v: 1, type: "result", id: message.id, ...result }),
        (error: unknown) => this.send({
          v: 1, type: "result", id: message.id, controllerId: message.controllerId,
          requestId: message.requestId, state: "failed", code: "command_failed", message: String(error),
        }),
      ).catch(() => this.socket.terminate());
    }
  }

  private trace(direction: "sent" | "received", message: Envelope) {
    console.error(JSON.stringify({ type: "wireTrace", direction, ...this.binding, message }));
  }

  send(message: object | Buffer) {
    const binary = Buffer.isBuffer(message);
    const bytes = binary ? message : JSON.stringify(message);
    const result = this.outgoing.then(() => new Promise<void>((resolve, reject) => {
      this.socket.send(bytes, { binary }, (error) => error ? reject(error) : resolve());
      if ("type" in message && message.type === "announce" && this.socket.readyState === WebSocket.OPEN) {
        this.trace("sent", message as Envelope);
      }
    }));
    this.outgoing = result.catch(() => {});
    return result;
  }

  ask(type: string, fields: object) {
    const id = randomUUID();
    return new Promise<Reply>((resolve, reject) => {
      this.pending.set(id, { type, resolve, reject });
      void this.send({ v: 1, type, id, ...fields }).catch((error) => {
        this.pending.delete(id);
        reject(error);
      });
    });
  }
}

const noActions: Capabilities = { actions: [], contentKinds: [], annotations: [], binaryParts: true };
type FleetMove = { url: string; fleetId: string };
type FleetHooks = {
  present: () => Promise<void>;
  status: (status: string) => void;
  command: (command: Command, media: MediaLane) => Promise<object>;
  annotations: (session?: AnnotationSession) => void;
  notes: (session?: NotesSession) => void;
  notesChanged: () => void;
  notesSaved: () => void;
  trustBadges: (presenting?: NonNullable<Connection["binding"]>) => void;
  onAssignment: () => void;
};

export class Fleet {
  private connection?: Connection;
  private bonjour?: Bonjour;
  private discovered = new Map<string, { url: string; fleetId?: string }[]>();
  private tried = new Set<string>();
  private retry?: NodeJS.Timeout;
  private failures = 0;
  private stopped = false;
  private mismatch = false;

  constructor(
    private store: Store,
    private hint: string | undefined,
    private build: ClientBuild,
    private capabilities: Capabilities,
    private hooks: FleetHooks,
    private move?: FleetMove,
  ) {}

  start() {
    this.connect();
  }

  private browse() {
    if (this.bonjour) return;
    this.bonjour = new Bonjour({}, (error: Error) => console.error("Fleet discovery:", error.message));
    const browser = this.bonjour.find({ type: "surf-ace-fleet" });
    browser.on("up", (service: Service) => {
      const host = service.host.replace(/\.$/, "");
      const addresses = (service.addresses ?? []).map((address) =>
        address.includes(":") ? `[${address}]` : address);
      const scheme = service.txt?.scheme === "wss" ? "wss" : "ws";
      const path = service.txt?.path || "/ws";
      this.discovered.set(service.fqdn, [...addresses, host].map((address) => ({
        url: `${scheme}://${address}:${service.port}${path}`, fleetId: service.txt?.fleetId,
      })));
      if (!this.connection && !this.retry) this.connect();
    });
    browser.on("down", (service: Service) => this.discovered.delete(service.fqdn));
  }

  private stopBrowsing() {
    this.bonjour?.destroy();
    this.bonjour = undefined;
    this.discovered.clear();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.stopBrowsing();
    this.connection?.socket.terminate();
  }

  resume() {
    if (this.stopped || this.connection) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.tried.clear();
    this.connect();
  }

  private connect() {
    if (this.stopped || this.connection) return;
    const { binding, selectedFleet } = this.store.state;
    const fleet = selectedFleet ?? binding?.fleetId;
    const discovered = [...this.discovered.values()].flat();
    const known = discovered.filter(({ fleetId }) => fleetId && fleetId === fleet);
    const candidates = this.move ? [this.move.url] :
      [this.hint, binding?.url ?? this.store.state.selectedUrl, ...known.map(({ url }) => url), ...discovered.map(({ url }) => url)];
    const urls = candidates.map((candidate) => {
      if (!candidate) return undefined;
      try {
        const normalized = new URL(candidate);
        if (normalized.protocol === "ws:" || normalized.protocol === "wss:") return normalized.href;
      } catch {
        console.error("Invalid runtime service URL");
      }
    });
    const url = urls.find((candidate): candidate is string => !!candidate && !this.tried.has(candidate));
    if (!url) {
      if (!this.move) this.browse();
      if (!candidates.some(Boolean)) {
        this.hooks.status("Looking for fleet");
        return;
      }
      this.tried.clear();
      this.schedule();
      return;
    }

    this.tried.add(url);
    // A service can advertise many addresses that this computer cannot reach.
    // Return to the hint and the last successful location after each of them.
    const saved = urls.slice(0, 2);
    if (!saved.includes(url)) for (const location of saved) if (location) this.tried.delete(location);
    this.hooks.status("Connecting to fleet");
    this.dial(url, Boolean(fleet || this.move));
  }

  private dial(url: string, probeFleet: boolean) {
    let connection: Connection;
    try {
      connection = new Connection(url, join(this.store.path, "transfers"), this.hooks.command);
    } catch (error) {
      console.error(String(error));
      this.schedule();
      return;
    }
    this.connection = connection;
    connection.socket.on("error", (error) => console.error("Fleet connection:", error.message));
    let expectedFleet = false;
    connection.socket.once("close", () => {
      if (this.connection !== connection) return;
      this.connection = undefined;
      if (connection.joined) { this.hooks.annotations(); this.hooks.notes(); }
      if (this.stopped) return;
      if (expectedFleet) this.dial(url, false);
      else this.schedule();
    });
    connection.socket.once("open", () => {
      const enter = async () => {
        if (!probeFleet) {
          await this.join(connection, url);
          return;
        }
        const welcome = await connection.ask("hello", {
          role: "agent", controllerId: randomUUID(), fleetId: null, build: this.build, capabilities: noActions,
        });
        const selectedFleet = this.move?.fleetId ?? this.store.state.selectedFleet ?? this.store.state.binding?.fleetId;
        expectedFleet = welcome.type === "welcome" && welcome.fleetId === selectedFleet;
        if (expectedFleet && this.move) await this.prepareMove(welcome.fleetId, url);
        if (!expectedFleet) {
          this.mismatch = true;
          console.error("Fleet candidate does not match the selected fleet");
        }
        connection.socket.terminate();
      };
      void enter().catch((error) => {
        expectedFleet = false;
        if (connection.socket.readyState === WebSocket.OPEN) console.error("Fleet join:", String(error));
        connection.socket.terminate();
      });
    });
  }

  private schedule() {
    if (this.stopped) return;
    this.hooks.status(this.mismatch ?
      "Fleet mismatch · local controls available" : "Fleet disconnected · local controls available");
    const backoff = Math.min(30_000, 250 * 2 ** this.failures++);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.connect();
    }, Math.random() * backoff);
  }

  private async prepareMove(fleetId: string, url: string) {
    await this.store.order(async () => {
      const current = this.store.state;
      if (current.binding?.fleetId === fleetId || current.selectedFleet === fleetId) return;
      const state = structuredClone(current);
      if (state.binding) {
        rememberFleetRefs(state, state.binding.fleetId);
        state.parkedFleets[state.binding.fleetId] = {
          binding: state.binding, names: state.names, releases: state.releases,
        };
      }
      restoreFleetRefs(state, fleetId);
      state.binding = undefined;
      state.selectedFleet = fleetId;
      state.selectedUrl = url;
      state.releases = [];
      state.names = [];
      state.confirmed = 0;
      changeInventory(state);
      await this.store.save(state);
      this.hooks.trustBadges();
    });
    await this.hooks.present();
  }

  private async join(connection: Connection, url: string) {
    const current = this.store.state;
    const wantedFleet = this.move?.fleetId ?? current.selectedFleet ?? current.binding?.fleetId;
    const parked = wantedFleet ? current.parkedFleets[wantedFleet] : undefined;
    const prior = current.binding ?? parked?.binding;
    const welcome = await connection.ask("hello", {
      role: "display", installationId: prior?.installationId ?? null, fleetId: prior?.fleetId ?? null,
      build: this.build, capabilities: this.capabilities,
    });
    if (welcome.type !== "welcome") throw new Error("Expected fleet welcome");
    if (wantedFleet && wantedFleet !== welcome.fleetId) throw new Error("Fleet changed after discovery");
    if (prior && prior.installationId !== welcome.installationId) throw new Error("Fleet returned a different installation ID");
    connection.notesSupported = (welcome as unknown as { capabilities?: Capabilities }).capabilities?.notes?.includes("store-v1") ?? false;
    connection.binding = { fleetId: welcome.fleetId, installationId: welcome.installationId, sessionId: welcome.sessionId };
    await this.store.order(async () => {
      if (this.connection !== connection || connection.socket.readyState !== WebSocket.OPEN) return;
      const state = structuredClone(this.store.state);
      let changed = !state.binding || state.binding.url !== url;
      if (welcome.highestRef && reserveRefs(state, welcome.highestRef)) {
        this.hooks.trustBadges();
        changed = true;
      }
      const returning = state.parkedFleets[welcome.fleetId];
      if (returning && !state.binding) {
        const releases = new Map(state.releases.map((release) => [release.ref, release]));
        for (const release of returning.releases) releases.set(release.ref, release);
        state.releases = [...releases.values()];
        state.names = returning.names;
        delete state.parkedFleets[welcome.fleetId];
      }
      if (changed) {
        state.binding = { fleetId: welcome.fleetId, installationId: welcome.installationId, url };
        state.selectedFleet = welcome.fleetId;
        state.selectedUrl = url;
        bindFirstFleet(state.annotations, welcome.fleetId);
        await this.store.save(state);
      }
    });
    if (this.connection !== connection || connection.socket.readyState !== WebSocket.OPEN) return;
    await this.hooks.present();
    this.move = undefined;
    connection.joined = true;
    this.stopBrowsing();
    this.failures = 0;
    this.mismatch = false;
    this.tried.clear();
    this.hooks.status("Joined fleet");
    this.changed();
  }

  changed() {
    const connection = this.connection;
    const { revision } = this.store.state;
    if (!connection?.joined || connection.publishing || connection.published === revision || connection.blockedRevision === revision) return;
    connection.publishing = true;
    void this.publish(connection).catch((error) => {
      if (connection.socket.readyState === WebSocket.OPEN) console.error("Fleet inventory:", String(error));
      connection.socket.terminate();
    }).finally(() => {
      connection.publishing = false;
      if (connection.socket.readyState === WebSocket.OPEN && this.connection === connection) this.changed();
    });
  }

  private async publish(connection: Connection) {
    const { revision } = this.store.state;
    await this.hooks.present();
    if (!this.isCurrent(connection, revision)) return;
    const snapshot = await this.store.order(async () => {
      if (!this.isCurrent(connection, revision)) return;
      const state = this.store.state;
      if (state.announce) return state.announce;
      const announce = inventory(state);
      await this.store.save(recordPublication(state, announce));
      return announce;
    });
    if (!snapshot || !this.isCurrent(connection, revision)) return;
    let assignment;
    try {
      assignment = await connection.ask("announce", snapshot);
    } catch (error) {
      if (!(error instanceof FleetReplyError) || !await this.recoverInventory(connection, revision, error)) throw error;
      return;
    }
    if (assignment.type !== "assign" || assignment.revision !== revision) throw new Error("Unexpected fleet assignment");
    await this.store.order(async () => {
      if (!this.isCurrent(connection, revision)) return;
      const current = this.store.state;
      const state = structuredClone(current);
      const fleetId = state.binding!.fleetId;
      rememberFleetAssignments(state, fleetId, assignment.windows);
      reconcileAssignments(state.annotations, annotationAssignments(fleetId, assignment.windows));
      state.names = assignment.windows;
      state.presentingSession = connection.binding;
      if (current.presentingSession?.sessionId !== state.presentingSession?.sessionId ||
          JSON.stringify(current.names) !== JSON.stringify(state.names) ||
          JSON.stringify(current.annotations) !== JSON.stringify(state.annotations) ||
          JSON.stringify(current.fleetOwnership?.[fleetId]) !== JSON.stringify(state.fleetOwnership?.[fleetId])) {
        await this.store.save(state);
      }
    });
    if (!this.isCurrent(connection, revision)) return;
    this.hooks.trustBadges(connection.binding);
    await this.hooks.present();
    if (!this.isCurrent(connection, revision)) return;
    const response = await connection.ask("confirm", { revision });
    if (response.type !== "confirmed" || response.revision !== revision) throw new Error("Unexpected fleet confirmation");
    await this.store.order(async () => {
      if (!this.isCurrent(connection, revision)) return;
      const current = this.store.state;
      const state = structuredClone(current);
      const released = new Set(assignment.released?.map(({ ref }) => ref));
      state.releases = state.releases.filter(({ ref }) => !released.has(ref));
      const historicalRefs = new Set(state.windows.flatMap((window) => [...localWindowRefs(window)]));
      reconcileReleases(state.annotations, connection.binding!.fleetId, [...released], historicalRefs);
      forgetReleasedOwnership(state, connection.binding!.fleetId, released);
      state.confirmed = revision;
      if (state.confirmed !== current.confirmed || released.size ||
          JSON.stringify(state.annotations) !== JSON.stringify(current.annotations)) {
        await this.store.save(state);
      }
    });
    connection.published = revision;
    if (!connection.annotationsStarted && this.isCurrent(connection, revision)) {
      connection.annotationsStarted = true;
      this.hooks.annotations({
        fleetId: connection.binding!.fleetId,
        appendAnnotation: (pending) => this.appendAnnotation(connection, pending),
      });
      if (connection.notesSupported) {
        this.hooks.notes({ fleetId: connection.binding!.fleetId,
          save: note => this.saveNote(connection, note),
          recover: note => this.recoverLegacyNote(connection, note),
          link: note => this.linkJournalCapture(connection, note),
          send: note => this.notesWrite(connection, "notes.send", {
            requestId: note.requestId, noteId: note.revision.noteId, revisionId: note.revision.revisionId,
            viewId: note.requestViewId !== undefined ? note.requestViewId : note.revision.views[0]?.viewId ?? null }),
          get: async note => {
            const reply = await connection.ask("notes.get", { noteId: note.revision.noteId });
            if (reply.type !== "notes.got") throw new Error("Expected Notes history");
            return reply as unknown as NotesGot;
          },
        });
        void this.watchNotes(connection);
      } else { this.hooks.notes(); }
    }
    this.hooks.onAssignment();
  }

  private async recoverInventory(connection: Connection, revision: number, error: FleetReplyError) {
    if (!["stale_inventory", "invalid_inventory", "stale_assignment", "retired_ref"].includes(error.code)) return false;
    this.hooks.trustBadges();
    await this.hooks.present();
    return this.store.order(async () => {
      if (!this.isCurrent(connection, revision)) return true;
      const state = structuredClone(this.store.state);
      const accepted = error.details?.acceptedRevision;
      if ((error.code === "stale_inventory" || error.code === "invalid_inventory") &&
          (typeof accepted !== "number" || !Number.isSafeInteger(accepted) || accepted < revision)) {
        connection.blockedRevision = revision;
        console.error(JSON.stringify({ type: "inventoryReconciliation", code: error.code, revision, ...connection.binding }));
        this.hooks.status("Fleet inventory requires reconciliation · local controls available");
        return true;
      }
      if (typeof accepted === "number") state.revision = Math.max(state.revision, accepted);
      const highest = typeof error.details?.highestRef === "string" ? error.details.highestRef : undefined;
      if (highest) reserveRefs(state, highest);
      const ref = error.details?.ref;
      const retired = error.details?.retiredRefs;
      if (Array.isArray(retired)) replaceRetiredRefs(state, retired.filter((value): value is string => typeof value === "string"), highest);
      else if (error.code === "retired_ref" && typeof ref === "string") replaceRetiredRefs(state, [ref], highest);
      if (error.code === "stale_assignment" && typeof ref === "string") forgetClaims(state, new Set([ref]));
      changeInventory(state);
      await this.store.save(state);
      return true;
    });
  }

  private async notesWrite(connection: Connection, type: string, fields: object): Promise<NotesReceipt> {
    const reply = await connection.ask(type, fields);
    const receipt = (reply as unknown as { receipt?: NotesReceipt }).receipt;
    if (reply.type !== "notes.committed" || !receipt) throw new Error("Expected durable Notes receipt");
    return receipt;
  }

  private localNote(note: LocalNote) {
    return this.store.state.notes?.records.find(candidate => note.localId ? candidate.localId === note.localId :
      candidate.revision.revisionId === note.revision.revisionId) ?? note;
  }

  private async saveNote(connection: Connection, original: LocalNote) {
    await this.store.order(async () => {
      const state = structuredClone(this.store.state);
      const note = state.notes?.records.find(candidate => original.localId ? candidate.localId === original.localId :
        candidate.revision.revisionId === original.revision.revisionId);
      // Missing marker means an older queued save: its original payload must remain unchanged.
      if (note?.savePrepared === false) {
        const view = note.revision.views[0];
        const origin = view?.origin ?? note.migration?.origin ?? {};
        const event = origin.sourceEventId;
        const capture = typeof event === "string" ? state.journalCaptures?.[event] : undefined;
        const epoch = origin.sourceEpoch ?? capture?.record.sourceEpoch;
        if (typeof event === "string" && typeof epoch === "string") note.saveJournalSource = {
          installationId: capture?.installationId ?? (typeof origin.installationId === "string" ? origin.installationId : connection.binding!.installationId),
          sourceEpoch: epoch, sourceEventId: event, viewId: view?.viewId ?? null,
        };
        note.savePrepared = true;
        await this.store.save(state);
      }
    });
    const note = this.localNote(original);
    if (note.saveReceipt) return note.saveReceipt;
    const uploads = Object.entries(note.assets).map(([sha256, encoded]) => {
      const bytes = Buffer.from(encoded, "base64");
      return connection.transfers.offer(bytes, { sha256, byteLength: String(bytes.length), mediaType: "image/png" });
    });
    try {
      const receipt = await this.notesWrite(connection, "notes.save", { revision: note.revision, uploads,
        ...(note.saveJournalSource ? { journalSource: note.saveJournalSource } : {}) });
      await this.store.order(async () => {
        const state = structuredClone(this.store.state);
        const saved = state.notes?.records.find(candidate => note.localId ? candidate.localId === note.localId : candidate.revision.revisionId === note.revision.revisionId);
        if (saved) saved.saveReceipt = receipt;
        await this.store.save(state);
      });
      this.hooks.notesSaved();
      return receipt;
    } finally { for (const upload of uploads) connection.transfers.forgetOffer(upload.transferId); }
  }

  private async recoverLegacyNote(connection: Connection, note: LocalNote): Promise<{ revision: NotesRevision; history: NotesGot } | undefined> {
    const migration = note.migration!;
    const event = migration.origin.sourceEventId;
    const frame = migration.frame;
    const capture = typeof event === "string" ? this.store.state.journalCaptures?.[event] : undefined;
    const mapping = typeof event === "string" ? this.store.state.noteMigrationReceipts?.[event] : undefined;
    const pending = typeof event === "string" && this.store.state.annotations.windows.some(window =>
      window.pending.some(item => item.sourceEventId === event));
    if (pending && !mapping && !capture?.receipt) throw new Error("Original drawing delivery pending · Original event retained for retry");
    const epoch = migration.origin.sourceEpoch ?? capture?.record.sourceEpoch;
    const installation = migration.origin.installationId ?? capture?.installationId;
    const ids = new Set<string>();
    if (mapping?.fleetId === connection.binding!.fleetId) ids.add(mapping.noteId);
    if (typeof event === "string" && typeof epoch === "string" && typeof installation === "string") ids.add(legacyNoteId(installation, epoch, event));
    const listed = await connection.ask("notes.list", { filter: { legacyFrameId: frame.frameId } }) as unknown as NotesListed;
    if (listed.type !== "notes.listed") throw new Error("Expected saved drawing candidates");
    for (const summary of listed.notes) ids.add(summary.noteId);
    const matches: { revision: NotesRevision; history: NotesGot }[] = [];
    let candidates = 0;
    for (const id of ids) {
      let history: NotesGot;
      try {
        history = await connection.ask("notes.get", { noteId: id }) as unknown as NotesGot;
        if (history.type !== "notes.got") throw new Error("Expected original drawing revision");
      } catch (error) { if (error instanceof FleetReplyError && error.code === "notes_not_found") continue; throw error; }
      candidates++;
      for (const revision of history.revisions) {
        const material = history.journalRecords?.find(material => material.revisionId === revision.revisionId &&
          (typeof event !== "string" || material.record.sourceEventId === event));
        const original = (material?.record ?? revision.legacy?.record) as { entryId?: string; frame?: Record<string, unknown> } | undefined;
        const view = revision.views.find(view => view.origin.frameId === frame.frameId || view.viewId === frame.frameId);
        const clean = material?.cleanImage ?? revision.legacy?.cleanImage ?? view?.cleanImage;
        const localAsset = Object.values(note.assets).find(bytes => bytes === frame.image);
        const localHash = note.revision.legacy?.cleanImage.sha256 ?? note.revision.views[0]?.cleanImage.sha256;
        if (!localAsset || !clean || clean.sha256 !== localHash) continue;
        const geometry = original?.frame?.viewport ?? view?.viewport;
        const strokes = original?.frame?.strokes ?? view?.strokes;
        const contextKey = original?.frame?.contextKey ?? view?.context.contextKey;
        const entryId = original?.entryId ?? view?.origin.entryId;
        if (!geometry || !strokes || entryId !== frame.entryId || contextKey !== frame.contextKey ||
          canonicalJson(geometry as never) !== canonicalJson(frame.viewport as never) ||
          canonicalJson(strokes as never) !== canonicalJson(frame.strokes as never)) continue;
        matches.push({ revision, history });
      }
    }
    const unique = new Map(matches.map(match => [match.history.note.canonicalNoteId ?? match.history.note.noteId, match]));
    if (unique.size > 1) throw new Error("Several historical drawings match · Original retained for reconciliation");
    if (unique.size === 1) return [...unique.values()][0];
    if (candidates) throw new Error("Historical drawing candidates differ from original bytes or context · Original retained");
    return undefined;
  }

  private async linkJournalCapture(connection: Connection, original: LocalNote) {
    const note = this.localNote(original);
    if (note.migration || note.journalLinked) return;
    const event = note.revision.views[0]?.origin.sourceEventId;
    if (typeof event !== "string") return;
    const capture = this.store.state.journalCaptures?.[event];
    // The active legacy driver owns source ordering until the original receipt.
    if (!capture?.receipt) return;
    const record = structuredClone(capture.record) as unknown as Extract<PendingAnnotation["record"], { kind: "frame_commit" }>;
    const encoded = note.assets[record.frame.image.sha256];
    if (!encoded) throw new Error("Original journal capture bytes unavailable · Link retry retained");
    const image = connection.transfers.offer(Buffer.from(encoded, "base64"), record.frame.image);
    try {
      const reply = await connection.ask("annotation.append", { record: { ...record, frame: { ...record.frame, image } },
        notesRevision: { noteId: note.revision.noteId, revisionId: note.revision.revisionId, viewId: note.revision.views[0]?.viewId ?? null } });
      if (reply.type !== "annotation.appended") throw new Error("Expected original journal link receipt");
      await this.store.order(async () => {
        const state = structuredClone(this.store.state);
        const saved = state.notes?.records.find(candidate => note.localId ? candidate.localId === note.localId : candidate.revision.revisionId === note.revision.revisionId);
        if (saved) saved.journalLinked = true;
        await this.store.save(state);
      });
    } finally { connection.transfers.forgetOffer(image.transferId); }
  }

  private async watchNotes(connection: Connection) {
    let after = "0";
    let failures = 0;
    while (this.connection === connection && !connection.lifetime.signal.aborted) {
      try {
        const reply = await connection.ask("notes.changes", { after, wait: true });
        if (reply.type !== "notes.changed") throw new Error("Expected Notes changes");
        after = (reply as unknown as { sequence: string }).sequence;
        this.hooks.notesChanged();
        failures = 0;
      } catch {
        if (connection.lifetime.signal.aborted) return;
        await pause(Math.random() * Math.min(30_000, 250 * 2 ** failures++), undefined,
          { signal: connection.lifetime.signal }).catch(() => {});
      }
    }
  }

  private async appendAnnotation(connection: Connection, pending: PendingAnnotation) {
    let attempt = 0;
    for (;;) {
      if (!connection.joined || this.connection !== connection || connection.lifetime.signal.aborted) throw new Error("Fleet disconnected");
      try {
        return await this.sendAnnotation(connection, pending);
      } catch (error) {
        if (!(error instanceof FleetReplyError) || !["service_unavailable", "notes_link_pending"].includes(error.code)) throw error;
        const backoff = Math.min(30_000, 250 * 2 ** attempt++);
        await pause(Math.random() * backoff, undefined, { signal: connection.lifetime.signal });
      }
    }
  }

  private async sendAnnotation(connection: Connection, pending: PendingAnnotation) {
    const { record, bytes } = pending;
    let sending = record;
    if (record.kind === "frame_commit") {
      // Preserve the exact source identity before any peer can receipt and drain the legacy queue.
      await this.store.order(async () => {
        const state = structuredClone(this.store.state);
        (state.journalCaptures ??= {})[record.sourceEventId] ??= {
          fleetId: connection.binding!.fleetId, installationId: connection.binding!.installationId,
          record: structuredClone(record),
        };
        await this.store.save(state);
      });
      if (!bytes) throw new Error("Saved annotation image is unavailable");
      const { transferId: _id, ...metadata } = record.frame.image;
      const image = connection.transfers.offer(bytes, metadata);
      sending = { ...record, frame: { ...record.frame, image } };
    }
    try {
      const note = record.kind === "frame_commit" ? this.store.state.notes?.records.find(candidate =>
        !candidate.migration && candidate.revision.views.some(view => view.origin.sourceEventId === record.sourceEventId)) : undefined;
      if (connection.notesSupported && note) await this.saveNote(connection, note);
      const reply = await connection.ask("annotation.append", { record: sending,
        ...(connection.notesSupported && note ? { notesRevision: { noteId: note.revision.noteId,
          revisionId: note.revision.revisionId, viewId: note.revision.views[0]?.viewId ?? null } } : {}) });
      if (reply.type !== "annotation.appended" || !reply.cursor || !reply.sourceId) throw new Error("Expected the durable annotation source and cursor");
      if (record.kind === "frame_commit") {
        await this.store.order(async () => {
          const state = structuredClone(this.store.state);
          const capture = state.journalCaptures?.[record.sourceEventId];
          if (capture) capture.receipt = { sourceId: reply.sourceId, cursor: reply.cursor };
          await this.store.save(state);
        });
      }
      if (record.kind === "frame_commit" && reply.noteId && reply.revisionId) {
        const mapping = { fleetId: connection.binding!.fleetId, noteId: reply.noteId, revisionId: reply.revisionId };
        await this.store.order(async () => {
          const state = structuredClone(this.store.state);
          (state.noteMigrationReceipts ??= {})[record.sourceEventId] = mapping;
          await this.store.save(state);
        });
        this.hooks.notesChanged();
      }
      return { cursor: reply.cursor, sourceId: reply.sourceId };
    } finally {
      if (sending.kind === "frame_commit") connection.transfers.forgetOffer(sending.frame.image.transferId);
    }
  }

  private isCurrent(connection: Connection, revision: number) {
    return this.connection === connection && connection.socket.readyState === WebSocket.OPEN &&
      this.store.state.revision === revision;
  }
}
