// Service protocol exercise. Uses synthetic displays and a dedicated empty test database.
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const badgeDirectory = process.env.SURF_ACE_PROOF_BADGE_DIR;
if (badgeDirectory) mkdirSync(badgeDirectory);

const [url, cliPath, cliState, ...extras] = process.argv.slice(2);
if (!url || Boolean(cliPath) !== Boolean(cliState) || extras.length) {
  console.error('Usage: node replay.mjs TEST_FLEET_WEBSOCKET_URL [CLI_PATH NEW_CLI_STATE]');
  process.exit(2);
}

const sockets = new Set();
const controllerId = randomUUID();
const execute = promisify(execFile);

async function cli(...args) {
  const execution = await execute(cliPath, ["--service", url, "--state-root", cliState, ...args]).catch((error) => {
    if (error.stdout) return error;
    throw error;
  });
  const result = JSON.parse(execution.stdout);
  console.log(JSON.stringify({ type: 'cli', args, result }));
  return result;
}

function trace(direction, peer, message) {
  console.log(JSON.stringify({ direction, peer, message }));
}

async function connect(label, hello, handle = () => assert.fail('Unexpected forwarded command')) {
  const socket = new WebSocket(url);
  sockets.add(socket);
  const pending = new Map();
  let enrollment;
  const record = (event) => {
    if (badgeDirectory && enrollment?.installationId) {
      const { installationId, fleetId, sessionId } = enrollment;
      appendFileSync(join(badgeDirectory, `display-${encodeURIComponent(installationId)}.jsonl`),
                     JSON.stringify({ installationId, fleetId, sessionId, ...event }) + '\n');
    }
  };
  socket.addEventListener('close', () => {
    for (const request of pending.values()) request.reject(new Error(`${label}: WebSocket closed`));
    pending.clear();
    sockets.delete(socket);
  });
  const send = (message) => {
    trace('sent', label, message);
    if (message.type === 'announce') record({ type: 'wireTrace', direction: 'sent', message });
    socket.send(JSON.stringify(message));
  };
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    trace('received', label, message);
    if (message.type === 'assign') record({ type: 'wireTrace', direction: 'received', message });
    const request = pending.get(message.id);
    if (request) {
      pending.delete(message.id);
      request.resolve(message);
    } else {
      handle(message, send);
    }
  });
  await once(socket, 'open');
  let exchange = 0;
  const request = (type, body = {}) => {
    const id = `exchange-${++exchange}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ v: 1, id, type, ...body });
    });
  };
  const welcome = await request('hello', {
    fleetId: null,
    build: { version: 'fixture', commit: 'fixture', platform: 'linux' },
    capabilities: { actions: hello.role === 'display' ? ['show'] : [], contentKinds: ['url'],
      annotations: [], binaryParts: true },
    ...hello,
  });
  assert.equal(welcome.type, 'welcome');
  enrollment = welcome;
  return {
    request,
    badge: (revision, windows) => record({ type: 'badgeTrace', revision, windows }),
    welcome,
    close: async () => {
      const closed = once(socket, 'close');
      socket.close();
      await closed;
    },
  };
}

const display = (label, welcome, onForward) =>
  connect(label, {
    role: 'display', installationId: welcome?.installationId ?? null,
    fleetId: welcome?.fleetId ?? null,
  }, onForward);

const inventory = (revision, refs, releases = []) => ({
  revision,
  windows: refs.map((ref) => ({ ref, assignment: null,
    panes: [{ ref: String(Number(ref) + 1), assignment: null }] })),
  releases: releases.map((ref) => ({ ref, assignment: null })),
});

async function assign(peer, board) {
  const response = await peer.request('announce', board);
  assert.equal(response.type, 'assign');
  assert.equal(response.revision, board.revision);
  peer.badge(board.revision, response.windows);
  return response.windows;
}

async function confirm(peer, revision) {
  const result = await peer.request('confirm', { revision });
  assert.equal(result.type, 'confirmed');
  assert.equal(result.revision, revision);
}

async function directory(agent) {
  const result = await agent.request('list');
  assert.equal(result.type, 'directory');
  return result;
}

async function awaitOffline(agent, identity) {
  let pause = 10;
  while (true) {
    const current = await directory(agent);
    const window = current.windows.find((candidate) => candidate.windowId === identity);
    assert.ok(window, 'disconnect unexpectedly released the reservation');
    if (!window.online) return window;
    await new Promise((resolve) => setTimeout(resolve, pause));
    pause = Math.min(pause * 2, 1000);
  }
}

async function settle(response, status) {
  const requestId = response.requestId;
  let pause = 10;
  while (['pending', 'unknown'].includes(response.state)) {
    assert.ok(requestId, 'handoff or interruption must have a request ID');
    response = await status(requestId);
    if (response.state === 'pending' || response.state === 'unknown') {
      await new Promise((resolve) => setTimeout(resolve, pause));
      pause = Math.min(pause * 2, 1000);
    }
  }
  return response;
}

try {
  const agent = await connect('agent', { role: 'agent', controllerId });
  const initial = await directory(agent);
  assert.deepEqual(initial.windows, [], 'use a dedicated empty test fleet');
  let old = await display('original display');
  const first = inventory(1, ['1']);
  const [before] = await assign(old, first);
  assert.equal((await directory(agent)).windows.length, 0, 'unconfirmed allocation became routable');

  // Drop the socket before confirming, then resend the exact committed inventory.
  const originalEnrollment = old.welcome;
  await old.close();
  let originalInvocations = 0;
  const received = [];
  const receipts = new Map();
  old = await display('original display rejoin', originalEnrollment, (request, send) => {
    const { id, controllerId, requestId } = request;
    const key = JSON.stringify([controllerId, requestId]);
    if (request.type === 'invoke') {
      assert.ok(!receipts.has(key), 'reconciliation resent the original edit');
      originalInvocations += 1;
      received.push(request);
      receipts.set(key, { state: 'committed', entryId: 'original-entry' });
    } else {
      assert.equal(request.type, 'status');
    }
    send({
      v: 1, id, type: 'result', controllerId, requestId,
      ...(receipts.get(key) ?? { state: 'not_committed' }),
    });
  });
  assert.equal(old.welcome.installationId, originalEnrollment.installationId);
  assert.deepEqual(await assign(old, first), [before]);
  assert.deepEqual(await assign(old, first), [before]);
  await confirm(old, 1);

  const target = {
    fleetId: initial.fleetId,
    installationId: old.welcome.installationId,
    windowId: before.windowId, windowGeneration: before.windowGeneration,
    paneId: before.panes[0].paneId, paneGeneration: before.panes[0].paneGeneration,
  };
  const command = {
    controllerId, requestId: randomUUID(), target, action: 'show',
    args: { kind: 'url', url: 'https://example.invalid/original' },
  };
  const receipt = await settle(await agent.request('invoke', command),
    (requestId) => agent.request('status', { controllerId, requestId, target }));
  assert.equal(receipt.entryId, 'original-entry');
  assert.equal(originalInvocations, 1);
  if (cliPath) {
    const listing = await cli('list');
    assert.equal(listing.windows[0].windowId, before.windowId);
    const address = `${before.windowLabel}${before.panes[0].paneLabel}`;
    const marker = 'https://example.invalid/real-cli';
    const shown = await settle(await cli('show', address, marker), (id) => cli('status', id));
    assert.equal(shown.entryId, 'original-entry');
    assert.equal(originalInvocations, 2);
    assert.deepEqual(received.at(-1).target, target);
    assert.equal(received.at(-1).args.url, marker);
  }

  await old.close();
  await awaitOffline(agent, before.windowId);
  const other = await display('second display');
  const [reserved] = await assign(other, first);
  assert.notEqual(reserved.windowId, before.windowId);
  assert.notEqual(reserved.panes[0].paneId, before.panes[0].paneId);
  assert.notEqual(reserved.windowLabel, before.windowLabel);
  assert.notEqual(reserved.panes[0].paneLabel, before.panes[0].paneLabel);
  await confirm(other, 1);

  old = await display('original display close', originalEnrollment);
  assert.deepEqual(await assign(old, first), [before]);
  await confirm(old, 1);
  const close = inventory(2, [], ['1', '2']);
  old.badge(2, []);
  assert.deepEqual(await assign(old, close), []);
  await confirm(old, 2);
  assert.equal((await old.request('announce', first)).code, 'stale_inventory');

  const replacement = await display('replacement display');
  const [after] = await assign(replacement, first);
  assert.equal(after.windowLabel, before.windowLabel);
  assert.equal(after.panes[0].paneLabel, before.panes[0].paneLabel);
  assert.notEqual(after.windowId, before.windowId);
  assert.notEqual(after.windowGeneration, before.windowGeneration);
  assert.notEqual(after.panes[0].paneId, before.panes[0].paneId);
  assert.notEqual(after.panes[0].paneGeneration, before.panes[0].paneGeneration);
  await confirm(replacement, 1);

  const retired = await agent.request('invoke', command);
  assert.equal(retired.type, 'error', 'stale command must not execute on the replacement');
  assert.deepEqual(await assign(old, close), []);
  await confirm(old, 2);
  const current = await directory(agent);
  assert.deepEqual(current.windows.map((window) => window.windowId).sort(),
                   [after.windowId, reserved.windowId].sort());
  console.log(JSON.stringify({
    type: 'protocolReplayComplete', original: before, offlineCompetitor: reserved, replacement: after,
    scope: 'service protocol with synthetic displays',
  }));
} finally {
  for (const socket of sockets) socket.close();
}
