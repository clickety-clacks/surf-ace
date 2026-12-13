// End-to-end desktop endpoint registration against a temporary real registry.
// Run after the Electron build with tsx; SURF_ACE_TEST_CLI selects the CLI binary.
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { tmpdir, networkInterfaces } from "node:os";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { execFile as execFileCallback, spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { AllocatorServer, PostgresCustodyAdapter, type PostgresCustodyConfig } from "../../allocator/src/index.js";
const require = createRequire(import.meta.url);
const { Client } = createRequire(new URL("../../allocator/package.json", import.meta.url))("pg");
const execFile = promisify(execFileCallback);
const postgresBin = process.env.SURF_ACE_TEST_POSTGRES_BIN ?? (process.platform === "darwin"
  ? "/opt/homebrew/opt/postgresql@16/bin" : "/usr/lib/postgresql/16/bin");
type TestCluster = { adminUrl: string; config: PostgresCustodyConfig; recoveryUrl: string; root: string; writerUrl: string; stop: () => Promise<void> };
async function startCluster(): Promise<TestCluster> {
  const root = await mkdtemp(join(process.cwd(), ".allocator-pg-"));
  const primaryData = join(root, "primary");
  const witnessData = join(root, "witness");
  const primaryPort = await freePort();
  const witnessPort = await freePort();
  const primaryLog = join(root, "primary.log");
  const witnessLog = join(root, "witness.log");
  await run("initdb", ["-D", primaryData, "--auth=trust", "--username=postgres", "--no-instructions"]);
  await appendFile(join(primaryData, "postgresql.conf"), `
listen_addresses = '127.0.0.1'
port = ${primaryPort}
unix_socket_directories = ''
wal_level = replica
max_wal_senders = 10
max_replication_slots = 10
synchronous_standby_names = 'FIRST 1 (surf_ace_witness)'
synchronous_commit = local
fsync = on
`);
  await pgCtl(primaryData, ["-l", primaryLog, "start"]);
  const adminUrl = `postgresql://postgres@127.0.0.1:${primaryPort}/postgres`;
  try {
    await PostgresCustodyAdapter.installSchema(adminUrl);
    for (const migration of ["004_pane_label_reuse.sql", "005_window_label_reuse.sql", "006_disable_window_label_reuse.sql", "007_registration_projection.sql"]) {
      await adminQuery(adminUrl, await readFile(new URL(`../../allocator/sql/${migration}`, import.meta.url), "utf8"));
    }
    await adminQuery(adminUrl, `
      CREATE ROLE allocator_writer LOGIN IN ROLE surf_ace_allocator_writer;
      CREATE ROLE allocator_recovery LOGIN IN ROLE surf_ace_allocator_recovery;
      CREATE ROLE allocator_witness LOGIN IN ROLE surf_ace_allocator_witness;
      SELECT pg_create_physical_replication_slot('surf_ace_witness_slot');
    `);
    await run("pg_basebackup", [
      "-D", witnessData,
      "--checkpoint=fast",
      "-d", adminUrl,
      "-R",
      "-X", "stream",
      "-S", "surf_ace_witness_slot",
    ]);
    await appendFile(join(witnessData, "postgresql.conf"), `
listen_addresses = '127.0.0.1'
port = ${witnessPort}
unix_socket_directories = ''
hot_standby = on
primary_conninfo = 'host=127.0.0.1 port=${primaryPort} user=postgres application_name=surf_ace_witness'
primary_slot_name = 'surf_ace_witness_slot'
surf_ace.witness_server_id = 'witness-primary'
`);
    await appendFile(join(witnessData, "postgresql.auto.conf"), `
primary_conninfo = 'host=127.0.0.1 port=${primaryPort} user=postgres application_name=surf_ace_witness'
primary_slot_name = 'surf_ace_witness_slot'
surf_ace.witness_server_id = 'witness-primary'
`);
    await pgCtl(witnessData, ["-l", witnessLog, "start"]);
    await adminQuery(adminUrl, "ALTER SYSTEM SET synchronous_commit = 'remote_apply'");
    await adminQuery(adminUrl, "SELECT pg_reload_conf()");
    await waitFor(async () => {
      const client = new Client({ connectionString: adminUrl });
      await client.connect();
      try {
        const result = await client.query<{ sync_state: string }>(
          "SELECT sync_state FROM pg_stat_replication WHERE application_name = 'surf_ace_witness'",
        );
        return result.rows.length === 1 && result.rows[0]?.sync_state === "sync";
      } finally {
        await client.end();
      }
    });
    const clusterId = await scalar(adminUrl, "SELECT (pg_control_system()).system_identifier::text");
    const config: PostgresCustodyConfig = {
      expectedClusterSystemId: clusterId,
      fleetId: "fleet-test",
      primaryUrl: `postgresql://allocator_writer@127.0.0.1:${primaryPort}/postgres`,
      recoveryUrl: `postgresql://allocator_recovery@127.0.0.1:${primaryPort}/postgres`,
      witnessApplicationName: "surf_ace_witness",
      witnessPhysicalSlot: "surf_ace_witness_slot",
      witnessServerId: "witness-primary",
      witnessUrl: `postgresql://allocator_witness@127.0.0.1:${witnessPort}/postgres`,
    };
    return {
      adminUrl,
      config,
      recoveryUrl: `postgresql://allocator_recovery@127.0.0.1:${primaryPort}/postgres`,
      root,
      writerUrl: config.primaryUrl,
      async stop() {
        await pgCtl(witnessData, ["stop", "-m", "fast"]).catch(() => undefined);
        await pgCtl(primaryData, ["stop", "-m", "fast"]).catch(() => undefined);
        await rm(root, { force: true, recursive: true });
      },
    };
  } catch (error) {
    await pgCtl(witnessData, ["stop", "-m", "fast"]).catch(() => undefined);
    await pgCtl(primaryData, ["stop", "-m", "fast"]).catch(() => undefined);
    await rm(root, { force: true, recursive: true });
    throw error;
  }
}

async function scalar(url: string, sql: string): Promise<string> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const result = await client.query(sql);
    return String(Object.values(result.rows[0] as Record<string, unknown>)[0]);
  } finally {
    await client.end();
  }
}

