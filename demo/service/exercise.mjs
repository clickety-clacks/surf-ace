// Launches the actual service and drives its public WebSocket API with
// simulated displays and agents. The supplied databases must be disposable.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import WebSocket from 'ws';

const DATABASE_URL = process.env.DATABASE_URL;
const SECOND_DATABASE_URL = process.env.SECOND_DATABASE_URL;
assert(DATABASE_URL && SECOND_DATABASE_URL && DATABASE_URL !== SECOND_DATABASE_URL,
  'Set DATABASE_URL and SECOND_DATABASE_URL to two distinct disposable PostgreSQL databases');

const services = [];
const peers = [];
const traces = [];
let serviceCount = 0;

function launch(database, port = 0) {
  const run = ++serviceCount;
  const databaseURL = new URL(database);
  const applicationName = 'surf-ace-exercise-' + process.pid + '-' + run;
  databaseURL.searchParams.set('application_name', applicationName);
  const child = spawn(process.execPath, ['dist/server.js'], {
    env: { ...process.env, DATABASE_URL: databaseURL.toString(), HOST: '127.0.0.1', PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(child, 'exit');
  services.push(child);
  const lines = createInterface({ input: child.stderr });
  const ready = new Promise((resolve, reject) => {
    lines.on('line', line => {
      const event = JSON.parse(line);
      traces.push({ run, ...event });
      process.stderr.write(JSON.stringify({ serviceRun: run, ...event }) + '\n');
      if (event.type === 'listening') resolve({ child, exited, run, applicationName, ...event });
    });
    exited.then(([code, signal]) => reject(new Error(`Service exited: ${code ?? signal}`)), reject);
  });
  // The competing writer is expected to exit before listening.
  ready.catch(() => {});
  return { child, ready, exited, run };
}

class Peer {
  constructor(port) {
    this.socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { maxPayload: 0 });
    this.socket.on('error', () => {});
    this.closed = once(this.socket, 'close');
    this.nextId = 0;
    this.waiting = new Map();
    this.socket.on('message', (data, binary) => {
      assert(!binary);
      const message = JSON.parse(data.toString());
      assert.equal(message.v, 1);
      const waiter = this.waiting.get(message.id);
      if (waiter) {
        this.waiting.delete(message.id);
        waiter.resolve(message);
      } else {
        assert(this.onDispatch, `Unsolicited message ${message.type}`);
        this.onDispatch(message);
      }
    });
    this.socket.on('close', () => {
      for (const waiter of this.waiting.values()) waiter.reject(new Error('Transport closed'));
      this.waiting.clear();
    });
    peers.push(this);
  }

  send(fields) {
    this.socket.send(JSON.stringify({ ...fields, v: 1 }));
  }

  ask(type, fields = {}) {
    const id = 'exchange-' + ++this.nextId;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.send({ ...fields, type, id });
    });
  }

  async open() {
    await once(this.socket, 'open');
    return this;
  }
}

function expect(message, type) {
  assert.equal(message.type, type, JSON.stringify(message).slice(0, 200));
  return message;
}

async function display(service, enrollment) {
  const peer = await new Peer(service.port).open();
  const welcome = expect(await peer.ask('hello', {
    role: 'display',
    installationId: enrollment?.installationId ?? null,
    fleetId: enrollment?.fleetId ?? null,
  }), 'welcome');
  return { peer, welcome };
}

async function agent(service, controllerId) {
  const peer = await new Peer(service.port).open();
  expect(await peer.ask('hello', { role: 'agent', controllerId }), 'welcome');
  return peer;
}

const localWindow = (ref, ...panes) => ({ ref, panes: panes.map(ref => ({ ref })) });
const inventory = (revision, windows, releases = []) => ({ revision, windows, releases: releases.map(ref => ({ ref })) });
const sameLocalRefs = inventory(1, [localWindow('window-1', 'pane-1', 'pane-2'), localWindow('window-2', 'pane-3')]);
const announce = async (display, value) => expect(await display.peer.ask('announce', value), 'assign').windows;
const confirm = async (display, revision) => expect(await display.peer.ask('confirm', { revision }), 'confirmed');
const list = async agent => expect(await agent.ask('list'), 'directory');

function destination(fleetId, installationId, window, pane = window.panes[0]) {
  return {
    fleetId,
    installationId,
    windowId: window.windowId,
    windowGeneration: window.windowGeneration,
    paneId: pane.paneId,
    paneGeneration: pane.paneGeneration,
  };
}

