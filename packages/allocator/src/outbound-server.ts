import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { createServer } from 'node:http';
import { Bonjour } from 'bonjour-service';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import { notesTransport } from './outbound-notes.js';
import { FleetStore, type Snapshot, type Window } from './outbound-store.js';
import { blob, Transfers, type TransferEndpoint } from './outbound-transfer.js';
import {
  type Build, type Capabilities, type Envelope, type Fields, type Target, FleetError, envelope,
  inventory, peerBuild, peerCapabilities, positive, record, target, text,
} from './outbound-wire.js';

export type JournalPeer = TransferEndpoint & {
  id: string;
  role?: 'display' | 'agent';
  installation?: string;
  controller?: string;
  capabilities?: Capabilities;
};

export type JournalTransport = {
  receive(session: JournalPeer, message: Envelope): Promise<void>;
  closed(session: JournalPeer): void;
  restored(): void;
};

type Session = JournalPeer & {
  socket: WebSocket;
  assignedRevision?: number;
  confirmed: boolean;
  heartbeat?: { value: Buffer; sent: boolean };
};
type Exchange = {
  display: Session;
  controllerId: string;
  requestId: string;
} & (
  | { kind: 'relay'; agent: Session; callerId: string }
  | { kind: 'mutation'; key: string; refuseUpload?: (error: FleetError) => void }
);

type Options = {
  host: string;
  port: number;
  databaseURL: string;
  witnessURL: string;
  build: Build;
  journalSchema: string;
  journal: (store: FleetStore, transfers: Transfers) => Promise<JournalTransport>;
  log(event: Fields): void;
};

const mutating = new Set([
  'show', 'open', 'split', 'resize', 'rename', 'close', 'history.move', 'clear',
  'native.launch', 'target.register', 'target.apply', 'annotations.remove',
]);
const capabilities: Capabilities = { actions: [], contentKinds: [], annotations: ['append', 'consume'], notes: ['store-v1'], binaryParts: true };