async function adminQuery(url: string, sql: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try { await client.query(sql); } finally { await client.end(); }
}

async function run(command: string, args: string[]): Promise<void> {
  await execFile(join(postgresBin, command), args, { maxBuffer: 10 * 1024 * 1024 });
}

async function pgCtl(data: string, args: string[]): Promise<void> {
  await run("pg_ctl", ["-D", data, ...args]);
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for test condition");
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = process.env.SURF_ACE_ENDPOINT_EVIDENCE ?? await mkdtemp(join(tmpdir(), "surf-ace-endpoint-evidence-"));
await mkdir(output, { recursive: true });
const cliBinary = process.env.SURF_ACE_TEST_CLI ?? "surf-ace";
const cluster = await startCluster();
let registry: AllocatorServer | undefined;
let child: ChildProcess | undefined;
const results: unknown[] = [];
async function cli(registryUrl: string, command: string, input?: object): Promise<any> {
  const args = ["--registry", registryUrl, ...(command === "fleet-list" ? ["--state-root", join(cluster.root, "controller")] : []), "--input-json", JSON.stringify(input ?? {}), command];
  const { stdout } = await execFile(cliBinary, args, { maxBuffer: 4 * 1024 * 1024 });
  const value = JSON.parse(stdout); assert.equal(value.ok, true, stdout); return value;
}
async function stopClient() {
  if (!child || child.exitCode !== null) return;
  const exited = once(child, "exit"); child.kill("SIGTERM"); await exited; child = undefined;
}
try {
  const initialized = await PostgresCustodyAdapter.initializeAbsentFleet(cluster.config, "alloc_endpoint-acceptance");
  await initialized.release();
  registry = await AllocatorServer.start({ custody: cluster.config,
    hostLockPath: join(cluster.root, "registry.lock"), listenHost: "127.0.0.1", listenPort: 0 });
  const registryUrl = `ws://127.0.0.1:${registry.address.port}/ws`;
  for (const mode of ["ordinary", "override", "registry-fallback"]) {
    const profile = join(cluster.root, mode); await mkdir(profile);
    const port = await freePort();
    const bootstrap = join(profile, "bootstrap.cjs");
    await writeFile(bootstrap, `const {app}=require("electron");
app.setPath('userData',${JSON.stringify(profile)});
${mode === "registry-fallback" ? "require('node:os').networkInterfaces=()=>({});" : ""}
require(${JSON.stringify(join(packageRoot, "dist/main.cjs"))});`);
    const env = { ...process.env, SURF_ACE_SERVER: registryUrl, SURF_ACE_PORT: String(port),
      SURF_ACE_NAME: "Endpoint acceptance", SURF_ACE_DISABLE_ADVERTISING: "1",
      SURF_ACE_CLIENT_DIAGNOSTIC_LOG: join(output, `${mode}-diagnostic.log`) };
    delete env.SURF_ACE_DIRECT_ENDPOINT; delete env.ELECTRON_RUN_AS_NODE; delete env.SURF_ACE_BIND;
    if (mode === "override") env.SURF_ACE_DIRECT_ENDPOINT = `ws://127.0.0.1:${port}/ws`;
    child = spawn(require("electron"), [bootstrap], { env, stdio: ["ignore", "pipe", "pipe"] });
    const logs: string[] = []; child.stdout?.on("data", data => logs.push(String(data))); child.stderr?.on("data", data => logs.push(String(data)));
    let registered: any;
    try {
      await waitFor(async () => {
        if (child!.exitCode !== null) throw new Error(`desktop exited ${child!.exitCode}: ${logs.join("")}`);
        const fleet = await cli(registryUrl, "fleet-list");
        registered = fleet.result.clients.find((client: any) => client.presence === "online" && client.directEndpoint);
        return Boolean(registered);
      });
      assert.equal(registered.directEndpointSource, mode === "ordinary" ? "client-reported" : mode === "override" ? "configured" : "registry-observed");
      const endpoint = new URL(registered.directEndpoint);
      assert.equal(Number(endpoint.port), port);
      if (mode === "ordinary") {
        const host = endpoint.hostname.replace(/^\[|\]$/g, "");
        assert.ok(Object.values(networkInterfaces()).flat().some(address => address?.address === host),
          "ordinary endpoint uses this client's own interface address");
      }
      const windowLabel = registered.surfaces[0].windowLabel;
      const described = await cli(registryUrl, "window-describe", { windowLabel });
      assert.equal(described.result.transportReachability.status, "reachable");
      assert.ok(described.result.surfaceObservation, "real surface.describe answered");
      await writeFile(join(output, `${mode}-registry.json`), JSON.stringify(registered, null, 2));
      await writeFile(join(output, `${mode}-describe.json`), JSON.stringify(described, null, 2));
      results.push({ mode, directEndpointOverrideSet: mode === "override", directEndpointSource: registered.directEndpointSource,
        windowLabel, endpoint: registered.directEndpoint, transport: described.result.transportReachability.status,
        readiness: described.result.applicationReadiness, identityConsistency: described.result.identityConsistency });
      console.log(JSON.stringify(results.at(-1)));
    } finally { await stopClient(); await writeFile(join(output, `${mode}-client.log`), logs.join("")); }
  }
  await writeFile(join(output, "results.json"), JSON.stringify({ passed: true, results }, null, 2));
  console.log(JSON.stringify({ passed: true, output }));
} finally { await stopClient(); await registry?.close(); await cluster.stop(); }