function assertUnique(windows) {
  const ids = new Set();
  const letters = new Set();
  const numbers = new Set();
  for (const window of windows) {
    assert(!ids.has(window.windowId));
    assert(!letters.has(window.windowLabel));
    ids.add(window.windowId);
    letters.add(window.windowLabel);
    for (const pane of window.panes) {
      assert(!ids.has(pane.paneId));
      assert(!numbers.has(pane.paneLabel));
      ids.add(pane.paneId);
      numbers.add(pane.paneLabel);
    }
  }
}

function verifyTrace(fleetId) {
  const identities = new Map();
  const refs = new Map();
  let lastAllocation = 0;
  let lastDirectory = 0;
  const confirmedCandidates = new Map();
  for (const event of traces.filter(event => event.fleetId === fleetId && event.windows)) {
    assertUnique(event.windows);
    if (event.type === 'directoryTrace') {
      assert(event.revision > lastDirectory);
      lastDirectory = event.revision;
      for (const window of event.windows) {
        assert.equal(confirmedCandidates.get(window.windowId),
          JSON.stringify([window.installationId, window.windowLabel, window.windowGeneration]));
        for (const pane of window.panes) {
          assert.equal(confirmedCandidates.get(pane.paneId),
            JSON.stringify([window.windowId, pane.paneLabel, pane.paneGeneration]));
        }
      }
      continue;
    }
    confirmedCandidates.clear();
    for (const window of event.windows) {
      confirmedCandidates.set(window.windowId, JSON.stringify([window.installationId, window.windowLabel, window.windowGeneration]));
      for (const pane of window.panes) {
        confirmedCandidates.set(pane.paneId, JSON.stringify([window.windowId, pane.paneLabel, pane.paneGeneration]));
      }
    }
    assert(event.revision >= lastAllocation);
    lastAllocation = event.revision;
    for (const window of event.windows) {
      const objects = [
        [window.ref, window.windowId, window.windowLabel, window.windowGeneration],
        ...window.panes.map(pane => [pane.ref, pane.paneId, pane.paneLabel, pane.paneGeneration]),
      ];
      for (const [ref, id, label, generation] of objects) {
        const owner = JSON.stringify([window.installationId, ref]);
        const identity = JSON.stringify([id, label, generation]);
        if (identities.has(id)) assert.equal(identities.get(id), owner);
        if (refs.has(owner)) assert.equal(refs.get(owner), identity);
        identities.set(id, owner);
        refs.set(owner, identity);
      }
    }
  }
  console.log(JSON.stringify({ type: 'traceVerified', identities: identities.size, lastAllocation, lastDirectory }));
}

function receipts(display, hold = () => false) {
  const records = new Map();
  const observed = [];
  function attach(peer) {
    peer.onDispatch = message => {
      const { id, controllerId, requestId } = message;
      const key = JSON.stringify([controllerId, requestId]);
      assert(['invoke', 'status'].includes(message.type));
      if (message.type === 'invoke' && !records.has(key)) {
        observed.push(message);
        records.set(key, message.action === 'capture'
          ? { state: 'displayed', png: largePayload, width: 1, height: 1, entryId: requestId }
          : { state: 'committed', entryId: requestId });
      }
      if (!hold(message)) {
        peer.send({ id, type: 'result', controllerId, requestId, ...records.get(key) ?? { state: 'not_committed' } });
      }
    };
  }
  attach(display.peer);
  return { observed, attach };
}

async function until(predicate) {
  while (!await predicate()) await delay(10);
}

