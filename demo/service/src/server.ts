import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Bonjour } from 'bonjour-service';
import WebSocket, { WebSocketServer } from 'ws';
import { Store, type Window } from './store.js';
import { integer, inventory, object, ProtocolError, string, target, wire, type Fields, type Wire } from './protocol.js';

type Session = {
  socket: WebSocket;
  id: string;
  role?: 'display' | 'agent';
  installation?: string;
  controller?: string;
  assignedRevision?: number;
  confirmed: boolean;
  writes: Promise<void>;
  heartbeat: 'idle' | 'writing' | 'waiting';
};
type Exchange = {
  display: Session;
  controllerId: string;
  requestId: string;
} & ({ kind: 'relay'; agent: Session; callerId: string } | { kind: 'mutation'; key: string });
type DirectoryPane = { installation: string; window: string; windowGeneration: number; paneGeneration: number };

const fragmentSize = 64 * 1024;
const mutations = new Set(['show', 'open', 'split', 'close']);

function trace(fields: Fields): void {
  process.stderr.write(JSON.stringify(fields) + '\n');
}

function send(session: Session, fields: Fields): void {
  // A socket carries one sequenced stream of data frames. Yield between
  // fragments so control frames and writes on other sockets can progress.
  session.writes = session.writes.then(async () => {
    if (session.socket.readyState !== WebSocket.OPEN) return;
    const bytes = Buffer.from(JSON.stringify({ ...fields, v: 1 }));
    for (let offset = 0; offset < bytes.length; offset += fragmentSize) {
      const end = Math.min(offset + fragmentSize, bytes.length);
      await new Promise<void>((resolve, reject) => {
        session.socket.send(bytes.subarray(offset, end), { binary: false, fin: end === bytes.length },
          error => error ? reject(error) : resolve());
      });
      if (end !== bytes.length) await new Promise<void>(resolve => setImmediate(resolve));
    }
  }).catch(() => session.socket.terminate());
}

const databaseURL = process.env.DATABASE_URL;
const witnessURL = process.env.WITNESS_DATABASE_URL;
if (!databaseURL || !witnessURL) {
  throw new Error('Set DATABASE_URL and WITNESS_DATABASE_URL to separate demonstration databases');
}

const http = createServer((_request, response) => response.writeHead(404).end());
const sockets = new WebSocketServer({
  server: http,
  path: '/ws',
  maxPayload: 0,
  perMessageDeflate: false,
});

const routes = new Map<string, Session>();
const sessions = new Set<Session>();
const exchanges = new Map<string, Exchange>();
const pendingMutations = new Set<string>();
let directoryRevision = 1;
let windows: Window[] = [];
let panes = new Map<string, DirectoryPane>();
let membership = Promise.resolve();
let stopping = false;
let bonjour: Bonjour | undefined;
let heartbeat: NodeJS.Timeout | undefined;

const store = new Store(databaseURL, witnessURL, error => {
  trace({ type: 'serviceError', message: error.message });
  process.exitCode = 1;
  void stop();
});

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

function updateDirectory(snapshot: { directory: Window[]; directoryRevision: number }): void {
  directoryRevision = snapshot.directoryRevision;
  windows = snapshot.directory;
  panes = new Map(windows.flatMap(window => window.panes.map(pane => [pane.paneId, {
    installation: window.installationId,
    window: window.windowId,
    windowGeneration: window.windowGeneration,
    paneGeneration: pane.paneGeneration,
  }])));
}

function traceDirectory(): void {
  trace({ type: 'directoryTrace', ...directory() });
}

function traceAllocation(snapshot: { allocationRevision: number; outstanding: Window[] }): void {
  trace({
    type: 'allocationTrace',
    fleetId: store.fleetId,
    revision: snapshot.allocationRevision,
    windows: snapshot.outstanding.map(window => ({
      ...window, online: routes.get(window.installationId)?.confirmed === true,
    })),
  });
}

function active(session: Session): boolean {
  return !stopping && session.socket.readyState === WebSocket.OPEN;
}

function reply(session: Session, request: Wire, type: string, fields: Fields = {}): void {
  send(session, { ...fields, type, id: request.id });
}

function reportError(session: Session, id: string | undefined, error: unknown): void {
  if (error instanceof ProtocolError) {
    send(session, { id, type: 'error', code: error.code, message: error.message });
  } else {
    trace({ type: 'storeError', message: error instanceof Error ? error.message : String(error) });
    send(session, { id, type: 'error', code: 'service_unavailable', message: 'Fleet storage operation failed' });
  }
}

function ordered(operation: () => Promise<void>): Promise<void> {
  const next = membership.then(operation);
  membership = next.catch(() => {});
  return next;
}

