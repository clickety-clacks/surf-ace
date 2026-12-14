// Wire observations and one-shot command interruption for the isolated proof.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const [entry, boundary, marker] = process.argv.slice(2);
const service = pathToFileURL(entry);
const WebSocket = createRequire(service)('ws');
const emit = WebSocket.prototype.emit;
const send = WebSocket.prototype.send;
const enrollments = new WeakMap();
const fragments = new WeakMap();
let request;

function decode(data) {
  try {
    return JSON.parse(data.toString());
  } catch {
    // The last fragment of an unrelated large message may be partial JSON.
    return undefined;
  }
}

function trace(fields) {
  process.stderr.write(JSON.stringify(fields) + '\n');
}

function wire(socket, direction, message) {
  const enrollment = enrollments.get(socket);
  if (enrollment?.installationId) {
    trace({ type: 'wireTrace', direction, ...enrollment, message });
  }
}

function transferPart(socket, direction, data) {
  const session = enrollments.get(socket);
  if (!session || !(data instanceof Uint8Array) || data.byteLength < 24) return;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  trace({
    type: 'transferTrace', direction, ...session, phase: 'part',
    uuidHex: bytes.subarray(0, 16).toString('hex'), offset: bytes.readBigUInt64BE(16).toString(),
    payloadBytes: bytes.byteLength - 24,
  });
}

function control(socket, direction, message) {
  const session = enrollments.get(socket);
  if (!session || !message) return;
  if (message.type === 'transfer.ready' || message.type === 'transfer.complete' ||
      message.type === 'transfer.abort') {
    trace({ type: 'transferTrace', direction, ...session, phase: message.type, message });
  } else if (message.type === 'list' || message.type === 'directory' ||
             message.type === 'invoke' || message.type === 'status' || message.type === 'result') {
    trace({ type: 'controlTrace', direction, ...session, exchangeId: message.id,
            operation: message.type, action: message.action, requestId: message.requestId });
  }
}

function hold(message) {
  trace({
    type: 'restartFault', boundary, controllerId: message.controllerId, requestId: message.requestId,
    ...(message.entryId ? { entryId: message.entryId, state: message.state } : {}),
  });
}

WebSocket.prototype.emit = function (event, data, binary) {
  if (event === 'message' && binary) transferPart(this, 'received', data);
  if (event === 'message' && !binary) {
    const message = decode(data);
    control(this, 'received', message);
    if (message?.type === 'announce') {
      wire(this, 'received', { type: 'announce', id: message.id, revision: message.revision,
                              releases: message.releases });
    }
    if (boundary === 'after-receipt' && request && this === request.socket &&
        message?.type === 'result' && message.id === request.id &&
        message.controllerId === request.controllerId && message.requestId === request.requestId &&
        ['committed', 'loaded', 'displayed'].includes(message.state) && message.entryId) {
      // The real display response reached the service socket. Hold its delivery
      // to the service handler, regardless of whether the agent already got pending.
      hold(message);
      return true;
    }
  }
  return emit.apply(this, arguments);
};

WebSocket.prototype.send = function (data, options) {
  if (options?.binary ?? typeof data !== 'string') {
    transferPart(this, 'sent', data);
    return send.apply(this, arguments);
  }
  const parts = fragments.get(this);
  if (options?.fin === false) {
    if (parts) parts.push(data);
    else fragments.set(this, [data]);
    return send.apply(this, arguments);
  }
  if (parts) fragments.delete(this);
  const message = decode(parts ? Buffer.concat([...parts, data]) : data);
  if (message?.type === 'welcome') {
    enrollments.set(this, {
      fleetId: message.fleetId, sessionId: message.sessionId, installationId: message.installationId,
    });
  }
  if (message?.type === 'assign') wire(this, 'sent', message);
  control(this, 'sent', message);
  if (boundary && !request && message?.type === 'invoke' && message.action === 'show' &&
      message.args?.url === marker) {
    request = { ...message, socket: this };
    if (boundary === 'before-dispatch') {
      // Leave the queued send pending while the driver kills the service.
      hold(request);
      return;
    }
  }
  return send.apply(this, arguments);
};

await import(service.href);
