// Reload for file-backed content (DESIGN.md surf_ace_push `sourcePath`), through the real CLI,
// service and display: the CLI sends the shown file's path, the display's Reload re-reads that
// file and repaints, and Reload appears only on a visible entry that has a source path.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import electron from "electron";
import pixelEvidence from "../../../scripts/release/png-pixel-evidence.cjs";

const exec = promisify(execFile);
const { SURF_ACE_TEST_SERVICE: serviceEntry, SURF_ACE_TEST_CLI: cli } = process.env;
assert(serviceEntry && cli && process.env.DATABASE_URL && process.env.WITNESS_DATABASE_URL,
  "Set the real service and CLI paths and the isolated store and witness URLs.");
const out = resolve(process.argv[2] ?? "reload-output");
await mkdir(out);
const files = join(out, "files");
await mkdir(files);
const children = new Set();

async function until(what, read, seconds = 30) {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (value) return value;
    assert(performance.now() < deadline, `${what}: not seen in ${seconds} seconds`);
    await pause(50);
  }
}

function start(binary, args, env, log) {
  const child = spawn(binary, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.pipe(createWriteStream(join(out, log)));
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

// A one-page PDF filled with one color.
function pdf(red, green, blue) {
  const draw = `${red} ${green} ${blue} rg 0 0 612 792 re f`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>",
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`];
  let data = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = data.length;
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = data.length;
  return data + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`;
}

const site = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html" });
  response.end("<!doctype html><title>Website</title><body style='background:#7a2f8f'>A website</body>");
});
site.listen(0, "127.0.0.1");
await once(site, "listening");

