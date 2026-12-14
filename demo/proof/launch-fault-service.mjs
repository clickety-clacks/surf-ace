// Used by restart.py to run the built demo service with one interrupted show.
import { writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const [entry, boundary, marker] = process.argv.slice(2);
const service = pathToFileURL(entry);
if (boundary) {
  const WebSocket = createRequire(service)('ws');
  const send = WebSocket.prototype.send;
  let request;
  WebSocket.prototype.send = function (data, options) {
    // The URL show and its commit receipt each fit one wire message.
    let message;
    if (options?.fin !== false) {
      try {
        message = JSON.parse(data.toString());
      } catch {
        // The final frame of an unrelated fragmented message can be partial JSON.
      }
    }
    if (!request && message?.type === 'invoke' && message.action === 'show' &&
        message.args?.url === marker) {
      request = message;
      if (boundary === 'before-dispatch') {
        hold(request);
        return;
      }
    } else if (boundary === 'after-receipt' && request && message?.type === 'result' &&
               message.controllerId === request.controllerId && message.requestId === request.requestId &&
               ['committed', 'loaded', 'displayed'].includes(message.state) && message.entryId) {
      hold(message);
      return;
    }
    return send.apply(this, arguments);
  };

  // Leave the send completion pending while the driver observes the log and kills the process.
  function hold(message) {
    writeSync(process.stderr.fd, JSON.stringify({
      type: 'restartFault', boundary, controllerId: message.controllerId, requestId: message.requestId,
      ...(message.entryId ? { entryId: message.entryId, state: message.state } : {}),
    }) + '\n');
  }
}

await import(service.href);