const largePayload = Buffer.alloc(4 * 1024 * 1024, 0x53).toString('base64');
const db = new Client({ connectionString: DATABASE_URL, application_name: 'demo-exercise' });
try {
  await db.connect();
  const first = await launch(DATABASE_URL).ready;
  const contender = launch(DATABASE_URL);
  assert.deepEqual(await contender.exited, [1, null]);
  assert(!traces.some(event => event.run === contender.run && event.type === 'listening'));
  assert(traces.some(event => event.run === contender.run && event.message.includes('active demo fleet writer')));

  const [a, b, c, reader] = await Promise.all([
    display(first), display(first), display(first), agent(first, 'reader'),
  ]);
  assert.equal(new Set([a, b, c].map(display => display.welcome.installationId)).size, 3);
  const [aNames, bNames, cNames] = await Promise.all([a, b, c].map(display => announce(display, sameLocalRefs)));
  assertUnique([...aNames, ...bNames, ...cNames]);
  assert.deepEqual((await list(reader)).windows, []);
  await Promise.all([a, b].map(display => confirm(display, 1)));
  const initial = await list(reader);
  assert.equal(initial.windows.length, 4);
  assert.deepEqual((await list(reader)).windows, initial.windows);
  console.log(JSON.stringify({ type: 'concurrentJoinVerified', installations: 3, reservedWindows: 6, publishedWindows: 4 }));

  // Block a new allocation before commit. Agent hello, list and forwarding
  // should still work while the fleet store has a transaction waiting.
  await db.query('BEGIN; LOCK TABLE objects IN ACCESS EXCLUSIVE MODE');
  const aNext = inventory(2, [...sameLocalRefs.windows, localWindow('window-extra', 'pane-extra')]);
  const uncommitted = a.peer.ask('announce', aNext);
  const allocationLost = assert.rejects(uncommitted, /Transport closed/);
  await until(async () => {
    const blocked = await db.query(`SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND wait_event_type = 'Lock' AND query LIKE '%FROM objects WHERE installation_id%'`);
    return blocked.rowCount > 0;
  });
  const alpha = receipts(a, message => message.type === 'invoke' && message.requestId === 'restart');
  const beta = receipts(b);
  const aTarget = destination(first.fleetId, a.welcome.installationId, aNames[0]);
  const bTarget = destination(first.fleetId, b.welcome.installationId, bNames[0]);
  const [one, two, bulk] = await Promise.all([agent(first, 'one'), agent(first, 'two'), agent(first, 'bulk')]);
  assert.equal((await list(two)).windows.length, 4);
  const invoke = (peer, controllerId, requestId, target, action, args = {}) =>
    peer.ask('invoke', { controllerId, requestId, target, action, args });
  bulk.socket.pause();
  const capture = invoke(bulk, 'bulk', 'large-capture', bTarget, 'capture');
  const captureStarted = performance.now();
  await until(() => beta.observed.some(message => message.requestId === 'large-capture'));
  const controlStarted = performance.now();
  const [show, inspect] = await Promise.all([
    invoke(one, 'one', 'large-upload', aTarget, 'show', { kind: 'pdf', data: largePayload }),
    invoke(two, 'two', 'small-control', aTarget, 'inspect'),
  ]);
  const controlMs = performance.now() - controlStarted;
  assert.equal(expect(show, 'result').state, 'committed');
  assert.equal(expect(inspect, 'result').state, 'committed');
  bulk.socket.resume();
  assert.equal(expect(await capture, 'result').png, largePayload);
  console.log(JSON.stringify({ type: 'transferVerified', base64Bytes: largePayload.length, controlMs, captureMs: performance.now() - captureStarted }));
  assert.equal(alpha.observed.find(message => message.requestId === 'large-upload').args.data, largePayload);
  const interrupted = assert.rejects(invoke(one, 'one', 'restart', aTarget, 'show', { kind: 'url', url: 'https://example.com' }), /Transport closed/);
  await until(() => alpha.observed.some(message => message.requestId === 'restart'));
  first.child.kill('SIGKILL');
  await Promise.all([first.exited, interrupted, allocationLost]);
  await db.query('ROLLBACK');
  const saved = await db.query('SELECT inventory FROM installations WHERE id = $1', [a.welcome.installationId]);
  assert.equal(saved.rows[0].inventory.revision, 1);
  console.log(JSON.stringify({ type: 'interruptionVerified', lostBeforeCommit: 1, forwardedDuringLock: 4, payloadBytes: largePayload.length }));

  // Restart restores both confirmed and unconfirmed durable allocations.
  const second = await launch(DATABASE_URL).ready;
  assert.equal(second.fleetId, first.fleetId);
  const [aAgain, cAgain, observer] = await Promise.all([
    display(second, a.welcome), display(second, c.welcome), agent(second, 'one'),
  ]);
  const offline = await list(observer);
  assert(offline.windows.every(window => !window.online));
  assert.equal(expect(await invoke(observer, 'one', 'offline', bTarget, 'inspect'), 'error').code, 'offline');
  assert.deepEqual(await announce(aAgain, sameLocalRefs), aNames);
  assert.deepEqual(await announce(cAgain, sameLocalRefs), cNames);
  await Promise.all([confirm(aAgain, 1), confirm(cAgain, 1)]);
  alpha.attach(aAgain.peer);
  const status = (peer, requestId, target) => peer.ask('status', { controllerId: 'one', requestId, target });
  assert.equal(expect(await status(observer, 'restart', aTarget), 'result').state, 'committed');
  assert.equal(alpha.observed.filter(message => message.requestId === 'restart').length, 1);

  // The replacement joins while the preceding socket is still live.
  const successor = await display(second, a.welcome);
  await aAgain.peer.closed;
  assert.deepEqual(await announce(successor, sameLocalRefs), aNames);
  await confirm(successor, 1);
  alpha.attach(successor.peer);
  assert.equal(expect(await invoke(observer, 'one', 'successor', aTarget, 'inspect'), 'result').state, 'committed');

  // Retire an entire window and its children, then reuse its names from a
  // different installation. Repeat the old release after the new claim.
  const releasedWindow = aNames[0];
  const aRemainder = sameLocalRefs.windows.slice(1);
  const afterClose = inventory(2, aRemainder, [releasedWindow.ref]);
  assert.deepEqual(await announce(successor, afterClose), aNames.slice(1));
  await confirm(successor, 2);
  const bAgain = await display(second, b.welcome);
  const bNext = inventory(2, [...sameLocalRefs.windows, localWindow('fresh-window', 'fresh-pane')]);
  const reassigned = (await announce(bAgain, bNext)).at(-1);
  await confirm(bAgain, 2);
  const owners = await list(observer);
  assertUnique(owners.windows);
  assert.equal(reassigned.windowLabel, releasedWindow.windowLabel);
  assert.equal(reassigned.panes[0].paneLabel, releasedWindow.panes[0].paneLabel);
  assert.notEqual(reassigned.windowId, releasedWindow.windowId);
  assert.notEqual(reassigned.panes[0].paneId, releasedWindow.panes[0].paneId);
  assert.notEqual(reassigned.panes[0].paneGeneration, releasedWindow.panes[0].paneGeneration);
  assert.equal(expect(await invoke(observer, 'one', 'stale', aTarget, 'inspect'), 'error').code, 'stale_target');
  assert.equal(expect(await status(observer, 'restart', aTarget), 'result').state, 'committed');
  assert.equal(expect(await successor.peer.ask('announce', sameLocalRefs), 'error').code, 'stale_inventory');
  assert.equal(expect(await successor.peer.ask('confirm', { revision: 1 }), 'error').code, 'stale_inventory');
  await announce(successor, inventory(3, aRemainder, [releasedWindow.ref]));
  await confirm(successor, 3);
  assert.deepEqual((await list(observer)).windows, owners.windows);
  console.log(JSON.stringify({ type: 'reuseVerified', oldPane: releasedWindow.panes[0], replacementPane: reassigned.panes[0] }));

  // A new store enrolls independently even if a previous binding is supplied.
  const other = await launch(SECOND_DATABASE_URL).ready;
  assert.notEqual(other.fleetId, second.fleetId);
  const migrant = await display(other, a.welcome);
  const otherNames = await announce(migrant, sameLocalRefs);
  assert.equal(otherNames[0].windowLabel, 'a');
  assert.equal(otherNames[0].panes[0].paneLabel, 1);
  await confirm(migrant, 1);
  const otherAgent = await agent(other, 'one');
  assert.equal(expect(await invoke(otherAgent, 'one', 'other-fleet', aTarget, 'inspect'), 'error').code, 'stale_target');

  const writer = await db.query(
    `SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity
     WHERE datname = current_database() AND application_name = $1`, [second.applicationName],
  );
  assert.deepEqual(writer.rows, [{ stopped: true }]);
  await observer.closed;
  assert.deepEqual(await second.exited, [1, null]);
  const third = await launch(DATABASE_URL).ready;
  const thirdReader = await agent(third, 'reader');
  const recovered = await list(thirdReader);
  assert.equal(recovered.fleetId, first.fleetId);
  assert.deepEqual(recovered.windows, owners.windows.map(window => ({ ...window, online: false })));
  console.log(JSON.stringify({ type: 'writerLossVerified', recoveredWindows: recovered.windows.length }));

  verifyTrace(first.fleetId);
  verifyTrace(other.fleetId);
  console.log('Surf Ace service exercise passed');
} finally {
  for (const peer of peers) peer.socket.terminate();
  await Promise.all(services.filter(child => child.exitCode === null && child.signalCode === null).map(async child => {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }));
  await db.end();
}
