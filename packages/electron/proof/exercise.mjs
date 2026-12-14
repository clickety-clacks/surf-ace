import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import electron from "electron";
import pixelEvidence from "../../../scripts/release/png-pixel-evidence.cjs";

const exec = promisify(execFile);
const serviceEntry = process.env.SURF_ACE_TEST_SERVICE;
const cli = process.env.SURF_ACE_TEST_CLI;
const out = resolve(process.argv[2] ?? "proof-output");
assert(serviceEntry && cli && process.env.DATABASE_URL && process.env.WITNESS_DATABASE_URL,
  "Set the real service and CLI paths and the isolated store and witness URLs.");
await mkdir(out);
const children = new Set();
let typed = "";
const site = createServer((request, response) => {
  const page = new URL(request.url, "http://127.0.0.1");
  if (page.pathname === "/typed") {
    typed = page.searchParams.get("value");
    return response.writeHead(204).end();
  }
  response.writeHead(200, {
    "content-type": "text/html", "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY",
  });
  response.end(`<!doctype html><title>Protected Surf Ace fixture</title>
    <style>body{color:#fff;background:#206c9e;font:24px system-ui;padding:12px}
    input{position:absolute;left:20px;top:72px}</style>
    <h1>Protected website</h1><input aria-label="Test terminal input"
    oninput="fetch('/typed?value='+encodeURIComponent(this.value))">`);
});
site.listen(0, "127.0.0.1");
await once(site, "listening");

function start(binary, args, env, log) {
  const child = spawn(binary, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.pipe(createWriteStream(join(out, log)));
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

async function stop(child) {
  if (!children.has(child)) return;
  const done = once(child, "exit");
  child.kill("SIGTERM");
  await done;
}

async function until(operation, matches) {
  for (;;) {
    const result = await operation();
    if (matches(result)) return result;
    await pause(40);
  }
}

function testPdf() {
  const page = "0.71 0.31 0.12 rg 0 0 612 792 re f\n1 1 1 rg BT /F1 42 Tf 72 650 Td (A readable Surf Ace PDF) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${page.length} >>\nstream\n${page}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let data = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = data.length;
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = data.length;
  data += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) data += `${String(offset).padStart(10, "0")} 00000 n \n`;
  return data + `trailer\n<< /Root 1 0 R /Size ${offsets.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`;
}

try {
  const service = start(process.execPath, [serviceEntry], { ...process.env, HOST: "127.0.0.1", PORT: "0" }, "service.log");
  let address;
  const lines = createInterface({ input: service.stderr });
  for await (const line of lines) {
    if (line.startsWith("{")) {
      const event = JSON.parse(line);
      if (event.type === "listening") {
        address = `ws://127.0.0.1:${event.port}/ws`;
        break;
      }
    }
  }
  assert(address, "Service did not reach its listening state");
  const electronArgs = process.env.SURF_ACE_TEST_UNSANDBOXED === "1" ? ["--no-sandbox", "--disable-gpu"] : [];
  electronArgs.push(`--user-data-dir=${join(out, "display")}`, ".");
  const env = { ...process.env, SURF_ACE_URL: address };
  let desktop = start(electron, electronArgs, env, "desktop.log");

  async function call(...args) {
    const { stdout } = await exec(cli, ["--service", address, "--state-root", join(out, "controller"), ...args]);
    const response = JSON.parse(stdout);
    await writeFile(join(out, "cli.jsonl"), JSON.stringify({ args, response }) + "\n", { flag: "a" });
    return response;
  }

  const directory = await until(() => call("list"), (value) => value.windows?.[0]?.online);
  const first = directory.windows[0];
  const pane = first.panes[0];
  const label = `${first.windowLabel}${pane.paneLabel}`;
  const siteUrl = `http://127.0.0.1:${site.address().port}/page`;
  const show = await call("show", label, siteUrl);
  assert.equal(show.state, "pending");
  await until(() => call("status", show.requestId), ({ state }) => state === "loaded" || state === "displayed");
  const screenshot = async (name, expected, ...flags) => {
    const file = join(out, name);
    const capture = await call("capture", label, "--out", file, ...flags);
    const done = capture.state === "pending" ?
      await until(() => call("status", capture.requestId), ({ state }) => state !== "pending") : capture;
    assert.equal(done.state, "displayed", JSON.stringify(done));
    const evidence = pixelEvidence.inspectScreenshotPixels((await readFile(file)).toString("base64"), expected);
    assert.deepEqual([done.width, done.height], [evidence.width, evidence.height]);
    return done;
  };
  await screenshot("website.png", ["206c9e"]);

  if (process.env.SURF_ACE_TEST_XDOTOOL) {
    const x = (...args) => exec(process.env.SURF_ACE_TEST_XDOTOOL, args);
    const id = (await x("search", "--name", "Surf Ace")).stdout.trim().split("\n").at(-1);
    await x("mousemove", "--window", id, "70", "172", "click", "1", "type", "real terminal input");
    await until(() => typed, (value) => value === "real terminal input");
    await x("windowsize", id, "820", "605");
    await until(() => x("getwindowgeometry", "--shell", id), ({ stdout }) => stdout.includes("WIDTH=820"));
    const resized = await screenshot("resized.png", ["206c9e"]);
    assert.equal(resized.width, 820);
  }

  const file = join(out, "fixture.pdf");
  await writeFile(file, testPdf());
  const pdf = await call("show", label, "--pdf", file);
  assert.equal(pdf.state, "pending");
  const painted = await screenshot("immediate-pdf.png", ["b54f1f"]);
  assert(painted.entryId);

  const observed = await call("inspect", label);
  assert.equal(observed.entryId, painted.entryId);
  assert.equal(observed.history.length, 2);
  await stop(desktop);
  desktop = start(electron, electronArgs, env, "desktop-restored.log");
  const restored = await until(() => call("list"), (value) => value.windows?.[0]?.online);
  assert.equal(restored.windows[0].windowId, first.windowId);
  assert.equal(restored.windows[0].panes[0].paneId, pane.paneId);
  assert.equal((await call("inspect", label)).entryId, painted.entryId);
  const after = await screenshot("restored-pdf.png", ["b54f1f"]);
  assert.equal(after.entryId, painted.entryId);
  assert((await stat(join(out, "restored-pdf.png"))).size > 0);
  console.log("Real service and CLI drove protected Chromium, immediate binary PDF capture, and receipt/history restoration across clean quit.");
  if (process.env.SURF_ACE_TEST_XDOTOOL) console.log("Native X11 pointer and keyboard input reached the page; resize changed actual capture geometry.");
} finally {
  await Promise.all([...children].map(stop));
  site.close();
}
