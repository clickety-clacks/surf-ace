import { randomUUID } from "node:crypto";
import { Bonjour, type Service } from "bonjour-service";
import WebSocket from "ws";
import { type Store, type Target, type WindowName, panes } from "./model.js";

type Envelope = { v: 1; type: string; id: string };
type Reply = Envelope & {
  fleetId: string;
  installationId: string;
  revision: number;
  windows: WindowName[];
  code?: string;
  message?: string;
};
export type Command = Envelope & {
  type: "invoke" | "status";
  target: Target;
  controllerId: string;
  requestId: string;
  action: string;
  args: { kind?: string; url?: string; data?: string };
};

type Binding = Pick<Reply, "fleetId" | "installationId">;

class Connection {
  readonly socket: WebSocket;
  private outgoing = Promise.resolve();
  private pending = new Map<string, { resolve: (message: Reply) => void; reject: (error: Error) => void }>();
  published = 0;
  publishing = false;
  binding?: Binding;
  joined = false;

  constructor(url: string, onCommand: (message: Command) => Promise<object>) {
    this.socket = new WebSocket(url, { maxPayload: 0 });
    this.socket.on("message", (data) => {
      let message: Reply | Command;
      try {
        message = JSON.parse(data.toString());
      } catch {
        this.socket.close(1002, "Invalid wire message");
        return;
      }
      const exchange = this.pending.get(message.id);
      if (exchange) {
        if (message.type === "assign") this.trace("received", message);
        this.pending.delete(message.id);
        if (message.type === "error" && "message" in message) {
          exchange.reject(new Error(message.message ?? message.code ?? "Fleet request failed"));
        } else {
          exchange.resolve(message as Reply);
        }
      } else if ("target" in message && (message.type === "invoke" || message.type === "status")) {
        void onCommand(message).then(
          (result) => this.send({ v: 1, type: "result", id: message.id, ...result }),
          (error: unknown) => this.send({
            v: 1, type: "result", id: message.id, controllerId: message.controllerId,
            requestId: message.requestId, state: "failed", message: String(error),
          }),
        ).catch(() => this.socket.terminate());
      }
    });
    this.socket.on("close", () => {
      for (const exchange of this.pending.values()) exchange.reject(new Error("Fleet disconnected"));
      this.pending.clear();
    });
  }

  private trace(direction: "sent" | "received", message: Envelope) {
    console.error(JSON.stringify({
      type: "wireTrace", direction,
      fleetId: this.binding?.fleetId, installationId: this.binding?.installationId,
      message,
    }));
  }

