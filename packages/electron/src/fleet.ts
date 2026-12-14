import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Bonjour, type Service } from "bonjour-service";
import WebSocket, { type RawData } from "ws";
import { changeInventory, inventory, type Store, type Target, type WindowName } from "./model.js";
import { Transfers } from "./transfers.js";
import type { Build as ClientBuild, Capabilities, Cursor } from "@surf-ace/protocol/outbound";
import { bindFirstFleet, reconcileAssignments, reconcileReleases } from "./annotations/outbox.js";
import { AnnotationRecordRejected, type AnnotationSession, type PendingAnnotation } from "./annotations/delivery.js";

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
};

export type Command = Envelope & {
  type: "invoke" | "status";
  target: Target;
  controllerId: string;
  requestId: string;
  action: string;
  args: Record<string, unknown>;
};
export type MediaLane = Pick<Transfers, "accept" | "offer">;

class Connection {
  readonly socket: WebSocket;
  readonly transfers: Transfers;
  private outgoing = Promise.resolve();
  private pending = new Map<string, { resolve: (message: Reply) => void; reject: (error: Error) => void }>();
  published = 0;
  publishing = false;
  binding?: Pick<Reply, "fleetId" | "installationId" | "sessionId">;
  joined = false;

  constructor(url: string, staging: string, onCommand: (message: Command, media: MediaLane) => Promise<object>) {
    this.socket = new WebSocket(url, { maxPayload: 0, perMessageDeflate: false });
    this.transfers = new Transfers(staging, (data) => this.send(data));
    this.socket.on("message", (packet, binary) => this.receive(packet, binary, onCommand));
    this.socket.on("close", () => {
      this.transfers.close();
      for (const exchange of this.pending.values()) exchange.reject(new Error("Fleet disconnected"));
      this.pending.clear();
    });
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
      else if (message.code === "annotation_context_image_invalid" || message.code === "annotation_record_too_large") {
        exchange.reject(new AnnotationRecordRejected(message.code));
      } else exchange.reject(new Error(message.message ?? message.code ?? "Fleet request failed"));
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
      this.pending.set(id, { resolve, reject });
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
    const url = candidates.map((candidate) => {
      if (!candidate) return undefined;
      try {
        const normalized = new URL(candidate);
        if (normalized.protocol === "ws:" || normalized.protocol === "wss:") return normalized.href;
      } catch {
        console.error("Invalid runtime service URL");
      }
    }).find((candidate): candidate is string => !!candidate && !this.tried.has(candidate));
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
      if (connection.joined) this.hooks.annotations();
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
        state.parkedFleets[state.binding.fleetId] = {
          binding: state.binding, names: state.names, releases: state.releases,
        };
      }
      state.binding = undefined;
      state.selectedFleet = fleetId;
      state.selectedUrl = url;
      state.releases = [];
      state.names = [];
      state.confirmed = 0;
      changeInventory(state);
      await this.store.save(state);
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
    await this.store.order(async () => {
      if (this.connection !== connection || connection.socket.readyState !== WebSocket.OPEN) return;
      const state = structuredClone(this.store.state);
      let changed = !state.binding || state.binding.url !== url;
      if (welcome.highestRef && BigInt(welcome.highestRef) >= BigInt(state.nextRef)) {
        state.nextRef = String(BigInt(welcome.highestRef) + 1n);
        state.names = [];
        state.announce = undefined;
        changed = true;
      }
      if (parked && !state.binding) {
        state.releases = parked.releases;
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
    connection.binding = { fleetId: welcome.fleetId, installationId: welcome.installationId, sessionId: welcome.sessionId };
    this.move = undefined;
    connection.joined = true;
    this.stopBrowsing();
    this.failures = 0;
    this.mismatch = false;
    this.tried.clear();
    this.hooks.status("Joined fleet");
    this.changed();
    this.hooks.annotations({
      fleetId: welcome.fleetId,
      appendAnnotation: (pending) => this.appendAnnotation(connection, pending),
    });
  }

  changed() {
    const connection = this.connection;
    if (!connection?.joined || connection.publishing || connection.published === this.store.state.revision) return;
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
      await this.store.save({ ...state, announce });
      return announce;
    });
    if (!snapshot || !this.isCurrent(connection, revision)) return;
    const assignment = await connection.ask("announce", snapshot);
    if (assignment.type !== "assign" || assignment.revision !== revision) throw new Error("Unexpected fleet assignment");
    await this.store.order(async () => {
      if (!this.isCurrent(connection, revision)) return;
      const state = this.store.state;
      const released = new Set(assignment.released?.map(({ ref }) => ref));
      const releases = state.releases.filter(({ ref }) => !released.has(ref));
      const annotations = structuredClone(state.annotations);
      const fleetId = state.binding!.fleetId;
      reconcileAssignments(annotations, assignment.windows.map((window) => ({
        fleetId, windowRef: window.ref, windowAssignment: { id: window.windowId, generation: window.windowGeneration },
        panes: window.panes.map((pane) => ({
          ref: pane.ref, assignment: { id: pane.paneId, generation: pane.paneGeneration },
        })),
      })));
      reconcileReleases(annotations, fleetId, [...released]);
      if (JSON.stringify(state.names) !== JSON.stringify(assignment.windows) || releases.length !== state.releases.length ||
          JSON.stringify(state.annotations) !== JSON.stringify(annotations)) {
        await this.store.save({ ...state, names: assignment.windows, releases, annotations });
      }
    });
    if (!this.isCurrent(connection, revision)) return;
    await this.hooks.present();
    if (!this.isCurrent(connection, revision)) return;
    const response = await connection.ask("confirm", { revision });
    if (response.type !== "confirmed" || response.revision !== revision) throw new Error("Unexpected fleet confirmation");
    await this.store.order(async () => {
      if (this.isCurrent(connection, revision) && this.store.state.confirmed !== revision) {
        await this.store.save({ ...this.store.state, confirmed: revision });
      }
    });
    connection.published = revision;
    this.hooks.onAssignment();
  }

  private async appendAnnotation(connection: Connection, pending: PendingAnnotation) {
    if (!connection.joined || this.connection !== connection) throw new Error("Fleet disconnected");
    const { record, bytes } = pending;
    let sending = record;
    if (record.kind === "frame_commit") {
      if (!bytes) throw new Error("Saved annotation image is unavailable");
      const { transferId: _id, ...metadata } = record.frame.image;
      const image = connection.transfers.offer(bytes, metadata);
      sending = { ...record, frame: { ...record.frame, image } };
    }
    const reply = await connection.ask("annotation.append", { record: sending });
    if (reply.type !== "annotation.appended" || !reply.cursor) throw new Error("Expected the durable annotation cursor");
    return { cursor: reply.cursor };
  }

  private isCurrent(connection: Connection, revision: number) {
    return this.connection === connection && connection.socket.readyState === WebSocket.OPEN &&
      this.store.state.revision === revision;
  }
}