function discardExchanges(session: Session): void {
  for (const [id, exchange] of exchanges) {
    if (exchange.kind === 'mutation') {
      if (exchange.display === session) {
        pendingMutations.delete(exchange.key);
        exchanges.delete(id);
      }
      continue;
    }
    if (exchange.agent === session || exchange.display === session) {
      exchanges.delete(id);
      // A relay awaiting a display result must reconcile after transport loss.
      if (exchange.display === session) exchange.agent.socket.terminate();
    }
  }
}

async function hello(session: Session, message: Wire): Promise<void> {
  if (session.role) throw new ProtocolError('invalid_message', 'This session has already joined');
  if (message.role === 'agent') {
    session.controller = string(message.controllerId);
    session.role = 'agent';
    reply(session, message, 'welcome', { fleetId: store.fleetId, sessionId: session.id });
    return;
  }
  if (message.role !== 'display') throw new ProtocolError('invalid_message', 'Unknown role');
  const fleet = message.fleetId === null ? null : string(message.fleetId);
  const saved = message.installationId === null ? null : string(message.installationId);
  const installation = await store.enroll(fleet === store.fleetId ? saved : null);
  if (!active(session)) return;

  const previous = routes.get(installation);
  if (previous?.confirmed) directoryRevision = await store.bumpDirectory();
  if (!active(session)) {
    if (previous?.confirmed) traceDirectory();
    return;
  }
  session.installation = installation;
  session.role = 'display';
  routes.set(installation, session);
  if (previous) {
    discardExchanges(previous);
    previous.socket.terminate();
  }
  if (previous?.confirmed) traceDirectory();
  reply(session, message, 'welcome', { fleetId: store.fleetId, sessionId: session.id, installationId: installation });
}

async function displayMessage(session: Session, message: Wire): Promise<void> {
  const installation = session.installation!;
  if (routes.get(installation) !== session) {
    throw new ProtocolError('stale_session', 'A newer connection owns this installation');
  }
  if (message.type === 'announce') {
    const announced = inventory(message);
    const result = await store.announce(installation, announced);
    if (result.directoryChanged) updateDirectory(result.snapshot);
    if (result.changed) traceAllocation(result.snapshot);
    if (result.directoryChanged) traceDirectory();
    session.assignedRevision = announced.revision;
    reply(session, message, 'assign', { revision: announced.revision, windows: result.assigned });
    return;
  }
  const revision = integer(message.revision);
  if (session.assignedRevision !== revision) {
    throw new ProtocolError('stale_inventory', 'Confirm the current assignment from this connection');
  }
  const result = await store.confirm(installation, revision, !session.confirmed);
  if (result.changed) {
    session.confirmed = active(session);
    updateDirectory(result.snapshot);
    traceDirectory();
  }
  reply(session, message, 'confirmed', { revision });
}

function forward(agent: Session, message: Wire): void {
  const controllerId = string(message.controllerId);
  if (controllerId !== agent.controller) {
    throw new ProtocolError('invalid_message', 'Controller does not match this session');
  }
  const requestId = string(message.requestId);
  const address = target(message.target);
  if (address.fleetId !== store.fleetId) {
    throw new ProtocolError('stale_target', 'Target is from another fleet');
  }
  if (message.type === 'invoke') {
    const pane = panes.get(address.paneId);
    if (!pane || pane.installation !== address.installationId || pane.window !== address.windowId ||
        pane.windowGeneration !== address.windowGeneration || pane.paneGeneration !== address.paneGeneration) {
      throw new ProtocolError('stale_target', 'Target is no longer a confirmed assignment');
    }
  }
  const display = routes.get(address.installationId);
  if (!display || !active(display) || (message.type === 'invoke' && !display.confirmed)) {
    throw new ProtocolError('offline', 'The owning display is offline');
  }

  const key = JSON.stringify([address, controllerId, requestId]);
  const mutation = message.type === 'invoke' && typeof message.action === 'string' && mutations.has(message.action);
  if ((mutation || message.type === 'status') && pendingMutations.has(key)) {
    reply(agent, message, 'result', { controllerId, requestId, state: 'pending' });
    return;
  }

  const id = randomUUID();
  if (mutation) {
    pendingMutations.add(key);
    exchanges.set(id, { kind: 'mutation', display, controllerId, requestId, key });
  } else {
    exchanges.set(id, { kind: 'relay', display, controllerId, requestId, agent, callerId: message.id });
  }
  send(display, { ...message, id });
  // A mutation result from the service records the transport handoff. Read
  // the display's eventual command outcome through status.
  if (mutation) reply(agent, message, 'result', { controllerId, requestId, state: 'pending' });
}

