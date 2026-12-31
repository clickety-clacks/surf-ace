// Launches the actual service and drives its public WebSocket API with
// simulated displays and agents. The supplied databases must be disposable.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { Client } from 'pg';
import WebSocket from 'ws';
import { legacyNoteId } from '@surf-ace/protocol/outbound';
import { exerciseDrawingRetention } from './exercise-drawing-retention.mjs';
import { exerciseNotes, watchLegacyNote } from './exercise-notes.mjs';

const DATABASE_URL = process.env.DATABASE_URL;
const WITNESS_DATABASE_URL = process.env.WITNESS_DATABASE_URL;
const SECOND_DATABASE_URL = process.env.SECOND_DATABASE_URL;
const SECOND_WITNESS_DATABASE_URL = process.env.SECOND_WITNESS_DATABASE_URL;
const STALE_DATABASE_URL = process.env.STALE_DATABASE_URL;
const EXERCISE_STORE_CONTROL = process.env.EXERCISE_STORE_CONTROL;
assert(EXERCISE_STORE_CONTROL, 'Set EXERCISE_STORE_CONTROL to the disposable primary stop/start helper');
const controlPrimary = operation => promisify(execFile)(EXERCISE_STORE_CONTROL, [operation]);
const databases = [DATABASE_URL, WITNESS_DATABASE_URL, SECOND_DATABASE_URL, SECOND_WITNESS_DATABASE_URL, STALE_DATABASE_URL];
assert(databases.every(Boolean) && new Set(databases).size === databases.length,
  'Set the five distinct disposable PostgreSQL database URLs shown in the README');

const services = [];
const peers = [];
const traces = [];
let serviceCount = 0;

