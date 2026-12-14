#!/usr/bin/env node
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { promisify } = require("node:util");

const notify = promisify(execFile);

async function main(argv) {
  const env = { ...process.env };
  if (argv.length) {
    const [command, flag, filename] = argv;
    if (argv.length !== 3 || command !== "start" || flag !== "--config" || !filename) {
      throw new Error("usage: surf-ace-server [start --config FILE]");
    }
    let config;
    try {
      config = JSON.parse(await fs.readFile(filename, "utf8"));
    } catch {
      throw new Error("unable to read the server configuration file");
    }
    for (const name of ["DATABASE_URL", "WITNESS_DATABASE_URL", "HOST", "PORT"]) {
      if (config[name] !== undefined) env[name] = String(config[name]);
    }
  }

  const entry = path.resolve(__dirname, "../server/dist/main.mjs");
  const child = spawn(process.execPath, [entry], { env, stdio: ["ignore", "inherit", "pipe"] });
  const signals = ["SIGTERM", "SIGINT"];
  const handlers = signals.map((signal) => () => child.kill(signal));
  signals.forEach((signal, index) => process.on(signal, handlers[index]));
  let notified = false;
  const lines = createInterface({ input: child.stderr });
  lines.on("line", (line) => {
    process.stderr.write(`${line}\n`);
    if (!env.NOTIFY_SOCKET || notified) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message?.event !== "listening") return;
    notified = true;
    notify("/usr/bin/systemd-notify", ["--ready"]).catch(() => {
      process.stderr.write('{"event":"systemd_ready_notification_failed"}\n');
      child.kill("SIGTERM");
      process.exitCode = 1;
    });
  });
  try {
    const result = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    process.exitCode ||= result.code ?? 1;
  } finally {
    signals.forEach((signal, index) => process.removeListener(signal, handlers[index]));
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