function parseBytes(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

function connection(socket: WebSocket): Session {
  let writing: Promise<void> = Promise.resolve();
  function send(data: string | Buffer, binary: boolean): Promise<void> {
    const next = writing.then(() => new Promise<void>((resolve, reject) => {
      if (socket.readyState !== WebSocket.OPEN) {
        reject(new FleetError('offline', 'This socket is closed'));
        return;
      }
      socket.send(data, { binary }, error => {
        if (error) reject(error);
        else resolve();
      });
    }));
    writing = next.catch(() => { socket.terminate(); });
    return next;
  }
  return {
    socket,
    id: randomUUID(),
    confirmed: false,
    send: fields => send(JSON.stringify({ ...fields, v: 1 }), false),
    sendBinary: bytes => send(bytes, true),
  };
}

export async function startFleetService(options: Options) {
  const http = createServer((_request, response) => response.writeHead(404).end());
  const sockets = new WebSocketServer({ server: http, path: '/ws', maxPayload: 0, perMessageDeflate: false });
  const routes = new Map<string, Session>();
  const sessions = new Set<Session>();
  const exchanges = new Map<string, Exchange>();
  const pendingMutations = new Map<string, { address: Target; action: string; args: Fields }>();
  const transfers = new Transfers();
  let directoryRevision = 1;
  let publishedDirectory: ReturnType<typeof directory>;
  let windows: Window[] = [];
  let targets = new Map<string, {
    installation: string; window: string; windowGeneration: number; paneGeneration: number;
  }>();
  let membership: Promise<unknown> = Promise.resolve();
  let journal: JournalTransport | undefined;
  let notes: JournalTransport | undefined;
  let stopping: Promise<void> | undefined;
  let bonjour: Bonjour | undefined;
  let heartbeat: NodeJS.Timeout | undefined;

  const store = new FleetStore({
    databaseURL: options.databaseURL,
    witnessURL: options.witnessURL,
    journalSchema: options.journalSchema,
    onPrimaryLost: error => options.log({ type: 'storeUnavailable', message: error.message }),
    onRecovered: () => {
      options.log({ type: 'storeReconciled', fleetId: store.fleetId, decision: store.recoveryDecision });
      journal?.restored();
      notes?.restored();
      void ordered(async () => {
        // Work queued during the reconnection may already have advanced the
        // store, so publish its current snapshot rather than the recovered one.
        const snapshot = store.snapshot;
        traceAllocation(snapshot);
        await advanceDirectory(() => updateDirectory(snapshot));
        options.log({ type: 'storeRecovered', fleetId: store.fleetId });
      }).catch(fatal);
    },
    onOwnershipLost: fatal,
  });

  function live(session: Session): boolean {
    return !stopping && store.ownsFleet && session.socket.readyState === WebSocket.OPEN;
  }

  function ordered<T>(work: () => Promise<T>): Promise<T> {
    const next = membership.then(work);
    membership = next.catch(() => {});
    return next;
  }

  function fatal(error: unknown): void {
    if (stopping) return;
    options.log({ type: 'serviceError', message: error instanceof Error ? error.message : String(error) });
    void close();
  }

  function directory() {
    return {
      fleetId: store.fleetId,
      revision: directoryRevision,
      windows: windows.map(window => ({
        ...window,
        online: routes.get(window.installationId)?.confirmed === true,
      })),
    };
  }

  function updateDirectory(snapshot: Snapshot): void {
    windows = snapshot.directory;
    targets = new Map(windows.flatMap(window => window.panes.map(pane => [pane.paneId, {
      installation: window.installationId,
      window: window.windowId,
      windowGeneration: window.windowGeneration,
      paneGeneration: pane.paneGeneration,
    }])));
  }

  function traceAllocation(snapshot: Snapshot): void {
    options.log({
      type: 'allocationTrace',
      fleetId: store.fleetId,
      revision: snapshot.allocationRevision,
      windows: snapshot.outstanding.map(window => ({
        ...window, online: routes.get(window.installationId)?.confirmed === true,
      })),
    });
  }

  async function advanceDirectory(apply: () => void = () => {}): Promise<void> {
    if (!store.ownsFleet || stopping) return;
    const revision = await store.nextDirectoryRevision();
    if (!store.ownsFleet || stopping) return;
    apply();
    directoryRevision = revision;
    publishedDirectory = directory();
    options.log({ type: 'directoryTrace', ...publishedDirectory });
  }

  function reply(session: Session, message: Envelope, type: string, fields: Fields = {}): void {
    void session.send({ ...fields, type, id: message.id }).catch(() => {});
  }

  function fail(session: Session, id: string | undefined, thrown: unknown): void {
    const error = thrown instanceof FleetError
      ? thrown
      : new FleetError('service_unavailable', 'Fleet storage operation failed');
    if (!(thrown instanceof FleetError)) {
      options.log({ type: 'serviceOperationError', message: thrown instanceof Error ? thrown.message : String(thrown) });
    }
    if (!live(session)) return;
    void session.send({
      type: 'error', id, code: error.code, message: error.message, details: error.details,
    }).catch(() => {});
  }

  function discardExchanges(session: Session): void {
    for (const [id, exchange] of exchanges) {
      if (exchange.kind === 'mutation') {
        if (exchange.display === session) {
          pendingMutations.delete(exchange.key);
          exchanges.delete(id);
        }
      } else if (exchange.display === session || exchange.agent === session) {
        exchanges.delete(id);
        if (exchange.display === session) exchange.agent.socket.terminate();
      }
    }
  }

  function fleetBinding(value: unknown): string | null {
    const fleet = value === null ? null : text(value);
    if (fleet !== null && fleet !== store.fleetId) {
      throw new FleetError('fleet_mismatch', 'The location belongs to a different fleet', { fleetId: store.fleetId });
    }
    return fleet;
  }

  async function hello(session: Session, message: Envelope): Promise<void> {
    if (session.role) throw new FleetError('invalid_message', 'This session already joined');
    const fleet = fleetBinding(message.fleetId);
    peerBuild(message.build);
    session.capabilities = peerCapabilities(message.capabilities);
    const welcome = { fleetId: store.fleetId, sessionId: session.id, build: options.build, capabilities };
    if (message.role === 'agent') {
      session.controller = text(message.controllerId);
      session.role = 'agent';
      reply(session, message, 'welcome', welcome);
      return;
    }
    if (message.role !== 'display') throw new FleetError('invalid_message', 'Unknown session role');
    const saved = message.installationId === null ? null : text(message.installationId);
    if ((fleet === null) !== (saved === null)) {
      throw new FleetError('invalid_message', 'Display fleet and installation must be supplied together');
    }
    const installation = await store.enroll(saved);
    if (!live(session)) return;
    const previous = routes.get(installation.id);
    const install = () => {
      if (!live(session)) return;
      session.installation = installation.id;
      session.role = 'display';
      // Queue welcome before the new socket can receive a relayed status.
      reply(session, message, 'welcome', { ...welcome, installationId: installation.id, highestRef: installation.highest_ref });
      routes.set(installation.id, session);
      if (previous) {
        discardExchanges(previous);
        previous.socket.terminate();
      }
    };
    if (previous?.confirmed) await advanceDirectory(install);
    else install();
  }

  async function membershipMessage(session: Session, message: Envelope): Promise<void> {
    const installation = session.installation!;
    if (routes.get(installation) !== session) throw new FleetError('stale_session', 'A newer connection owns this installation');
    if (message.type === 'announce') {
      const announced = inventory(message);
      const result = await store.announce(installation, announced);
      const changed = !isDeepStrictEqual(windows, result.snapshot.directory);
      if (result.changed) traceAllocation(result.snapshot);
      if (changed) await advanceDirectory(() => updateDirectory(result.snapshot));
      session.assignedRevision = announced.revision;
      reply(session, message, 'assign', result.assignment);
      return;
    }
    const revision = positive(message.revision);
    if (session.assignedRevision !== revision) {
      throw new FleetError('stale_inventory', 'Confirm the current assignment from this connection');
    }
    const snapshot = await store.confirm(installation, revision);
    const changed = !isDeepStrictEqual(windows, snapshot.directory) || !session.confirmed;
    if (changed) {
      await advanceDirectory(() => {
        session.confirmed = live(session);
        updateDirectory(snapshot);
      });
    }
    reply(session, message, 'confirmed', { revision });
  }

  function relayRequest(agent: Session, message: Envelope): void {
    const controllerId = text(message.controllerId);
    if (agent.controller !== controllerId) throw new FleetError('invalid_message', 'Controller does not match this session');
    const requestId = text(message.requestId);
    const address = target(message.target);
    fleetBinding(address.fleetId);
    const invoke = message.type === 'invoke';
    const action = invoke ? text(message.action) : '';
    const args = invoke ? record(message.args) : {};
    const file = action === 'show' && args.file !== undefined ? blob(args.file) : undefined;
    const input = file ? { ...args, file: { ...file, transferId: undefined } } : args;
    const key = JSON.stringify([controllerId, requestId]);
    const pending = pendingMutations.get(key);
    if (pending) {
      if (!isDeepStrictEqual(pending.address, address) ||
          (invoke && (pending.action !== action || !isDeepStrictEqual(pending.args, input)))) {
        throw new FleetError('request_conflict', 'The request ID is in use for a different target or operation');
      }
      reply(agent, message, 'result', { controllerId, requestId, state: 'pending' });
      return;
    }
    if (invoke) {
      const pane = targets.get(address.paneId);
      if (!pane || pane.installation !== address.installationId || pane.window !== address.windowId ||
          pane.windowGeneration !== address.windowGeneration || pane.paneGeneration !== address.paneGeneration) {
        throw new FleetError('stale_target', 'Target is no longer a confirmed assignment', { directory: publishedDirectory });
      }
    }
    const display = routes.get(address.installationId);
    if (!display || !live(display) || (invoke && !display.confirmed)) {
      throw new FleetError('offline', 'The owning display is offline');
    }
    const mutation = mutating.has(action);
    const id = randomUUID();
    let forwarded: Fields = { ...message, id };
    let refuseUpload: ((error: FleetError) => void) | undefined;
    if (invoke) {
      if (!display.capabilities?.actions.some(supported => supported === action)) {
        throw new FleetError('unsupported_action', 'The owning display does not support this action', { action });
      }
      if (action === 'show') {
        const kind = text(args.kind);
        if (!display.capabilities.contentKinds.some(supported => supported === kind)) {
          throw new FleetError('unsupported_content_kind', 'The owning display does not support this content kind', { kind });
        }
        if (file) {
          if (!agent.capabilities?.binaryParts || !display.capabilities.binaryParts) {
            throw new FleetError('unsupported_content_kind', 'Binary uploads are unavailable on this session');
          }
          const upload = transfers.relay(agent, display, file);
          refuseUpload = upload.refuse;
          forwarded = { ...forwarded, args: { ...args, file: upload.descriptor } };
        }
      }
    }
    if (mutation) {
      pendingMutations.set(key, { address, action, args: input });
      exchanges.set(id, { kind: 'mutation', display, controllerId, requestId, key, refuseUpload });
    } else {
      exchanges.set(id, { kind: 'relay', display, controllerId, requestId, agent, callerId: message.id });
    }
    void display.send(forwarded).catch(() => {});
    if (mutation) reply(agent, message, 'result', { controllerId, requestId, state: 'pending' });
  }

  function relayResult(display: Session, message: Envelope): void {
    const exchange = exchanges.get(message.id);
    if (!exchange || exchange.display !== display) return;
    if (exchange.controllerId !== message.controllerId || exchange.requestId !== message.requestId) {
      throw new FleetError('invalid_message', 'The result does not match the relayed request');
    }
    exchanges.delete(message.id);
    if (exchange.kind === 'mutation') {
      pendingMutations.delete(exchange.key);
      if (message.state === 'failed' || message.state === 'superseded' || message.state === 'not_committed') {
        const code = typeof message.code === 'string' ? message.code : 'transfer_interrupted';
        const detail = typeof message.message === 'string' ? message.message : 'The display ended the request before completing its upload';
        exchange.refuseUpload?.(new FleetError(code, detail));
      }
      return;
    }
    const forwarded: Fields = { ...message, id: exchange.callerId };
    if (message.png !== undefined) {
      if (!exchange.agent.capabilities?.binaryParts || !display.capabilities?.binaryParts) {
        fail(exchange.agent, exchange.callerId, new FleetError('unsupported_action', 'Binary capture is unavailable on this session'));
        return;
      }
      forwarded.png = transfers.relay(display, exchange.agent, blob(message.png)).descriptor;
    }
    void exchange.agent.send(forwarded).catch(() => {});
  }

  async function receive(session: Session, data: Buffer, binary: boolean): Promise<void> {
    if (!live(session)) return;
    let id: string | undefined;
    try {
      if (binary) {
        await transfers.binary(session, data);
        return;
      }
      const frame = record(JSON.parse(data.toString()));
      id = typeof frame.id === 'string' ? frame.id : undefined;
      if (typeof frame.type === 'string' && frame.type.startsWith('transfer.')) {
        if (frame.v !== 1) throw new FleetError('unsupported_version', 'Expected Surf Ace wire version 1');
        await transfers.control(session, frame);
        return;
      }
      const message = envelope(frame);
      if (message.type === 'hello' && message.role === 'agent') {
        await hello(session, message);
      } else if (message.type === 'hello' ||
          (session.role === 'display' && (message.type === 'announce' || message.type === 'confirm'))) {
        await ordered(async () => {
          if (!live(session)) return;
          if (message.type === 'hello') await hello(session, message);
          else await membershipMessage(session, message);
        });
      } else if (session.role === 'agent' && message.type === 'list') {
        reply(session, message, 'directory', publishedDirectory);
      } else if (session.role === 'agent' && (message.type === 'invoke' || message.type === 'status')) {
        relayRequest(session, message);
      } else if (session.role === 'display' && message.type === 'result') {
        relayResult(session, message);
      } else if (session.role && message.type.startsWith('notes.')) {
        await notes!.receive(session, message);
      } else if (session.role && message.type.startsWith('annotation.')) {
        await journal!.receive(session, message);
      } else {
        throw new FleetError('invalid_message', 'Message is not available on this session');
      }
    } catch (error) {
      fail(session, id, error instanceof SyntaxError ? new FleetError('invalid_message', 'Expected JSON') : error);
    }
  }

  sockets.on('connection', socket => {
    const session = connection(socket);
    sessions.add(session);
    socket.on('error', () => socket.terminate());
    socket.on('message', (data, binary) => { void receive(session, parseBytes(data), binary); });
    socket.on('pong', payload => {
      if (session.heartbeat?.value.equals(payload)) session.heartbeat = undefined;
    });
    socket.on('close', () => {
      sessions.delete(session);
      transfers.close(session);
      discardExchanges(session);
      journal?.closed(session);
      notes?.closed(session);
      const installation = session.installation;
      if (stopping || installation === undefined || routes.get(installation) !== session) return;
      routes.delete(installation);
      if (session.confirmed) void advanceDirectory().catch(fatal);
    });
  });

  function checkHeartbeats(): void {
    for (const session of sessions) {
      if (!live(session)) continue;
      if (session.heartbeat?.sent) {
        session.socket.terminate();
      } else if (!session.heartbeat) {
        const challenge = { value: randomBytes(8), sent: false };
        session.heartbeat = challenge;
        session.socket.ping(challenge.value, undefined, error => {
          if (error) session.socket.terminate();
          else challenge.sent = true;
        });
      }
    }
  }

  function close(): Promise<void> {
    stopping ??= (async () => {
      clearInterval(heartbeat);
      for (const session of sessions) session.socket.terminate();
      if (bonjour) {
        const advertiser = bonjour;
        await new Promise<void>(resolve => advertiser.unpublishAll(() => advertiser.destroy(resolve)));
      }
      sockets.close();
      http.close();
      await store.close();
      await membership;
    })();
    return stopping;
  }

  try {
    const snapshot = await store.start();
    options.log({ type: 'storeReconciled', fleetId: store.fleetId, decision: store.recoveryDecision });
    notes = await notesTransport(store, transfers, options.log);
    journal = await options.journal(store, transfers);
    updateDirectory(snapshot);
    traceAllocation(snapshot);
    await advanceDirectory();
    http.listen(options.port, options.host);
    await once(http, 'listening');
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('No TCP listening address');
    if (options.host !== '127.0.0.1' && options.host !== '::1') {
      bonjour = new Bonjour(undefined, (error: Error) => options.log({ type: 'discoveryError', message: error.message }));
      bonjour.publish({
        name: `Surf Ace ${store.fleetId}`,
        type: 'surf-ace-fleet',
        protocol: 'tcp',
        port: address.port,
        txt: { v: '1', path: '/ws', fleetId: store.fleetId, scheme: 'ws' },
      });
    }
    heartbeat = setInterval(checkHeartbeats, 30_000);
    options.log({ type: 'listening', event: 'listening', fleetId: store.fleetId, port: address.port });
    return { address, fleetId: store.fleetId, close };
  } catch (error) {
    await close();
    throw error;
  }
}
