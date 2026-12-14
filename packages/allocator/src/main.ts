import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { journalTransport } from './outbound-journal.js';
import { startFleetService } from './outbound-server.js';
import { ContinuityError } from './outbound-witness.js';
import { record, text, type Build, type Fields } from './outbound-wire.js';

function log(event: Fields): void {
  if (event.type === 'serviceError') process.exitCode = 1;
  process.stderr.write(JSON.stringify(event) + '\n');
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before starting Surf Ace`);
  return value;
}

async function buildIdentity(): Promise<Build> {
  try {
    const value = record(JSON.parse(await readFile(new URL('../build.json', import.meta.url), 'utf8')));
    return { version: text(value.version), commit: text(value.commit), platform: process.platform };
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
    return {
      version: required('SURF_ACE_BUILD_VERSION'),
      commit: required('SURF_ACE_BUILD_COMMIT'),
      platform: process.platform,
    };
  }
}

const stop = new AbortController();
let service: Awaited<ReturnType<typeof startFleetService>> | undefined;
async function shutdown(): Promise<void> {
  stop.abort();
  await service?.close();
}
process.once('SIGTERM', () => { void shutdown(); });
process.once('SIGINT', () => { void shutdown(); });

try {
  const databaseURL = required('DATABASE_URL');
  const witnessURL = required('WITNESS_DATABASE_URL');
  const build = await buildIdentity();
  const journalSchema = await readFile(new URL('../sql/annotation-journal.sql', import.meta.url), 'utf8');
  let backoff = 250;
  while (!stop.signal.aborted) {
    try {
      service = await startFleetService({
        databaseURL, witnessURL, build, journalSchema, log,
        host: process.env.HOST ?? '0.0.0.0',
        port: Number(process.env.PORT ?? 8787),
        journal: (store, transfers) => journalTransport(store, transfers, log),
      });
      if (stop.signal.aborted) await service.close();
      break;
    } catch (error) {
      if (error instanceof ContinuityError) throw error;
      const code = (error as { code?: string }).code;
      if (!code || !['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', '57P01', '57P03'].includes(code)) throw error;
      log({ type: 'storeUnavailable', message: (error as Error).message });
      await delay(Math.random() * backoff, undefined, { signal: stop.signal }).catch(() => {});
      backoff = Math.min(backoff * 2, 10_000);
    }
  }
} catch (error) {
  log({ type: 'serviceError', message: error instanceof Error ? error.message : String(error) });
}