let failed = false;
try {
  const service = start(process.execPath, [serviceEntry], { ...process.env, HOST: "127.0.0.1", PORT: "0" }, "service.log");
  let port;
  for await (const line of createInterface({ input: service.stderr })) {
    if (line.startsWith("{") && JSON.parse(line).type === "listening") {
      port = JSON.parse(line).port;
      break;
    }
  }
  assert(port, "Service did not reach its listening state");
  service.stderr.resume();
  const address = `ws://127.0.0.1:${port}/ws`;

  const call = async (...args) => {
    const { stdout } = await exec(cli, ["--service", address, "--state-root", join(out, "controller"), ...args])
      .catch((error) => error.stdout ? error : Promise.reject(error));
    const response = JSON.parse(stdout);
    await writeFile(join(out, "cli.jsonl"), JSON.stringify({ args, response }) + "\n", { flag: "a" });
    return response;
  };
  const settled = async (...args) => {
    const first = await call(...args);
    assert(first.requestId, JSON.stringify(first));
    return until(args.join(" "), async () => {
      const receipt = first.state === "displayed" ? first : await call("status", first.requestId);
      assert.notEqual(receipt.state, "failed", JSON.stringify(receipt));
      return receipt.state === "displayed" && receipt;
    });
  };

  const profile = join(out, "display");
  const args = [...(process.platform === "linux" ? ["--no-sandbox", "--disable-gpu"] : []),
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    resolve(import.meta.dirname, "..")];
  start(electron, args, { ...process.env, SURF_ACE_URL: address }, "display.log");
  const window = await until("the display joined", async () => (await call("list")).windows?.find((item) => item.online), 60);
  const label = `${window.windowLabel}${window.panes[0].paneLabel}`;

  // DevTools targets: each pane's content and its floating controls are their own pages.
  const targets = async () => {
    const [devtools] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n");
    return (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json();
  };
  async function evaluate(matches, expression) {
    const target = await until("a debug target", () => targets().then((items) => items.find(matches)).catch(() => null));
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket, "open");
    try {
      const reply = new Promise((done, fail) => socket.addEventListener("message", ({ data }) => {
        const message = JSON.parse(data);
        if (message.id !== 1) return;
        if (message.error) fail(new Error(message.error.message));
        else done(message.result.result.value);
      }));
      socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
      return await reply;
    } finally {
      socket.close();
    }
  }
  const controls = ({ url, title }) => url.includes("/overlay.html?part=controls") && title === label;
  const visibleButtons = () => evaluate(controls, `[...document.querySelectorAll("button")]
    .filter((item) => item.offsetParent && !item.disabled).map((item) => item.getAttribute("aria-label") ?? item.textContent)`);
  // Presses a pane control with a real pointer event in the controls' page; restores minimized controls first.
  async function press(name) {
    await until(`${name} pressed`, async () => {
      const shown = await visibleButtons();
      const target = shown.includes(name) ? name : shown.includes("Restore toolbar") ? "Restore toolbar" : undefined;
      if (!target) return false;
      const page = await targets().then((items) => items.find(controls));
      const socket = new WebSocket(page.webSocketDebuggerUrl);
      await once(socket, "open");
      let id = 0;
      const send = (method, params) => new Promise((done) => {
        const mine = ++id;
        socket.addEventListener("message", function reply({ data }) {
          const message = JSON.parse(data);
          if (message.id !== mine) return;
          socket.removeEventListener("message", reply);
          done(message.result);
        });
        socket.send(JSON.stringify({ id: mine, method, params }));
      });
      const { result } = await send("Runtime.evaluate", { returnByValue: true, expression: `(() => {
        const button = [...document.querySelectorAll("button")].find((item) => item.offsetParent &&
          (item.getAttribute("aria-label") ?? item.textContent) === ${JSON.stringify(target)});
        const rect = button.getBoundingClientRect();
        return [rect.x + rect.width / 2, rect.y + rect.height / 2];
      })()` });
      const [x, y] = result.value;
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
      socket.close();
      return target === name;
    });
  }
  // Judged with the controls open, so minimized controls cannot pass for a hidden Reload.
  const reloadShown = async (expected, what) => {
    await until(`Reload ${expected ? "shown" : "hidden"} ${what}`, async () => {
      const shown = await visibleButtons();
      if (shown.includes("Restore toolbar")) return press("Restore toolbar").then(() => false);
      return shown.includes("Reload") === expected;
    }, 15);
    console.log(`ok Reload ${expected ? "shown" : "hidden"} ${what}`);
  };
  const contentText = (kind) => evaluate(({ url }) => kind === "html" ? url.startsWith("surf-view://document/assets/") :
    url.includes(`/content.html?`) && url.includes(`kind=${kind}`), "document.body.innerText");
  // Pane notices are laid out as text in the window's chrome page (DESIGN.md 15.4).
  const notices = () => evaluate(({ url }) => url.includes("/chrome.html"),
    `[...document.querySelectorAll(".notice")].map((node) => node.textContent).join("\\n")`);
  let shot = 0;
  const shows = async (color, what) => {
    await until(`${what}: #${color} in a capture`, async () => {
      const file = join(out, `capture-${++shot}.png`);
      const capture = await call("capture", label, "--out", file);
      const done = capture.state === "pending" ?
        await until("capture", async () => { const s = await call("status", capture.requestId); return s.state !== "pending" && s; }) : capture;
      if (done.state !== "displayed") return false;
      try {
        pixelEvidence.inspectScreenshotPixels((await readFile(file)).toString("base64"), [color]);
        return true;
      } catch {
        return false;
      }
    });
    console.log(`ok ${what}: #${color} on the display`);
  };

  // HTML: shown from a local file, edited, reloaded.
  const htmlFile = join(files, "page.html");
  const html = (color, words) => `<!doctype html><body style="margin:0;background:#${color}">${words}</body>`;
  await writeFile(htmlFile, html("206c9e", "first version"));
  await settled("show", label, "--html", htmlFile);
  const history = await call("history", label);
  assert.equal(history.history.at(-1).sourcePath, htmlFile, "the display keeps the CLI's absolute source path");
  console.log("ok the CLI sent the file's absolute path and the display kept it on the entry");
  await until("first HTML version", async () => (await contentText("html")) === "first version");
  await reloadShown(true, "for an HTML file");
  await writeFile(htmlFile, html("2f8f4a", "second version"));
  await press("Reload");
  await until("HTML reloaded", async () => (await contentText("html")) === "second version");
  await shows("2f8f4a", "HTML after Reload");
  const after = await call("history", label);
  assert.equal(after.history.length, history.history.length, "Reload adds no history entry");
  console.log("ok HTML: Reload re-read the edited file and repainted it in place");

  // While drawing, Reload replaces nothing and says to finish first; after Done it works (DESIGN.md 15.4, 15.6).
  await press("Draw on pane");
  await until("annotation mode", async () => (await visibleButtons()).includes("Done"));
  await writeFile(htmlFile, html("8f6a2f", "third version"));
  await press("Reload");
  await until("the annotation notice", async () => (await notices()).includes("Finish annotation (Done) to navigate"));
  console.log("ok Reload while drawing shows: Finish annotation (Done) to navigate");
  await press("Done");
  await until("annotation mode ended", async () => !(await visibleButtons()).includes("Done"));
  await pause(500);
  assert.equal(await contentText("html"), "second version", "Reload while drawing replaced the content");
  await shows("2f8f4a", "HTML after Done, not yet reloaded");
  console.log("ok Reload while drawing left the content as it was");
  await press("Reload");
  await until("HTML reloaded after Done", async () => (await contentText("html")) === "third version");
  await shows("8f6a2f", "HTML after Reload once drawing is done");

  // Markdown.
  const markdownFile = join(files, "notes.md");
  await writeFile(markdownFile, "# First heading\n");
  await settled("show", label, "--markdown", markdownFile);
  await until("first Markdown version", async () => (await contentText("markdown"))?.includes("First heading"));
  await reloadShown(true, "for a Markdown file");
  await writeFile(markdownFile, "# Second heading\n");
  await press("Reload");
  await until("Markdown reloaded", async () => (await contentText("markdown"))?.includes("Second heading"));
  console.log("ok Markdown: Reload re-read the edited file");

  // PDF.
  const pdfFile = join(files, "paper.pdf");
  await writeFile(pdfFile, pdf(0.71, 0.31, 0.12));
  await settled("show", label, "--pdf", pdfFile);
  await shows("b54f1f", "first PDF");
  await reloadShown(true, "for a PDF file");
  await writeFile(pdfFile, pdf(0.12, 0.5, 0.31));
  await press("Reload");
  await shows("1f804f", "PDF after Reload");

  // Content without a source path, and history movement onto and off it.
  await settled("show", label, `http://127.0.0.1:${site.address().port}/`);
  await reloadShown(false, "for a website");
  await press("Back");
  await shows("1f804f", "PDF after Back");
  await reloadShown(true, "after Back to the PDF");
  await press("Forward");
  await reloadShown(false, "after Forward to the website");
  await press("Back");
  await reloadShown(true, "after Back to the PDF again");

  // A file the display cannot read leaves the content as it was (DESIGN.md 15.4).
  await rm(pdfFile);
  await press("Reload");
  await pause(500);
  let seen = "";
  await until("the read failure notice", async () => (seen = await notices()).includes(`Could not reload ${pdfFile}`))
    .catch((error) => { throw new Error(`${error.message}; notices were: ${JSON.stringify(seen)}`); });
  console.log("ok a failed Reload says the file could not be reloaded");
  await shows("1f804f", "PDF after Reload of a deleted file");
  await reloadShown(true, "after a failed Reload");
  const display = await call("list");
  assert(display.windows?.find((item) => item.online), "the display stays online after a failed Reload");
  console.log("ok a failed Reload kept the content and the display");
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  for (const child of children) child.kill("SIGTERM");
  site.close();
}
process.exit(failed ? 1 : 0);
