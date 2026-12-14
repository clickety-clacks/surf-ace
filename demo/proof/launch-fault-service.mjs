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
  if (enrollment) {
    trace({ type: 'wireTrace', direction, ...enrollment, message });
  }
}

function hold(message) {
  trace({
    type: 'restartFault', boundary, controllerId: message.controllerId, requestId: message.requestId,
    ...(message.entryId ? { entryId: message.entryId, state: message.state } : {}),
  });
}

WebSocket.prototype.emit = function (event, data, binary) {
  if (event === 'message' && !binary) {
    const message = decode(data);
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
  const parts = fragments.get(this);
  if (options?.fin === false) {
    if (parts) parts.push(data);
    else fragments.set(this, [data]);
    return send.apply(this, arguments);
  }
  if (parts) fragments.delete(this);
  const message = decode(parts ? Buffer.concat([...parts, data]) : data);
  if (message?.type === 'welcome' && message.installationId) {
    enrollments.set(this, { fleetId: message.fleetId, installationId: message.installationId });
  }
  if (message?.type === 'assign') wire(this, 'sent', message);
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