function launch(database, witness, fault) {
  const run = ++serviceCount;
  const databaseURL = new URL(database);
  const applicationName = 'surf-ace-exercise-' + process.pid + '-' + run;
  databaseURL.searchParams.set('application_name', applicationName);
  const witnessURL = new URL(witness);
  witnessURL.searchParams.set('application_name', applicationName + '-witness');
  const nodeArgs = fault === 'hold-recovery' ? ['--import', './exercise-hold-recovery.mjs']
    : fault ? ['--require', './exercise-before-commit.cjs'] : [];
  const child = spawn(process.execPath, [...nodeArgs, 'dist/main.js'], {
    env: {
      ...process.env,
      DATABASE_URL: databaseURL.toString(),
      WITNESS_DATABASE_URL: witnessURL.toString(),
      HOST: '127.0.0.1',
      PORT: '0',
      EXERCISE_PRIMARY_SESSION: applicationName,
      EXERCISE_PAUSE_BOOTSTRAP: fault === 'bootstrap' ? 'yes' : 'no',
    },
    stdio: ['ignore', 'ignore', 'pipe', ...(fault ? ['ipc'] : [])],
  });
  const exited = once(child, 'exit');
  services.push(child);
  const lines = createInterface({ input: child.stderr });
  const ready = new Promise((resolve, reject) => {
    lines.on('line', line => {
      const event = JSON.parse(line);
      traces.push({ run, ...event });
      process.stderr.write(JSON.stringify({ serviceRun: run, ...event }) + '\n');
      if (event.type === 'listening') {
        assert.equal(event.event, 'listening');
        resolve({ child, exited, run, applicationName, ...event });
      }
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
    this.transfers = new Map();
    this.socket.on('message', (data, binary) => {
      if (binary) {
        const hex = data.subarray(0, 16).toString('hex');
        const transferId = [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
        this.transfers.get(transferId).binary(data.readBigUInt64BE(16), data.subarray(24));
        return;
      }
      const message = JSON.parse(data.toString());
      assert.equal(message.v, 1);
      if (message.type.startsWith('transfer.')) {
        this.transfers.get(message.transferId)?.control(message);
        return;
      }
      if (this.ignore?.(message)) return;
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

  offer(bytes, hooks = {}) {
    const transferId = randomUUID();
    let sent = 0;
    const descriptor = {
      transferId, byteLength: String(bytes.length),
      mediaType: 'application/octet-stream', sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    this.transfers.set(transferId, {
      control: message => {
        if (message.type === 'transfer.abort') {
          this.transfers.delete(transferId);
          hooks.onAbort?.(message);
          return;
        }
        if (message.type === 'transfer.complete') {
          assert.equal(sent, bytes.length);
          this.transfers.delete(transferId);
          return;
        }
        assert.equal(message.type, 'transfer.ready');
        hooks.onCredit?.(message);
        assert.equal(Number(message.nextOffset), sent);
        const through = Math.min(sent + Number(message.bytes), bytes.length);
        while (sent < through) {
          const end = Math.min(sent + 64 * 1024, through);
          const header = Buffer.alloc(24);
          Buffer.from(transferId.replaceAll('-', ''), 'hex').copy(header);
          header.writeBigUInt64BE(BigInt(sent), 16);
          this.socket.send(Buffer.concat([header, bytes.subarray(sent, end)]));
          sent = end;
        }
      },
    });
    return descriptor;
  }

  take(descriptor, holdCredit, holdCompletion) {
    const samples = [];
    let offset = 0;
    const length = Number(descriptor.byteLength);
    const id = descriptor.transferId;
    const grant = () => this.send({
      type: 'transfer.ready', transferId: id, nextOffset: String(offset), bytes: String(Math.min(65536, length - offset)),
    });
    return new Promise(resolve => {
      this.transfers.set(id, {
        binary: (received, payload) => {
          assert.equal(received, BigInt(offset));
          samples.push(payload);
          offset += payload.length;
          if (offset < length) grant();
          else {
            const bytes = Buffer.concat(samples);
            assert.equal(createHash('sha256').update(bytes).digest('hex'), descriptor.sha256);
            const complete = () => {
              this.send({ type: 'transfer.complete', transferId: id, byteLength: descriptor.byteLength });
              this.transfers.delete(id);
            };
            if (holdCompletion) holdCompletion(complete);
            else complete();
            resolve(bytes);
          }
        },
      });
      if (holdCredit) holdCredit(grant);
      else grant();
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
    build, capabilities,
  }), 'welcome');
  assert.deepEqual(welcome.build, build);
  return { peer, welcome };
}

async function agent(service, controllerId) {
  const peer = await new Peer(service.port).open();
  expect(await peer.ask('hello', { role: 'agent', controllerId, fleetId: null, build, capabilities }), 'welcome');
  return peer;
}

const claim = ref => ({ ref, assignment: null });
const localWindow = (ref, ...panes) => ({ ...claim(ref), panes: panes.map(claim) });
const inventory = (revision, windows, releases = []) => ({ revision, windows, releases: releases.map(claim) });
const sameLocalRefs = inventory(1, [localWindow('1', '2', '3'), localWindow('4', '5')]);
const announce = async (display, value) => expect(await display.peer.ask('announce', value), 'assign').windows;
const confirm = async (display, revision) => expect(await display.peer.ask('confirm', { revision }), 'confirmed');
const list = async agent => expect(await agent.ask('list'), 'directory');

async function assertDirectoryUnchanged(agent, previous) {
  const current = await list(agent);
  assert.equal(current.fleetId, previous.fleetId);
  assert.equal(current.revision, previous.revision);
  assert.deepEqual(current.windows, previous.windows);
}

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
    peer.onDispatch = async message => {
      const { id, controllerId, requestId } = message;
      const key = JSON.stringify([controllerId, requestId]);
      assert(['invoke', 'status'].includes(message.type));
      if (message.type === 'invoke' && !records.has(key)) {
        if (message.args.file) {
          const bytes = await peer.take(message.args.file);
          assert.deepEqual(bytes, largePayload);
        }
        observed.push(message);
        records.set(key, message.action === 'capture'
          ? { state: 'displayed', width: 1, height: 1, entryId: requestId }
          : { state: 'committed', entryId: requestId });
      }
      if (!hold(message)) {
        const result = records.get(key) ?? { state: 'not_committed' };
        if (result.state === 'displayed') {
          peer.send({ id, type: 'result', controllerId, requestId, ...result, png: peer.offer(largePayload) });
        } else {
          peer.send({ id, type: 'result', controllerId, requestId, ...result });
        }
      }
    };
  }
  attach(display.peer);
  return { observed, attach };
}

async function until(predicate) {
  while (!await predicate()) await delay(10);
}

// Fails instead of waiting forever when an expected service event never comes.
async function within(seconds, failure, predicate) {
  const deadline = Date.now() + seconds * 1000;
  while (!await predicate()) {
    assert(Date.now() < deadline, failure);
    await delay(10);
  }
}

async function atPrecommit(run) {
  await until(() => {
    assert.equal(run.child.exitCode, null, 'Service exited before the precommit gate');
    assert.equal(run.child.signalCode, null, 'Service stopped before the precommit gate');
    return traces.some(event => event.run === run.run && event.type === 'beforeStoreCommit');
  });
}

// Startup and primary reconnection log the one recovery decision they took.
function decisions(run) {
  return traces.filter(event => event.run === run.run && event.type === 'storeReconciled').map(event => event.decision);
}

async function readWitness() {
  const witness = new Client({ connectionString: WITNESS_DATABASE_URL });
  await witness.connect();
  try {
    const { rows } = await witness.query('SELECT fleet_id, accepted_head, prepared_head FROM outbound_fleet_witness');
    assert.equal(rows.length, 1);
    return rows[0];
  } finally {
    await witness.end();
  }
}

async function copyDatabase(source, destination) {
  const dump = spawn('pg_dump', ['--no-owner', '--no-privileges', '--dbname', source],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const restore = spawn('psql', ['-X', '--set', 'ON_ERROR_STOP=1', '--dbname', destination],
    { stdio: ['pipe', 'ignore', 'inherit'] });
  dump.stdout.pipe(restore.stdin);
  const results = await Promise.all([once(dump, 'exit'), once(restore, 'exit')]);
  assert.deepEqual(results, [[0, null], [0, null]]);
}

const largePayload = Buffer.alloc(4 * 1024 * 1024, 0x53);
const build = {
  version: process.env.SURF_ACE_BUILD_VERSION,
  commit: process.env.SURF_ACE_BUILD_COMMIT,
  platform: process.platform,
};
const capabilities = {
  actions: ['show', 'open', 'split', 'close', 'inspect', 'capture'],
  contentKinds: ['url', 'pdf'], notes: ['store-v1'], annotations: ['append', 'consume'], binaryParts: true,
};
const db = new Client({ connectionString: DATABASE_URL, application_name: 'demo-exercise' });
try {
  db.on('error', () => {});
  await db.connect();
  const boot = launch(DATABASE_URL, WITNESS_DATABASE_URL, 'bootstrap');
  await atPrecommit(boot);
  const bootstrapWitness = await readWitness();
  assert.equal(bootstrapWitness.accepted_head, null);
  assert(bootstrapWitness.prepared_head);
  assert.equal((await db.query('SELECT id FROM outbound_fleet')).rowCount, 0);
  boot.child.kill('SIGKILL');
  assert.deepEqual(await boot.exited, [null, 'SIGKILL']);
  assert(!traces.some(event => event.run === boot.run && event.type === 'listening'));

  const first = await launch(DATABASE_URL, WITNESS_DATABASE_URL).ready;
  assert.notEqual(first.fleetId, bootstrapWitness.fleet_id);
  assert.deepEqual(decisions(first), ['discard_first_preparation']);
  const restartedBootstrap = await readWitness();
  assert.equal(restartedBootstrap.fleet_id, first.fleetId);
  assert(restartedBootstrap.accepted_head);
  assert.equal(restartedBootstrap.prepared_head, null);
  console.log(JSON.stringify({ type: 'precommitBootstrapRecovered', listeningBeforeCrash: false }));
  const contender = launch(DATABASE_URL, WITNESS_DATABASE_URL);
  assert.deepEqual(await contender.exited, [1, null]);
  assert(!traces.some(event => event.run === contender.run && event.type === 'listening'));
  assert(traces.some(event => event.run === contender.run && event.message.includes('active fleet writer')));

  const [a, b, c, reader] = await Promise.all([
    display(first), display(first), display(first), agent(first, 'reader'),
  ]);
  assert.equal(new Set([a, b, c].map(display => display.welcome.installationId)).size, 3);
  await copyDatabase(DATABASE_URL, STALE_DATABASE_URL);
  const copy = launch(STALE_DATABASE_URL, WITNESS_DATABASE_URL);
  assert.deepEqual(await copy.exited, [1, null]);
  assert(!traces.some(event => event.run === copy.run && event.type === 'listening'));
  assert(traces.some(event => event.run === copy.run && event.message?.includes('witness already has an active')));
  const [aNames, bNames, cNames] = await Promise.all([a, b, c].map(display => announce(display, sameLocalRefs)));
  assertUnique([...aNames, ...bNames, ...cNames]);
  assert.deepEqual((await list(reader)).windows, []);
  await Promise.all([a, b].map(display => confirm(display, 1)));
  const initial = await list(reader);
  assert.equal(initial.windows.length, 4);
  assert.deepEqual((await list(reader)).windows, initial.windows);
  const drawing = await display(first);
  const retiredDrawing = inventory(1, [], ['1', '2']);
  const retirement = expect(await drawing.peer.ask('announce', retiredDrawing), 'assign');
  assert.deepEqual(retirement.released, [{ ref: '1' }, { ref: '2' }]);
  assert.deepEqual(retirement.windows, []);
  await confirm(drawing, 1);
  const persistedRelease = await db.query(
    'SELECT object_id, window_label, pane_label, retired FROM outbound_objects WHERE installation_id = $1 ORDER BY ref',
    [drawing.welcome.installationId],
  );
  const tombstone = { object_id: null, window_label: null, pane_label: null, retired: true };
  assert.deepEqual(persistedRelease.rows, [tombstone, tombstone]);
  assert.deepEqual((await list(reader)).windows, initial.windows);
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63507048f80f00030401c0802870da0000000049454e44ae426082', 'hex',
  );
  const frame = {
    sourceEpoch: '0123456789abcdef0123456789abcdef', sourceSequence: '1',
    sourceEventId: 'offline-drawing', entryId: 'entry-before-close', kind: 'frame_commit',
    source: { windowRef: '1', paneRef: '2', windowAssignment: null, paneAssignment: null },
    frame: {
      frameId: 'offline-frame', contextKey: 'offline-context', openedAt: 1797200000000, updatedAt: 1797200000001,
      viewport: { x: 0, y: 0, width: 1, height: 1, scale: 1, scrollOffset: { x: 0, y: 0 } },
      strokes: [{
        strokeId: 'stroke', points: [{ x: 0.25, y: 0.5, pressure: 0.6 }],
        bbox: { x: 0.25, y: 0.5, width: 0, height: 0 }, startedAt: 1797200000000, endedAt: 1797200000001,
      }],
    },
  };
  const append = (peer, savedFrame = frame) => {
    const image = { ...peer.offer(png), mediaType: 'image/png' };
    return peer.ask('annotation.append', { record: { ...savedFrame, frame: { ...savedFrame.frame, image } } });
  };
  const legacyId = legacyNoteId(drawing.welcome.installationId, frame.sourceEpoch, frame.sourceEventId);
  const legacyWaiter = await agent(first, 'legacy-notes-before-append');
  const legacyChanged = await watchLegacyNote({ peer: legacyWaiter, expect, db, noteId: legacyId });
  let droppedReceipt;
  drawing.peer.ignore = message => {
    if (message.type !== 'annotation.appended') return false;
    droppedReceipt = message;
    return true;
  };
  const lostAppend = assert.rejects(append(drawing.peer), /Transport closed/);
  await until(() => droppedReceipt !== undefined);
  drawing.peer.socket.terminate();
  await lostAppend;
  assert.equal(droppedReceipt.duplicate, false);
  const preserved = await legacyChanged();
  assert.deepEqual(preserved.revisions[0].legacy.record.frame.strokes, frame.frame.strokes);
  const legacyImage = expect(await legacyWaiter.ask('notes.asset.get', {
    asset: preserved.revisions[0].legacy.cleanImage,
  }), 'notes.asset');
  assert.deepEqual(await legacyWaiter.take(legacyImage.asset), png);
  console.log(JSON.stringify({ type: 'concurrentJoinVerified', installations: 3, reservedWindows: 6, publishedWindows: 4 }));

  // Block a new allocation before commit. Agent hello, list and forwarding
  // should still work while the fleet store has a transaction waiting.
  await db.query('BEGIN; LOCK TABLE outbound_objects IN ACCESS EXCLUSIVE MODE');
  const aNext = inventory(2, [...sameLocalRefs.windows, localWindow('6', '7')]);
  const uncommitted = a.peer.ask('announce', aNext);
  const allocationLost = assert.rejects(uncommitted, /Transport closed/);
  await until(async () => {
    await db.query('SELECT pg_stat_clear_snapshot()');
    const blocked = await db.query(`SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND wait_event_type = 'Lock' AND query LIKE '%FROM outbound_objects WHERE installation_id%'`);
    return blocked.rowCount > 0;
  });
  const alpha = receipts(a, message => message.type === 'invoke' && message.requestId === 'restart');
  const beta = receipts(b);
  const respondAlpha = a.peer.onDispatch;
  let stalled;
  const stagingFailure = { state: 'failed', code: 'staging_failed', message: 'The display could not stage the upload', stage: 'save' };
  a.peer.onDispatch = message => {
    if (message.requestId === 'failed-before-file-credit') {
      assert(['invoke', 'status'].includes(message.type));
      a.peer.send({
        id: message.id, type: 'result', controllerId: message.controllerId, requestId: message.requestId,
        ...stagingFailure,
      });
      return;
    }
    if (message.type === 'invoke' && message.requestId === 'stalled-write') {
      stalled = message;
    } else {
      respondAlpha(message);
    }
  };
  const aTarget = destination(first.fleetId, a.welcome.installationId, aNames[0]);
  const bTarget = destination(first.fleetId, b.welcome.installationId, bNames[0]);
  const [one, two, bulk] = await Promise.all([agent(first, 'one'), agent(first, 'two'), agent(first, 'bulk')]);
  assert.equal((await list(two)).windows.length, 4);
  const invoke = (peer, controllerId, requestId, target, action, args = {}) =>
    peer.ask('invoke', { controllerId, requestId, target, action, args });
  const captureStarted = performance.now();
  const capture = expect(await invoke(bulk, 'bulk', 'large-capture', bTarget, 'capture'), 'result');
  let permitCapture;
  const download = bulk.take(capture.png, grant => { permitCapture = grant; });
  const controlStarted = performance.now();
  const sourceBlob = one.offer(largePayload);
  const [show, inspect] = await Promise.all([
    invoke(one, 'one', 'large-upload', aTarget, 'show', { kind: 'pdf', file: sourceBlob }),
    invoke(two, 'two', 'small-control', aTarget, 'inspect'),
  ]);
  assert.equal(expect(show, 'result').state, 'pending');
  assert.equal(expect(inspect, 'result').state, 'committed');
  await until(() => alpha.observed.some(message => message.requestId === 'large-upload'));
  assert.notEqual(alpha.observed.find(message => message.requestId === 'large-upload').args.file.transferId, sourceBlob.transferId);
  assert.equal(expect(await invoke(bulk, 'bulk', 'capture-owner-control', bTarget, 'inspect'), 'result').state, 'committed');
  const controlMs = performance.now() - controlStarted;
  permitCapture();
  assert.deepEqual(await download, largePayload);
  console.log(JSON.stringify({ type: 'transferVerified', bytes: largePayload.length, controlMs, captureMs: performance.now() - captureStarted }));

  const status = (peer, requestId, target) => peer.ask('status', { controllerId: 'one', requestId, target });
  let earlyAbort;
  const rejectedFile = one.offer(largePayload, {
    onAbort: message => { earlyAbort = message; },
    onCredit: () => assert.fail('Display failed before granting upload credit'),
  });
  const rejected = expect(await invoke(one, 'one', 'failed-before-file-credit', aTarget, 'show',
    { kind: 'pdf', file: rejectedFile }), 'result');
  assert.equal(rejected.state, 'pending');
  await until(() => earlyAbort !== undefined);
  assert.equal(earlyAbort.transferId, rejectedFile.transferId);
  assert.equal(earlyAbort.code, stagingFailure.code);
  assert.equal(earlyAbort.message, stagingFailure.message);
  const staged = expect(await status(one, 'failed-before-file-credit', aTarget), 'result');
  for (const [field, value] of Object.entries(stagingFailure)) assert.equal(staged[field], value);
  console.log(JSON.stringify({ type: 'failureBeforeUploadCreditVerified', originalHopAborted: true, status: staged.state }));
  const handoff = expect(await invoke(one, 'one', 'stalled-write', aTarget, 'show', { kind: 'url', url: 'https://example.com' }), 'result');
  assert.equal(handoff.state, 'pending');
  assert.equal(handoff.requestId, 'stalled-write');
  assert.equal(handoff.controllerId, 'one');
  await until(() => stalled !== undefined);
  one.socket.close();
  await one.closed;
  const resumed = await agent(first, 'one');
  assert.equal(expect(await status(resumed, 'stalled-write', aTarget), 'result').state, 'pending');
  const inFlightConflict = await invoke(resumed, 'one', 'stalled-write', aTarget, 'show',
    { kind: 'url', url: 'https://example.com/different' });
  assert.equal(expect(inFlightConflict, 'error').code, 'request_conflict');
  assert(!alpha.observed.some(message => message.requestId === 'stalled-write'));
  respondAlpha(stalled);
  await until(async () => {
    const receipt = expect(await status(resumed, 'stalled-write', aTarget), 'result');
    assert(['pending', 'committed'].includes(receipt.state));
    return receipt.state === 'committed';
  });
  assert.equal(alpha.observed.filter(message => message.requestId === 'stalled-write').length, 1);
  console.log(JSON.stringify({ type: 'stalledWriteVerified', initial: 'pending', afterCallerExit: 'pending', conflictRefused: true, final: 'committed' }));

  assert.equal(expect(await invoke(resumed, 'one', 'restart', aTarget, 'show',
    { kind: 'url', url: 'https://example.com' }), 'result').state, 'pending');
  await until(() => alpha.observed.some(message => message.requestId === 'restart'));
  first.child.kill('SIGKILL');
  await Promise.all([first.exited, allocationLost]);
  await db.query('ROLLBACK');
  const saved = await db.query('SELECT inventory FROM outbound_installations WHERE id = $1', [a.welcome.installationId]);
  assert.equal(saved.rows[0].inventory.revision, 1);
  console.log(JSON.stringify({ type: 'interruptionVerified', lostBeforeCommit: 1, forwardedDuringLock: 4, payloadBytes: largePayload.length }));

  // The stale backup is a real dump from before the claims. The legitimate
  // writer is gone, so the refusal must come from the independent head check.
  const stale = launch(STALE_DATABASE_URL, WITNESS_DATABASE_URL);
  assert.deepEqual(await stale.exited, [1, null]);
  assert(!traces.some(event => event.run === stale.run && event.type === 'listening'));
  assert(traces.some(event => event.run === stale.run && event.message?.includes('does not match the durable witness')));
  console.log(JSON.stringify({ type: 'staleRestoreRefused', writerWasStopped: true }));

  // Restart restores both confirmed and unconfirmed durable allocations.
  const second = await launch(DATABASE_URL, WITNESS_DATABASE_URL).ready;
  assert.equal(second.fleetId, first.fleetId);
  const [aAgain, cAgain, observer, drawingAgain] = await Promise.all([
    display(second, a.welcome), display(second, c.welcome), agent(second, 'one'), display(second, drawing.welcome),
  ]);
  await announce(drawingAgain, retiredDrawing);
  await confirm(drawingAgain, 1);
  const beforeReplay = expect(await observer.ask('notes.changes', { after: '0' }), 'notes.changed');
  const beforeLegacy = expect(await observer.ask('notes.get', { noteId: legacyId }), 'notes.got');
  const replay = expect(await append(drawingAgain.peer), 'annotation.appended');
  assert(replay.duplicate);
  const afterReplay = expect(await observer.ask('notes.changes', { after: beforeReplay.sequence }), 'notes.changed');
  assert.equal(afterReplay.sequence, beforeReplay.sequence);
  assert.deepEqual(expect(await observer.ask('notes.get', { noteId: legacyId }), 'notes.got').revisions,
    beforeLegacy.revisions);
  for (const field of ['cursor', 'sourceId', 'committedAt']) assert.deepEqual(replay[field], droppedReceipt[field]);
  const changedReplay = await append(drawingAgain.peer, { ...frame, entryId: 'changed-replay' });
  assert.equal(expect(changedReplay, 'error').code, 'annotation_source_event_conflict');

  async function readDrawing(service, consumerId, action, holdCompletion) {
    const peer = await agent(service, consumerId);
    let seen;
    peer.onDispatch = async event => {
      expect(event, 'annotation.record');
      assert.equal(event.consumerId, consumerId);
      assert.deepEqual(event.record.source, { sourceId: replay.sourceId, windowId: null, paneId: null });
      assert.deepEqual(await peer.take(event.record.frame.image, undefined, holdCompletion), png);
      seen = event.cursor;
    };
    const reading = expect(await peer.ask(action, { consumerId }), 'annotation.watching');
    return { peer, reading, received: () => seen };
  }
  let finishDelivery;
  const [annotationA, annotationB, annotationC] = await Promise.all([
    readDrawing(second, 'reader-a', 'annotation.watch', complete => { finishDelivery = complete; }),
    readDrawing(second, 'reader-b', 'annotation.watch'),
    readDrawing(second, 'reader-c', 'annotation.watch'),
  ]);
  await until(() => annotationA.received() && annotationB.received() && annotationC.received());
  const ackClient = await agent(second, 'cross-socket-ack');
  const acknowledge = (consumerId, subscription) => ackClient.ask('annotation.ack', {
    consumerId, leaseId: subscription.reading.leaseId, throughCursor: subscription.received(),
  });
  let acknowledged = false;
  const inFlightAck = acknowledge('reader-a', annotationA).then(response => {
    acknowledged = true;
    return expect(response, 'annotation.acked');
  });
  // The list response on the ACK socket proves the prior ACK reached the
  // service while the reader's final binary completion remained withheld.
  await list(ackClient);
  assert.equal(acknowledged, false);
  finishDelivery();
  assert.deepEqual((await inFlightAck).ackCursor, replay.cursor);

  annotationC.peer.socket.close();
  await annotationC.peer.closed;
  await until(async () => {
    const { rows } = await db.query('SELECT lease_connected FROM annotation_consumers WHERE consumer_id=$1', ['reader-c']);
    return rows[0]?.lease_connected === false;
  });
  assert.deepEqual(expect(await acknowledge('reader-c', annotationC), 'annotation.acked').ackCursor, replay.cursor);
  console.log(JSON.stringify({
    type: 'annotationReplayVerified', duplicate: true, cursor: replay.cursor,
    historicalSource: true, releasedReservation: false, changedReplayRejected: true,
    ackWaitedForTransfer: true, disconnectedLeaseAcknowledged: true,
  }));
  const offline = await list(observer);
  assert(offline.windows.every(window => !window.online));
  assert.equal(expect(await invoke(observer, 'one', 'offline', bTarget, 'inspect'), 'error').code, 'offline');
  assert.deepEqual(await announce(aAgain, sameLocalRefs), aNames);
  assert.deepEqual(await announce(cAgain, sameLocalRefs), cNames);
  await Promise.all([confirm(aAgain, 1), confirm(cAgain, 1)]);
  alpha.attach(aAgain.peer);
  assert.equal(expect(await status(observer, 'restart', aTarget), 'result').state, 'committed');
  assert.equal(alpha.observed.filter(message => message.requestId === 'restart').length, 1);

  // The replacement joins while the preceding socket is still live.
  const preReplacement = await list(observer);
  const revisionLock = new Client({ connectionString: WITNESS_DATABASE_URL });
  await revisionLock.connect();
  let incoming;
  try {
    await revisionLock.query('BEGIN; LOCK TABLE outbound_fleet_witness IN SHARE MODE');
    incoming = display(second, a.welcome);
    await until(async () => {
      await revisionLock.query('SELECT pg_stat_clear_snapshot()');
      const blocked = await revisionLock.query(`SELECT 1 FROM pg_stat_activity
        WHERE application_name = $1 AND wait_event_type = 'Lock'
        AND query LIKE 'UPDATE outbound_fleet_witness SET directory_revision%'`,
        [second.applicationName + '-witness']);
      return blocked.rowCount > 0;
    });
    const visible = await list(observer);
    assert.equal(visible.revision, preReplacement.revision);
    assert.deepEqual(visible.windows, preReplacement.windows);
    assert.equal(expect(await status(observer, 'restart', aTarget), 'result').state, 'committed');
  } finally {
    await revisionLock.query('ROLLBACK');
    await revisionLock.end();
  }
  const successor = await incoming;
  const afterWelcome = await list(observer);
  assert(afterWelcome.revision > preReplacement.revision);
  assert(afterWelcome.windows.filter(window => window.installationId === a.welcome.installationId)
    .every(window => !window.online));
  await aAgain.peer.closed;
  console.log(JSON.stringify({ type: 'directoryRevisionVerified', priorRouteDuringWitnessWait: true, coherentReplacement: true }));
  assert.deepEqual(await announce(successor, sameLocalRefs), aNames);
  await confirm(successor, 1);
  alpha.attach(successor.peer);
  assert.equal(expect(await invoke(observer, 'one', 'successor', aTarget, 'inspect'), 'result').state, 'committed');

  // Retire an entire window and its children, then reuse its names from a
  // different installation. Repeat the old release after the new claim.
  const releasedWindow = aNames[0];
  const retainedTarget = destination(second.fleetId, successor.welcome.installationId, aNames[1]);
  const retainedRequest = 'content-before-client-rollback';
  assert.equal(expect(await invoke(observer, 'one', retainedRequest, retainedTarget, 'show',
    { kind: 'url', url: 'https://example.com/retained' }), 'result').state, 'pending');
  await until(() => alpha.observed.some(message => message.requestId === retainedRequest));
  const aRemainder = sameLocalRefs.windows.slice(1);
  const afterClose = inventory(2, aRemainder, [releasedWindow.ref]);
  assert.deepEqual(await announce(successor, afterClose), aNames.slice(1));
  await confirm(successor, 2);
  const bAgain = await display(second, b.welcome);
  const bNext = inventory(2, [...sameLocalRefs.windows, localWindow('8', '9')]);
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
  const other = await launch(SECOND_DATABASE_URL, SECOND_WITNESS_DATABASE_URL).ready;
  assert.notEqual(other.fleetId, second.fleetId);
  const wrongFleet = await new Peer(other.port).open();
  const mismatch = await wrongFleet.ask('hello', {
    role: 'display', fleetId: a.welcome.fleetId, installationId: a.welcome.installationId, build, capabilities,
  });
  assert.equal(expect(mismatch, 'error').code, 'fleet_mismatch');
  assert.equal(mismatch.details.fleetId, other.fleetId);
  const newDisplay = await display(other);
  assert.equal(newDisplay.welcome.installationId, '1');
  const otherNames = await announce(newDisplay, sameLocalRefs);
  assert.equal(otherNames[0].windowLabel, 'a');
  assert.equal(otherNames[0].panes[0].paneLabel, 1);
  await confirm(newDisplay, 1);
  const otherAgent = await agent(other, 'one');
  assert.equal(expect(await invoke(otherAgent, 'one', 'other-fleet', aTarget, 'inspect'), 'error').code, 'fleet_mismatch');

  const witnessAdmin = new Client({ connectionString: WITNESS_DATABASE_URL });
  await witnessAdmin.connect();
  try {
    const writer = await witnessAdmin.query(
      `SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity
       WHERE datname = current_database() AND application_name = $1`, [second.applicationName + '-witness'],
    );
    assert.deepEqual(writer.rows, [{ stopped: true }]);
  } finally {
    await witnessAdmin.end();
  }
  await observer.closed;
  assert.deepEqual(await second.exited, [1, null]);
  const third = await launch(DATABASE_URL, WITNESS_DATABASE_URL).ready;
  const thirdReader = await agent(third, 'reader');
  const recovered = await list(thirdReader);
  assert.equal(recovered.fleetId, first.fleetId);
  const startupLeases = await db.query('SELECT lease_id, lease_connected FROM annotation_consumers ORDER BY consumer_id');
  assert(startupLeases.rows.length >= 3);
  assert(startupLeases.rows.every(row => row.lease_id === null && !row.lease_connected));
  const staleAck = await thirdReader.ask('annotation.ack', {
    consumerId: 'reader-a', leaseId: annotationA.reading.leaseId, throughCursor: replay.cursor,
  });
  assert.equal(expect(staleAck, 'error').code, 'annotation_consumer_lease_stale');
  const [resumedReaderA, resumedReaderB] = await Promise.all([
    readDrawing(third, 'reader-a', 'annotation.resume'),
    readDrawing(third, 'reader-b', 'annotation.resume'),
  ]);
  assert.deepEqual(resumedReaderA.reading.ackCursor, replay.cursor);
  assert.equal(resumedReaderB.reading.ackCursor, null);
  await until(() => resumedReaderB.received());
  assert.equal(resumedReaderA.received(), undefined);
  console.log(JSON.stringify({ type: 'annotationConsumersVerified', a: replay.cursor, b: null, startupFenced: true }));
  assert.deepEqual(recovered.windows, owners.windows.map(window => ({ ...window, online: false })));
  console.log(JSON.stringify({ type: 'witnessLossVerified', recoveredWindows: recovered.windows.length }));

  // An old display snapshot rejoins its original installation after the
  // service restarts. The newer accepted inventory included a final close.
  const restored = await display(third, a.welcome);
  assert.equal(restored.welcome.installationId, a.welcome.installationId);
  assert.equal(restored.welcome.highestRef, '5');
  const readAllocationRevision = async () => (await db.query('SELECT allocation_revision FROM outbound_fleet'))
    .rows[0].allocation_revision;
  const beforeRollback = await readAllocationRevision();
  const staleInventory = expect(await restored.peer.ask('announce', sameLocalRefs), 'error');
  assert.equal(staleInventory.code, 'stale_inventory');
  const recovery = { acceptedRevision: 3, highestRef: '5', retiredRefs: ['1', '2', '3'] };
  assert.deepEqual(staleInventory.details, recovery);
  const changedReplayOfInventory = expect(await restored.peer.ask('announce', {
    ...sameLocalRefs, revision: recovery.acceptedRevision,
  }), 'error');
  assert.equal(changedReplayOfInventory.code, 'invalid_inventory');
  assert.deepEqual(changedReplayOfInventory.details, recovery);
  const revision = recovery.acceptedRevision + 1;
  const retiredClaim = expect(await restored.peer.ask('announce', { ...sameLocalRefs, revision }), 'error');
  assert.equal(retiredClaim.code, 'retired_ref');
  assert.deepEqual(retiredClaim.details, { ...recovery, ref: releasedWindow.ref });
  await assertDirectoryUnchanged(thirdReader, recovered);
  assert.equal(await readAllocationRevision(), beforeRollback);

  const highestRef = BigInt(staleInventory.details.highestRef);
  const newRefs = [1n, 2n, 3n].map(offset => String(highestRef + offset));
  const repair = inventory(revision, [...aRemainder, localWindow(...newRefs)]);
  const mismatchedClaim = {
    ...repair.windows[0],
    assignment: { id: releasedWindow.windowId, generation: releasedWindow.windowGeneration },
  };
  const mistakenRepair = { ...repair, windows: [mismatchedClaim, repair.windows[1]] };
  const staleAssignment = expect(await restored.peer.ask('announce', mistakenRepair), 'error');
  assert.equal(staleAssignment.code, 'stale_assignment');
  assert.deepEqual(staleAssignment.details, { ref: mismatchedClaim.ref });
  const repaired = await announce(restored, repair);
  assert.deepEqual(repaired[0], aNames[1]);
  assert.equal(repaired[1].ref, newRefs[0]);
  assert.notEqual(repaired[1].windowId, releasedWindow.windowId);
  assert.deepEqual(repaired[1].panes.map(pane => pane.ref), newRefs.slice(1));
  assert(repaired[1].panes.every(pane => releasedWindow.panes.every(retired => pane.paneId !== retired.paneId)));
  await assertDirectoryUnchanged(thirdReader, recovered);
  await confirm(restored, revision);
  alpha.attach(restored.peer);
  const restoredAgent = await agent(third, 'one');
  const retainedReceipt = expect(await status(restoredAgent, retainedRequest, retainedTarget), 'result');
  assert.equal(retainedReceipt.entryId, retainedRequest);
  assert.equal(retainedReceipt.state, 'committed');
  const afterRepair = await list(restoredAgent);
  assertUnique(afterRepair.windows);
  assert(afterRepair.windows.some(window => window.windowId === repaired[1].windowId && window.online));
  assert(afterRepair.windows.some(window => window.windowId === reassigned.windowId));
  assert(!afterRepair.windows.some(window => window.windowId === releasedWindow.windowId));
  assert.equal(expect(await invoke(restoredAgent, 'one', 'retired-after-repair', aTarget, 'inspect'), 'error').code, 'stale_target');
  const afterRollback = await readAllocationRevision();
  assert.equal(BigInt(afterRollback), BigInt(beforeRollback) + 1n);
  assert.deepEqual(await announce(restored, repair), repaired);
  await confirm(restored, revision);
  assert.equal(await readAllocationRevision(), afterRollback);
  await assertDirectoryUnchanged(restoredAgent, afterRepair);
  console.log(JSON.stringify({
    type: 'clientRollbackRecovered', ...recovery, repairedRevision: revision, newRefs,
    liveAssignmentsPreserved: true, retainedReceipt: true, exactReplayAllocated: false,
  }));

  // Block witness acceptance after the primary commits, with the prepared
  // head durable in the separate database. Restart must finish that head.
  const cThird = await display(third, c.welcome);
  await announce(cThird, sameLocalRefs);
  await confirm(cThird, 1);
  const witness = new Client({ connectionString: WITNESS_DATABASE_URL });
  await witness.connect();
  const revisedC = inventory(2, sameLocalRefs.windows);
  try {
    await witness.query(`
      CREATE FUNCTION pause_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.prepared_head IS NOT NULL AND NEW.prepared_head IS NULL THEN
          PERFORM pg_advisory_xact_lock(1396786245, 2);
        END IF;
        RETURN NEW;
      END
      $$;
      CREATE TRIGGER pause_acceptance BEFORE UPDATE ON outbound_fleet_witness
        FOR EACH ROW EXECUTE FUNCTION pause_acceptance();
    `);
    await witness.query('BEGIN; SELECT pg_advisory_xact_lock(1396786245, 2)');
    const lost = assert.rejects(cThird.peer.ask('announce', revisedC), /Transport closed/);
    const witnessApplication = third.applicationName + '-witness';
    let blockedPid;
    await until(async () => {
      await witness.query('SELECT pg_stat_clear_snapshot()');
      const blocked = await witness.query(`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = $1
        AND wait_event = 'advisory' AND query LIKE '%SET accepted_head%'`, [witnessApplication]);
      blockedPid = blocked.rows[0]?.pid;
      return blockedPid !== undefined;
    });
    const pin = await witness.query('SELECT accepted_head, prepared_head FROM outbound_fleet_witness');
    const head = await db.query('SELECT continuity_head FROM outbound_fleet');
    assert.equal(pin.rows[0].prepared_head, head.rows[0].continuity_head);
    assert.notEqual(pin.rows[0].accepted_head, head.rows[0].continuity_head);
    third.child.kill('SIGKILL');
    await Promise.all([third.exited, lost]);
    const stopped = await witness.query('SELECT pg_terminate_backend($1) AS stopped', [blockedPid]);
    assert.deepEqual(stopped.rows, [{ stopped: true }]);
    await witness.query('ROLLBACK; DROP TRIGGER pause_acceptance ON outbound_fleet_witness; DROP FUNCTION pause_acceptance()');
  } finally {
    await witness.end();
  }
  const fourth = await launch(DATABASE_URL, WITNESS_DATABASE_URL, 'armed').ready;
  assert.deepEqual(decisions(fourth), ['accept_prepared']);
  const cFourth = await display(fourth, c.welcome);
  assert.deepEqual(await announce(cFourth, revisedC), cNames);
  await confirm(cFourth, 2);
  console.log(JSON.stringify({ type: 'preparedHeadRecovered', revision: 2, allocations: cNames.length }));

  // Release an existing window and claim a replacement in one inventory.
  // Kill after the witness prepare has committed but before the store commit.
  const arm = once(fourth.child, 'message');
  fourth.child.send('arm-before-commit');
  const [armed] = await arm;
  assert.equal(armed, 'armed-before-commit');
  const revisedWithRelease = inventory(3, [
    sameLocalRefs.windows[1],
    localWindow('10', '11'),
  ], ['1']);
  const retryNeeded = assert.rejects(cFourth.peer.ask('announce', revisedWithRelease), /Transport closed/);
  await atPrecommit(fourth);
  const interruptedWitness = await readWitness();
  const interruptedStore = await db.query('SELECT continuity_head FROM outbound_fleet');
  assert.equal(interruptedWitness.accepted_head, interruptedStore.rows[0].continuity_head);
  assert(interruptedWitness.prepared_head);
  assert.notEqual(interruptedWitness.prepared_head, interruptedWitness.accepted_head);
  const windowsBeforeCrash = traces.filter(event => event.run === fourth.run && event.type === 'allocationTrace').at(-1);
  fourth.child.kill('SIGKILL');
  const [abruptExit] = await Promise.all([fourth.exited, retryNeeded]);
  assert.deepEqual(abruptExit, [null, 'SIGKILL']);
  assert.equal(traces.filter(event => event.run === fourth.run && event.type === 'allocationTrace').at(-1), windowsBeforeCrash);

  const staleWhilePrepared = launch(STALE_DATABASE_URL, WITNESS_DATABASE_URL);
  assert.deepEqual(await staleWhilePrepared.exited, [1, null]);
  assert(!traces.some(event => event.run === staleWhilePrepared.run && event.type === 'listening'));
  assert(traces.some(event => event.run === staleWhilePrepared.run && event.message?.includes('does not match the durable witness')));
  assert.deepEqual(await readWitness(), interruptedWitness);

  const fifth = await launch(DATABASE_URL, WITNESS_DATABASE_URL, 'hold-recovery').ready;
  assert.equal(fifth.fleetId, first.fleetId);
  assert.deepEqual(decisions(fifth), ['drop_preparation']);
  const [cFifth, fifthReader] = await Promise.all([display(fifth, c.welcome), agent(fifth, 'reader')]);
  assert.equal(cFifth.welcome.installationId, c.welcome.installationId);
  const priorDirectory = await list(fifthReader);
  assert(priorDirectory.windows.some(window => window.windowId === cNames[0].windowId));
  assert.deepEqual(await announce(cFifth, revisedC), cNames);
  const reassignedC = await announce(cFifth, revisedWithRelease);
  assert.deepEqual(reassignedC[0], cNames[1]);
  assert.notEqual(reassignedC[1].windowId, cNames[0].windowId);
  assert.equal(reassignedC[1].windowLabel, cNames[0].windowLabel);
  assert.deepEqual(await announce(cFifth, revisedWithRelease), reassignedC);
  await confirm(cFifth, 3);
  const retriedDirectory = await list(fifthReader);
  assert(!retriedDirectory.windows.some(window => window.windowId === cNames[0].windowId));
  assert(retriedDirectory.windows.some(window => window.windowId === reassignedC[1].windowId && window.online));
  console.log(JSON.stringify({
    type: 'precommitAllocationRecovered', revision: 3, continuedFleet: true,
    incumbentPreserved: true, retryReplayed: true, staleWhilePreparedRefused: true,
  }));

  // Stop the allocation PostgreSQL process while the independent witness
  // and the display connection keep running.
  receipts(cFifth);
  const controller = await agent(fifth, 'outage-controller');
  const duringOutage = destination(fifth.fleetId, c.welcome.installationId, reassignedC[0]);
  await controlPrimary('stop');
  await until(() => traces.some(event => event.run === fifth.run && event.type === 'storeUnavailable'));
  const cached = await list(fifthReader);
  assert(cached.windows.some(window => window.windowId === duringOutage.windowId && window.online));
  assert.equal(expect(await invoke(controller, 'outage-controller', 'read-while-store-down', duringOutage, 'inspect'),
    'result').state, 'committed');
  const pong = once(cFifth.peer.socket, 'pong');
  cFifth.peer.socket.ping('still-joined');
  const [challenge] = await pong;
  assert.equal(challenge.toString(), 'still-joined');
  const offlineClaim = inventory(4, [...revisedWithRelease.windows, localWindow('12', '13')], ['1']);
  assert.equal(expect(await cFifth.peer.ask('announce', offlineClaim), 'error').code, 'service_unavailable');
  await controlPrimary('start');
  await until(() => traces.some(event => event.run === fifth.run && event.type === 'storeRecovered'));
  assert.deepEqual(decisions(fifth), ['drop_preparation', 'agreed']);
  const recoveredClaims = await announce(cFifth, offlineClaim);
  assert.equal(recoveredClaims.length, 3);
  await confirm(cFifth, 4);
  console.log(JSON.stringify({ type: 'primaryOutageVerified', routedWhileDown: true, resumedWithoutRejoin: true }));

  // The store commits an inventory change and the witness refuses to accept
  // it, while the service keeps running. These are the heads a crash between
  // the two steps leaves, so reconnection must take the decision restart
  // took above and resume from the committed head.
  const recoveries = () => traces.filter(event => event.run === fifth.run && event.type === 'storeRecovered').length;
  const witnessFault = new Client({ connectionString: WITNESS_DATABASE_URL });
  await witnessFault.connect();
  // The stopped primary ended the exercise's first store connection.
  const store = new Client({ connectionString: DATABASE_URL });
  await store.connect();
  const allocationRevision = async () => Number((await store.query('SELECT allocation_revision FROM outbound_fleet'))
    .rows[0].allocation_revision);
  const interruptAcceptance = async (sequence, hold) => witnessFault.query(`
    CREATE SEQUENCE ${sequence};
    CREATE FUNCTION interrupt_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE attempt bigint;
    BEGIN
      IF OLD.prepared_head IS NOT NULL AND NEW.prepared_head IS NULL THEN
        attempt := nextval('${sequence}');
        IF attempt = 1 THEN RAISE EXCEPTION 'exercise refused witness acceptance'; END IF;
        IF attempt = 2 AND ${hold} THEN PERFORM pg_advisory_xact_lock(1396786245, 3); END IF;
      END IF;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER interrupt_acceptance BEFORE UPDATE ON outbound_fleet_witness
      FOR EACH ROW EXECUTE FUNCTION interrupt_acceptance();
  `);
  const restoreAcceptance = () => witnessFault.query(
    'DROP TRIGGER interrupt_acceptance ON outbound_fleet_witness; DROP FUNCTION interrupt_acceptance()');
  const assertHeadsAgree = async () => {
    const pin = await readWitness();
    const head = await store.query('SELECT continuity_head FROM outbound_fleet');
    assert.equal(pin.accepted_head, head.rows[0].continuity_head);
    assert.equal(pin.prepared_head, null);
  };
  const committedClaim = inventory(5, [...offlineClaim.windows, localWindow('14', '15')], ['1']);
  const queuedClaim = inventory(6, [...committedClaim.windows, localWindow('20', '21')], ['1']);
  const heldClaim = inventory(7, [...queuedClaim.windows, localWindow('16', '17')], ['1']);
  const claimDuringRecovery = inventory(8, [...heldClaim.windows, localWindow('18', '19')], ['1']);
  const acceptanceHeld = () => until(async () => {
    await witnessFault.query('SELECT pg_stat_clear_snapshot()');
    const blocked = await witnessFault.query(`SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = $1
      AND wait_event = 'advisory' AND query LIKE '%SET accepted_head%'`, [fifth.applicationName + '-witness']);
    return blocked.rows.length === 1;
  });
  try {
    // Reconnection's own acceptance is held, so a claim made meanwhile waits
    // for that attempt and succeeds once it does, without being resent.
    await interruptAcceptance('refused_acceptances', true);
    await witnessFault.query('BEGIN; SELECT pg_advisory_xact_lock(1396786245, 3)');
    const beforeRefusal = recoveries();
    const allocationBeforeRefusal = await allocationRevision();
    assert.equal(expect(await cFifth.peer.ask('announce', committedClaim), 'error').code, 'service_unavailable');
    await acceptanceHeld();
    const claimedDuringSuccessfulAttempt = cFifth.peer.ask('announce', queuedClaim);
    await witnessFault.query('ROLLBACK');
    const queuedNames = expect(await claimedDuringSuccessfulAttempt, 'assign').windows;
    assert.equal(queuedNames.length, 5);
    await until(() => recoveries() > beforeRefusal);
    await restoreAcceptance();
    assert.equal(decisions(fifth).at(-1), 'accept_prepared');
    await assertHeadsAgree();
    assert.equal(await allocationRevision(), allocationBeforeRefusal + 2);
    const committedNames = queuedNames.slice(0, 4);
    assert.deepEqual(await announce(cFifth, queuedClaim), queuedNames);
    assert.equal(await allocationRevision(), allocationBeforeRefusal + 2);
    await confirm(cFifth, 6);
    console.log(JSON.stringify({
      type: 'reconnectedPreparedHeadRecovered', decision: 'accept_prepared', sameAsRestart: true,
      queuedClaimSucceeded: true, replayAllocated: false,
    }));

    // The next refusal starts a recovery whose own acceptance waits. Losing
    // the reconnecting primary meanwhile fails that attempt and the claim
    // waiting on it. The next attempt installs a primary and its recovery is
    // held open; losing that new primary must start another recovery.
    await interruptAcceptance('held_acceptances', true);
    await witnessFault.query('BEGIN; SELECT pg_advisory_xact_lock(1396786245, 3)');
    const beforeHold = recoveries();
    assert.equal(expect(await cFifth.peer.ask('announce', heldClaim), 'error').code, 'service_unavailable');
    await acceptanceHeld();
    const claimedDuringAttempt = cFifth.peer.ask('announce', claimDuringRecovery);
    claimedDuringAttempt.catch(() => {});
    const cachedDuringRecovery = await list(fifthReader);
    assert(cachedDuringRecovery.windows.some(window => window.windowId === duringOutage.windowId && window.online));
    const terminateWriter = async () => (await store.query(
      `SELECT pg_terminate_backend(activity.pid) AS stopped FROM pg_stat_activity activity
       JOIN pg_locks writer ON writer.pid = activity.pid AND writer.locktype = 'advisory' AND writer.granted
         AND writer.classid = 1396786245 AND writer.objid = 1 AND writer.objsubid = 2
       WHERE activity.datname = current_database() AND activity.application_name = $1`, [fifth.applicationName])).rows;
    assert.deepEqual(await terminateWriter(), [{ stopped: true }]);
    const holdArmed = once(fifth.child, 'message');
    fifth.child.send('hold-next-recovery');
    assert.equal((await holdArmed)[0], 'holding-next-recovery');
    const decidedBeforeRelease = decisions(fifth).length;
    const heldOpen = () => traces.some(event => event.run === fifth.run && event.type === 'recoveryHeldOpen');
    await witnessFault.query('ROLLBACK');
    assert.equal(expect(await claimedDuringAttempt, 'error').code, 'service_unavailable');
    await until(heldOpen);
    assert.equal(decisions(fifth).length, decidedBeforeRelease + 1);
    assert.equal(decisions(fifth).at(-1), 'agreed');
    assert.deepEqual(await terminateWriter(), [{ stopped: true }]);
    await within(30, 'Losing the newly installed primary started no recovery',
      () => decisions(fifth).length > decidedBeforeRelease + 1);
    assert.equal(decisions(fifth).at(-1), 'agreed');
    await until(() => recoveries() >= beforeHold + 2 &&
      traces.some(event => event.run === fifth.run && event.type === 'recoveryReleased'));
    await restoreAcceptance();
    await assertHeadsAgree();
    const heldNames = await announce(cFifth, heldClaim);
    assert.deepEqual(heldNames.slice(0, 4), committedNames);
    assert.equal((await announce(cFifth, claimDuringRecovery)).length, 7);
    await confirm(cFifth, 8);
  } finally {
    await Promise.all([witnessFault.end(), store.end()]);
  }
  console.log(JSON.stringify({
    type: 'lossDuringRecoveryVerified', recovered: true, lossAfterInstallRecovered: true, routedWhileRecovering: true,
  }));

  const historicalAppend = expect(await append(cFifth.peer, {
    ...frame, sourceEventId: 'closed-after-unseen-claim', entryId: 'entry-before-unseen-claim',
  }), 'annotation.appended');
  const recoveredDb = new Client({ connectionString: DATABASE_URL });
  await recoveredDb.connect();
  try {
    const result = await recoveredDb.query(
      'SELECT window_id,pane_id FROM annotation_payloads WHERE fleet_id=$1 AND sequence=$2',
      [fifth.fleetId, historicalAppend.cursor.sequence],
    );
    assert.deepEqual(result.rows, [{ window_id: cNames[0].windowId, pane_id: cNames[0].panes[0].paneId }]);
  } finally {
    await recoveredDb.end();
  }
  // The Notes copy must retain the same historical IDs as the journal, even
  // when replay resolves against the display's later inventory.
  const historicalReader = await agent(fifth, 'legacy-notes-origin');
  const historicalId = legacyNoteId(cFifth.welcome.installationId, frame.sourceEpoch, 'closed-after-unseen-claim');
  const historicalGet = async () => expect(await historicalReader.ask('notes.get', { noteId: historicalId }), 'notes.got');
  const historicalNote = await historicalGet();
  assert.equal(historicalNote.revisions[0].legacy.windowId, cNames[0].windowId);
  assert.equal(historicalNote.revisions[0].legacy.paneId, cNames[0].panes[0].paneId);
  const historicalRetry = expect(await append(cFifth.peer, {
    ...frame, sourceEventId: 'closed-after-unseen-claim', entryId: 'entry-before-unseen-claim',
  }), 'annotation.appended');
  assert.equal(historicalRetry.duplicate, true);
  for (const field of ['cursor', 'sourceId', 'committedAt']) {
    assert.deepEqual(historicalRetry[field], historicalAppend[field]);
  }
  assert.deepEqual((await historicalGet()).revisions, historicalNote.revisions);
  console.log(JSON.stringify({ type: 'annotationMissedAssignmentRecovered', preservedHistoricalIds: true }));

  // Seed the backlog before opening the reader. Only ACK credit can permit
  // delivery of the 33rd record. No append or reconnect follows the watch.
  const epoch = 'fedcba9876543210fedcba9876543210';
  const seeded = expect(await append(cFifth.peer, { ...frame, sourceEpoch: epoch, sourceEventId: 'backlog-frame' }),
    'annotation.appended');
  const gap = {
    kind: 'source_gap', sourceEpoch: epoch, sourceSequence: '2', sourceEventId: 'backlog-source-gap',
    source: { windowRef: '1', windowAssignment: null },
    lostFromSequence: '2', lostThroughSequence: '2', reason: 'source_record_rejected',
  };
  expect(await cFifth.peer.ask('annotation.append', { record: gap }), 'annotation.appended');
  for (let sequence = 3; sequence <= 33; sequence++) {
    expect(await cFifth.peer.ask('annotation.append', { record: {
      kind: 'live_delta', sourceEpoch: epoch, sourceSequence: String(sequence), sourceEventId: `backlog-delta-${sequence}`,
      source: frame.source, frameId: frame.frame.frameId, entryId: frame.entryId,
      viewport: frame.frame.viewport, strokes: frame.frame.strokes, sourceTimestamp: '2026-12-14T20:00:00Z',
    } }), 'annotation.appended');
  }
  const backlog = await agent(fifth, 'credit-reader');
  const observed = [];
  backlog.onDispatch = async message => {
    const event = expect(message, 'annotation.record');
    if (event.record.kind === 'frame_commit') {
      assert.deepEqual(await backlog.take(event.record.frame.image), png);
    }
    observed.push(event);
  };
  const creditLease = expect(await backlog.ask('annotation.watch', {
    consumerId: 'credit-reader', fromCursor: seeded.cursor,
  }), 'annotation.watching');
  await until(() => observed.length >= 32);
  await list(backlog);
  assert.equal(observed.length, 32);
  assert.equal(observed[0].record.kind, 'frame_commit');
  assert.equal(observed[1].record.kind, 'source_gap');
  assert.equal(observed[31].record.kind, 'live_delta');
  const creditAck = await agent(fifth, 'credit-ack');
  const released = expect(await creditAck.ask('annotation.ack', {
    consumerId: 'credit-reader', leaseId: creditLease.leaseId, throughCursor: observed[0].cursor,
  }), 'annotation.acked');
  assert.deepEqual(released.ackCursor, seeded.cursor);
  await until(() => observed.length >= 33);
  assert.deepEqual(observed.map(event => Number(event.record.sourceSequence)),
    Array.from({ length: 33 }, (_, index) => index + 1));
  console.log(JSON.stringify({ type: 'annotationBacklogCreditVerified', beforeAck: 32, afterAck: 33, appendedAfterWatch: 0 }));

  verifyTrace(first.fleetId);
  verifyTrace(other.fleetId);
  // specs/notes.md: durable Notes alongside the unchanged journal journey.
  await exerciseNotes({ service: fifth, display, agent, expect, db,
    legacy: { noteId: legacyNoteId(drawing.welcome.installationId, frame.sourceEpoch, frame.sourceEventId),
      welcome: drawing.welcome, frame, png },
    restart: async () => {
      fifth.child.kill('SIGTERM');
      await fifth.exited;
      return await launch(DATABASE_URL, WITNESS_DATABASE_URL).ready;
    },
  });
  const retentionService = await launch(process.env.RETENTION_DATABASE_URL, process.env.RETENTION_WITNESS_DATABASE_URL).ready;
  await exerciseDrawingRetention({ service: retentionService, display, agent, expect, until, frame, png,
    databaseURL: process.env.RETENTION_DATABASE_URL });
  console.log('Surf Ace service exercise passed');
} finally {
  for (const peer of peers) peer.socket.terminate();
  await Promise.all(services.filter(child => child.exitCode === null && child.signalCode === null).map(async child => {
    const exited = once(child, 'exit');
    child.kill(child.channel ? 'SIGKILL' : 'SIGTERM');
    await exited;
  }));
  await db.end();
}