  send(message: Envelope & Record<string, unknown>) {
    const bytes = Buffer.from(JSON.stringify(message));
    const result = this.outgoing.then(async () => {
      // Serial data messages, with protocol control frames able to interleave
      // while the receiver drains each fragment.
      const fragmentSize = 64 * 1024;
      for (let start = 0; start < bytes.length; start += fragmentSize) {
        const end = Math.min(start + fragmentSize, bytes.length);
        await new Promise<void>((resolve, reject) => {
          this.socket.send(bytes.subarray(start, end), { binary: false, fin: end === bytes.length },
            (error) => error ? reject(error) : resolve());
          if (end === bytes.length && message.type === "announce" && this.socket.readyState === WebSocket.OPEN) {
            this.trace("sent", message);
          }
        });
        if (end !== bytes.length) await new Promise<void>((resolve) => setImmediate(resolve));
      }
    });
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

export class Fleet {
  private connection?: Connection;
  private bonjour?: Bonjour;
  private discovered = new Map<string, { url: string; fleetId?: string }[]>();
  private tried = new Set<string>();
  private retry?: NodeJS.Timeout;
  private failures = 0;
  private stopped = false;

  constructor(
    private store: Store,
    private hint: string | undefined,
    private onCommand: (command: Command) => Promise<object>,
    private onStatus: (status: string) => void,
    private present: () => Promise<void>,
    private moveTo?: string,
  ) {}

  start() {
    this.connect();
  }

  private browse() {
    if (this.bonjour) return;
    this.bonjour = new Bonjour({}, (error: Error) => console.error("Fleet discovery:", error.message));
    const browser = this.bonjour.find({ type: "surf-ace-demo" });
    browser.on("up", (service: Service) => {
      const host = service.host.replace(/\.$/, "");
      const addresses = (service.addresses ?? []).map((address) =>
        address.includes(":") ? `[${address}]` : address);
      this.discovered.set(service.fqdn, [...addresses, host].map((address) => ({
        url: `ws://${address}:${service.port}/ws`, fleetId: service.txt?.fleetId,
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

  private connect() {
    if (this.stopped || this.connection) return;
    const binding = this.store.state.binding;
    const discovered = [...this.discovered.values()].flat();
    const known = discovered.filter(({ fleetId }) => fleetId && fleetId === binding?.fleetId);
    const candidates = this.moveTo ? [this.moveTo] :
      [this.hint, binding?.url, ...known.map(({ url }) => url), ...discovered.map(({ url }) => url)];
    const url = candidates.find((candidate): candidate is string => !!candidate && !this.tried.has(candidate));
    if (!url) {
      // Direct locations go first. The browser is needed only after those
      // candidates have failed, and is torn down after joining.
      if (!this.moveTo) this.browse();
      if (!candidates.some(Boolean)) {
        this.onStatus("Looking for fleet");
        return;
      }
      this.tried.clear();
      this.schedule();
      return;
    }

    this.tried.add(url);
    this.onStatus("Connecting to fleet");
    this.dial(url, Boolean(binding && !this.moveTo));
  }

  private dial(url: string, probeFleet: boolean) {
    let connection: Connection;
    try {
      connection = new Connection(url, this.onCommand);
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
        // Identify a candidate without enrolling a display. Only one socket
        // is open at a time, including the probe.
        const welcome = await connection.ask("hello", { role: "agent", controllerId: randomUUID() });
        expectedFleet = welcome.type === "welcome" && welcome.fleetId === this.store.state.binding?.fleetId;
        if (!expectedFleet) console.error("Fleet candidate does not match the saved fleet");
        connection.socket.terminate();
      };
      void enter().catch((error) => {
        if (connection.socket.readyState === WebSocket.OPEN) console.error("Fleet join:", String(error));
        connection.socket.terminate();
      });
    });
  }

  private schedule() {
    if (this.stopped) return;
    this.onStatus("Fleet disconnected · local controls available");
    const backoff = Math.min(30_000, 250 * 2 ** this.failures++);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.connect();
    }, Math.random() * backoff);
  }

  private async join(connection: Connection, url: string) {
    const prior = this.store.state.binding;
    const welcome = await connection.ask("hello", {
      role: "display", installationId: prior?.installationId ?? null, fleetId: prior?.fleetId ?? null,
    });
    if (welcome.type !== "welcome") throw new Error("Expected fleet welcome");
    if (prior && prior.fleetId !== welcome.fleetId && this.moveTo !== url) {
      throw new Error("Fleet changed after discovery. Local installation remains bound to its saved fleet");
    }
    if (prior && prior.fleetId === welcome.fleetId && prior.installationId !== welcome.installationId) {
      throw new Error("Fleet returned a different installation ID");
    }
    await this.store.order(async () => {
      if (this.connection !== connection || connection.socket.readyState !== WebSocket.OPEN) return;
      const state = structuredClone(this.store.state);
      if (prior && prior.fleetId !== welcome.fleetId) {
        state.previousReleases[JSON.stringify([prior.fleetId, prior.installationId])] = state.releases;
        state.releases = [];
        state.names = [];
        state.confirmed = 0;
      }
      if (!prior || prior.fleetId !== welcome.fleetId || prior.url !== url) {
        state.binding = { fleetId: welcome.fleetId, installationId: welcome.installationId, url };
        await this.store.save(state);
      }
    });
    if (this.connection !== connection || connection.socket.readyState !== WebSocket.OPEN) return;
    await this.present();
    connection.binding = { fleetId: welcome.fleetId, installationId: welcome.installationId };
    if (this.moveTo === url) this.moveTo = undefined;
    connection.joined = true;
    this.stopBrowsing();
    this.failures = 0;
    this.tried.clear();
    this.onStatus("Joined fleet");
    this.changed();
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
    const { revision, windows, releases } = this.store.state;
    await this.present();
    if (!this.isCurrent(connection, revision)) return;
    const assignment = await connection.ask("announce", {
      revision,
      windows: windows.map(({ ref, tree }) => ({ ref, panes: panes(tree).map(({ ref: paneRef }) => ({ ref: paneRef })) })),
      releases,
    });
    if (assignment.type !== "assign" || assignment.revision !== revision) throw new Error("Unexpected fleet assignment");
    await this.store.order(async () => {
      if (!this.isCurrent(connection, revision)) return;
      const state = this.store.state;
      if (JSON.stringify(state.names) !== JSON.stringify(assignment.windows)) {
        await this.store.save({ ...state, names: assignment.windows });
      }
    });
    if (!this.isCurrent(connection, revision)) return;
    await this.present();
    if (!this.isCurrent(connection, revision)) return;
    const response = await connection.ask("confirm", { revision });
    if (response.type !== "confirmed" || response.revision !== revision) throw new Error("Unexpected fleet confirmation");
    await this.store.order(async () => {
      if (this.isCurrent(connection, revision) && this.store.state.confirmed !== revision) {
        await this.store.save({ ...this.store.state, confirmed: revision });
      }
    });
    connection.published = revision;
  }

  private isCurrent(connection: Connection, revision: number) {
    return this.connection === connection && connection.socket.readyState === WebSocket.OPEN &&
      this.store.state.revision === revision;
  }
}