function result(display: Session, message: Wire): void {
  const exchange = exchanges.get(message.id);
  if (!exchange || exchange.display !== display) return;
  if (exchange.controllerId !== message.controllerId || exchange.requestId !== message.requestId) {
    throw new ProtocolError('invalid_message', 'Result does not match the forwarded request');
  }
  exchanges.delete(message.id);
  if (exchange.kind === 'mutation') {
    pendingMutations.delete(exchange.key);
  } else {
    send(exchange.agent, { ...message, id: exchange.callerId });
  }
}

async function receive(session: Session, data: string): Promise<void> {
  let message: Wire;
  let id: string | undefined;
  try {
    const fields = object(JSON.parse(data));
    if (typeof fields.id === 'string') id = fields.id;
    message = wire(fields);
  } catch (error) {
    reportError(session, id, error instanceof SyntaxError ? new ProtocolError('invalid_message', 'Expected JSON') : error);
    return;
  }
  try {
    if (!active(session)) return;
    if (message.type === 'hello' && message.role === 'agent') {
      await hello(session, message);
    } else if (message.type === 'hello' ||
        (session.role === 'display' && (message.type === 'announce' || message.type === 'confirm'))) {
      await ordered(async () => {
        if (!active(session)) return;
        if (message.type === 'hello') await hello(session, message);
        else await displayMessage(session, message);
      });
    } else if (session.role === 'agent' && message.type === 'list') {
      reply(session, message, 'directory', directory());
    } else if (session.role === 'agent' && (message.type === 'invoke' || message.type === 'status')) {
      forward(session, message);
    } else if (session.role === 'display' && message.type === 'result') {
      result(session, message);
    } else {
      throw new ProtocolError('invalid_message', 'Message is not available in this session');
    }
  } catch (error) {
    reportError(session, message.id, error);
  }
}

sockets.on('connection', socket => {
  const session: Session = {
    socket, id: randomUUID(), confirmed: false, writes: Promise.resolve(), heartbeat: 'idle',
  };
  sessions.add(session);
  socket.on('error', () => socket.terminate());
  socket.on('message', (data, binary) => {
    if (binary) {
      reportError(session, undefined, new ProtocolError('invalid_message', 'Expected a UTF-8 JSON text message'));
      return;
    }
    void receive(session, data.toString());
  });
  socket.on('pong', () => { session.heartbeat = 'idle'; });
  socket.on('close', () => {
    sessions.delete(session);
    discardExchanges(session);
    void ordered(async () => {
      const installation = session.installation;
      if (stopping || installation === undefined || routes.get(installation) !== session) return;
      if (session.confirmed) directoryRevision = await store.bumpDirectory();
      routes.delete(installation);
      if (session.confirmed) traceDirectory();
    }).catch(error => {
      // The transport is gone even if a persistent revision cannot be issued.
      if (session.installation && routes.get(session.installation) === session) routes.delete(session.installation);
      trace({ type: 'storeError', message: error instanceof Error ? error.message : String(error) });
    });
  });
});

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat);
  for (const session of sessions) session.socket.terminate();
  if (bonjour) {
    const publisher = bonjour;
    await new Promise<void>(resolve => publisher.unpublishAll(() => publisher.destroy(resolve)));
  }
  sockets.close();
  http.close();
  await membership;
  await store.close();
}

async function main(): Promise<void> {
  const snapshot = await store.start();
  updateDirectory(snapshot);
  traceAllocation(snapshot);
  traceDirectory();

  const hostname = process.env.HOST ?? '0.0.0.0';
  http.listen(Number(process.env.PORT ?? 8787), hostname);
  await once(http, 'listening');
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('No TCP listening address');
  // The loopback test instance is reachable by runtime URL only.
  if (hostname !== '127.0.0.1' && hostname !== '::1') {
    bonjour = new Bonjour(undefined, (error: Error) => trace({ type: 'discoveryError', message: error.message }));
    bonjour.publish({
      name: `Surf Ace Demo ${store.fleetId}`,
      type: 'surf-ace-demo',
      protocol: 'tcp',
      port: address.port,
      txt: { path: '/ws' },
    });
  }
  heartbeat = setInterval(() => {
    for (const session of sessions) {
      if (!active(session)) continue;
      if (session.heartbeat === 'waiting') {
        session.socket.terminate();
      } else if (session.heartbeat === 'idle') {
        session.heartbeat = 'writing';
        session.socket.ping((error?: Error) => {
          if (error) session.socket.terminate();
          else if (session.heartbeat === 'writing') session.heartbeat = 'waiting';
        });
      }
    }
  }, 30_000);
  trace({ type: 'listening', fleetId: store.fleetId, port: address.port });
}

process.on('SIGTERM', () => { void stop(); });
process.on('SIGINT', () => { void stop(); });
try {
  await main();
} catch (error) {
  trace({ type: 'serviceError', message: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
  await stop();
}
