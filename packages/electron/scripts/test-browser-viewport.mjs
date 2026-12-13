// Actual desktop client, fresh profile, loopback-only test registry. No deployed client is used.
// Build protocol and electron, then: electron --no-sandbox scripts/test-browser-viewport.mjs
// Optional SURF_ACE_VIEWPORT_SITE=https://kora.fun/ exercises a modern external site too.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { app, BrowserWindow, webContents } from "electron";
import {
  referencePixel,
  paintedFrameEvidence,
} from "./private-popout-pixels.mjs";

async function run() {
  const require = createRequire(import.meta.url);
  const WebSocket = require("ws");
  const { WebSocketServer } = WebSocket;
  const scratch = mkdtempSync(path.join(os.tmpdir(), "surf-ace-viewport-"));
  app.setPath("userData", path.join(scratch, "profile"));
  await app.whenReady();
  const { captureWindowPageForPane, surfaceWindowCaptureMode } = await import(
    "../dist/test/src/window-options.js"
  );
  const captureMode = surfaceWindowCaptureMode({
    platform: process.platform,
    compositorSocketPath: null,
    gpuDisabled: false,
  });
  console.log("viewport fixture starting");
  console.log("VIEWPORT_SCRATCH=" + scratch);
  const output = process.env.SURF_ACE_VIEWPORT_OUTPUT || scratch;
  await fs.mkdir(output, { recursive: true });
  // The configured loopback registry supplies labels; this viewport test needs no native DNS-SD browse.
  if (process.platform === "darwin") {
    const bin = path.join(scratch, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "dns-sd"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    process.env.PATH = bin + path.delimiter + process.env.PATH;
  }
  const listen = async (server) => {
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    return server.address().port;
  };
  const simple = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(
      `<!doctype html><title>Viewport paint</title><style>html,body{margin:0;width:100%;height:100%;background:#28a080}div{position:fixed;right:200px;top:45%;width:24px;height:24px;background:#d04080}</style><div></div><script>window.documentToken=Math.random()</script>`,
    );
  });
  const simplePort = await listen(simple);
  const registry = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => registry.once("listening", r));
  const registryIdentity = {
    allocatorId: "alloc_viewport_test",
    fleetId: "viewport-test",
  };
  let nextLabel = 1;
  const labels = new Map();
  const label = (key) => {
    if (!labels.has(key)) labels.set(key, nextLabel++);
    return labels.get(key);
  };
  registry.on("connection", (socket) =>
    socket.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      const p = m.payload;
      console.log("REGISTRY_OP=" + m.op);
      let payload;
      if (m.op === "fleet.topology") payload = { registryIdentity };
      else if (m.op === "pane.claim")
        payload = {
          paneLabel: label(`${p.surfaceId}:${p.paneId}:${p.paneLineageId}`),
          allocationGeneration: 1,
        };
      else if (m.op === "client.register")
        payload = {
          clientId: p.clientId,
          registryIdentity,
          allocationGenerationV1: true,
          windowGenerationV1: true,
          registrationResultsV1: true,
          paneReleaseResults: (p.pendingPaneReleases ?? []).map((r, index) => ({
            index,
            releaseId: r.releaseId,
            ok: true,
          })),
          windowReleaseResults: (p.pendingWindowReleases ?? []).map(
            (r, index) => ({ index, releaseId: r.releaseId, ok: true }),
          ),
          completedPaneReleaseIds: (p.pendingPaneReleases ?? []).map(
            (r) => r.releaseId,
          ),
          completedWindowReleaseIds: (p.pendingWindowReleases ?? []).map(
            (r) => r.releaseId,
          ),
          surfaceResults: p.surfaces.map((s, index) => ({
            index,
            surfaceId: s.surfaceId,
            ok: true,
            windowLabel: "a",
            windowGeneration: 1,
            paneResults: s.panes.map((pane, index) => ({
              ...pane,
              index,
              ok: true,
              paneLabel: label(
                `${s.surfaceId}:${pane.paneId}:${pane.paneLineageId}`,
              ),
              allocationGeneration: 1,
            })),
          })),
          surfaces: p.surfaces.map((s) => ({
            surfaceId: s.surfaceId,
            windowLabel: "a",
            windowGeneration: 1,
            panes: s.panes.map((pane) => ({
              ...pane,
              paneLabel: label(
                `${s.surfaceId}:${pane.paneId}:${pane.paneLineageId}`,
              ),
              allocationGeneration: 1,
            })),
          })),
        };
      else return;
      socket.send(
        JSON.stringify({
          type: "response",
          v: 1,
          id: m.id,
          op: m.op,
          ok: true,
          payload,
        }),
      );
    }),
  );
  const portProbe = createServer();
  const clientPort = await listen(portProbe);
  await new Promise((r) => portProbe.close(r));
  // Registry fallback discovery must never connect this disposable client to a real registry.
  // Guest HTTP(S) requests use Chromium's network stack, so external test pages still work.
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (
      !options ||
      typeof options !== "object" ||
      options.host !== "127.0.0.1"
    ) {
      throw new Error(
        "Viewport fixture attempted a non-loopback Node connection",
      );
    }
    return connect.apply(this, args);
  };
  delete process.env.SURF_ACE_COMPOSITOR_SOCKET;
  Object.assign(process.env, {
    SURF_ACE_SERVER: `ws://127.0.0.1:${registry.address().port}/`,
    SURF_ACE_PORT: String(clientPort),
    SURF_ACE_BIND: "127.0.0.1",
    SURF_ACE_DISABLE_ADVERTISING: "1",
    SURF_ACE_NAME: "Viewport test",
    SURF_ACE_CLIENT_DIAGNOSTIC_LOG: path.join(output, "client.log"),
  });
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  async function until(fn, name, timeout = 15000) {
    const deadline = Date.now() + timeout;
    let last;
    do {
      try {
        last = await fn();
        if (last) return last;
      } catch (e) {
        last = String(e);
      }
      await pause(100);
    } while (Date.now() < deadline);
    throw Error(`Timed out: ${name}; last=${JSON.stringify(last)}`);
  }
  let socket;
  const targetResults = new Map();
  async function request(op, payload) {
    const id = `rq_${randomUUID().replaceAll("-", "")}`;
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.off("message", on);
        reject(Error(`Timeout ${op}`));
      }, 15000);
      function on(raw) {
        const m = JSON.parse(String(raw));
        if (m.type === "response" && m.id === id) {
          clearTimeout(timer);
          socket.off("message", on);
          resolve(m);
        }
      }
      socket.on("message", on);
    });
    socket.send(
      JSON.stringify({
        v: 1,
        type: "request",
        id,
        op,
        payload,
        sentAt: Date.now(),
      }),
    );
    const response = await result;
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.payload;
  }
  const evidence = [];
  const watchdog = setTimeout(() => {
    console.error("Desktop viewport test timed out");
    app.exit(1);
  }, 150000);
  try {
    require("../dist/main.cjs");
    await app.whenReady();
    const win = await until(
      () => BrowserWindow.getAllWindows()[0],
      "desktop window",
    );
    const evaluate = (code) => win.webContents.executeJavaScript(code);
    await until(
      async () => {
        const b = await evaluate("window.surfAce.getBootstrap()");
        if (b.state.connectionBar === "connected") return true;
        return false;
      },
      "test registry registration",
      30000,
    );
    win.setContentSize(1440, 900);
    const bootstrap = await evaluate("window.surfAce.getBootstrap()");
    const surfaceId = bootstrap.surfaceId;
    socket = new WebSocket(`ws://127.0.0.1:${clientPort}/ws`);
    await new Promise((r, j) => {
      socket.once("open", r);
      socket.once("error", j);
    });
    socket.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (m.op === "event.target_apply_result")
        targetResults.set(m.payload.targetId, m.payload);
    });
    await request("pair.request", {
      controllerInstanceId: "viewport-test",
      controllerProductName: "Viewport test",
      projectionCapacityBytes: 33554432,
      protocolVersion: 1,
      protocolFeatures: ["surf-ace.lockless-multi-controller.v1"],
      surfaceId,
    });
    const state = () => request("panes.list", { surfaceId });
    let listed = await state();
    const paneId = listed.panes[0].paneId;
    // Calibrate the marker through the same native browser engine and capture
    // pipeline: display color profiles can change raw RGB values on macOS.
    const reference = new BrowserWindow({
      width: 200,
      height: 160,
      show: false,
      webPreferences: { backgroundThrottling: false },
    });
    let markerReference;
    try {
      await reference.loadURL(
        "data:text/html,<style>html,body{margin:0;background:%23d04080}</style>",
      );
      reference.showInactive();
      markerReference = await until(async () => {
        const sample = await reference.capturePage({
          x: 20,
          y: 20,
          width: 8,
          height: 8,
        });
        const color = referencePixel(sample, 4, 4);
        return (
          Math.max(...color.slice(0, 3)) - Math.min(...color.slice(0, 3)) >
            50 && color
        );
      }, "native marker reference");
      console.log("MARKER_REFERENCE=" + JSON.stringify(markerReference));
    } finally {
      reference.destroy();
    }
    async function check(stage) {
      console.log(
        "FRAME_STATUS=" +
          JSON.stringify({
            stage,
            hostVisible: win.isVisible(),
            contents: webContents.getAllWebContents().map((c) => ({
              id: c.id,
              type: c.getType(),
              throttling: c.getBackgroundThrottling(),
            })),
          }),
      );
      let lastMetrics;
      const metrics = await until(async () => {
        const m = await evaluate(
          `(async()=>{const v=document.querySelector('webview');if(!v)return null;const g=await v.executeJavaScript('({width:innerWidth,height:innerHeight,dpr:devicePixelRatio,token:window.documentToken,title:document.title})');return {host:{width:v.clientWidth,height:v.clientHeight,dpr:devicePixelRatio},iframe:{width:v.shadowRoot?.querySelector("iframe")?.clientWidth,height:v.shadowRoot?.querySelector("iframe")?.clientHeight,style:v.shadowRoot?.querySelector("iframe")?.getAttribute("style")},guest:g,id:v.getWebContentsId()}})()`,
        );
        lastMetrics = m;
        return (
          m &&
          Math.abs(m.host.width - m.guest.width) <= 2 &&
          Math.abs(m.host.height - m.guest.height) <= 2 &&
          m
        );
      }, `${stage} host/guest viewport`).catch((error) => {
        console.log("STUCK_VIEWPORT=" + JSON.stringify({ stage, lastMetrics }));
        throw error;
      });
      const rect = await evaluate(
        `(()=>{const r=document.querySelector('webview').getBoundingClientRect();return {x:Math.ceil(r.x),y:Math.ceil(r.y),width:Math.floor(r.width)-2,height:Math.floor(r.height)-2}})()`,
      );
      // Capture the embedder, so a painted guest with a white host still fails.
      const crop = {
        x: rect.x + 120,
        y: rect.y + 120,
        width: rect.width - 240,
        height: rect.height - 240,
      };
      const marker = stage.startsWith("1-")
        ? await evaluate(
            `(async()=>{const v=document.querySelector('webview');const r=v.getBoundingClientRect();const g=await v.executeJavaScript('(()=>{const r=document.querySelector("div").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');return {x:r.x+g.x*r.width/v.clientWidth,y:r.y+g.y*r.height/v.clientHeight}})()`,
          )
        : null;
      const painted = await until(async () => {
        const image = await captureWindowPageForPane(
          win,
          crop,
          captureMode.keepFramesForCoveredCapture,
          webContents
            .getAllWebContents()
            .filter((c) => c.hostWebContents === win.webContents),
        );
        const bitmap = image.toBitmap();
        let colored = 0;
        for (let i = 0; i < bitmap.length; i += 4) {
          if (
            Math.max(bitmap[i], bitmap[i + 1], bitmap[i + 2]) -
              Math.min(bitmap[i], bitmap[i + 1], bitmap[i + 2]) >
            25
          )
            colored++;
        }
        await fs.writeFile(path.join(output, `${stage}.png`), image.toPNG());
        let markerPainted = true;
        if (marker) {
          const paintedMarker = paintedFrameEvidence(
            image,
            [
              {
                x: marker.x - crop.x,
                y: marker.y - crop.y,
                expected: markerReference,
              },
            ],
            crop,
          );
          markerPainted = paintedMarker.matches;
          if (!markerPainted)
            console.log(
              "MISSING_MARKER=" +
                JSON.stringify({ stage, samples: paintedMarker.samples }),
            );
        }
        return (
          colored > (bitmap.length / 4) * 0.01 && markerPainted && { colored }
        );
      }, `${stage} page paint`);
      const colored = painted.colored;
      evidence.push({ stage, ...metrics, coloredPixels: colored });
      console.log(JSON.stringify(evidence.at(-1)));
      return metrics;
    }
    async function splitToFiveSixths() {
      let current = await state();
      await request("pane.split", {
        surfaceId,
        paneId,
        count: 2,
        direction: "vertical",
        expectedTopologyRevision: current.topology.topologyRevision,
      });
      await until(
        () =>
          evaluate(
            "window.surfAce.getBootstrap().then(b => b.state.panes.length === 2)",
          ),
        "split projection",
      );
      await evaluate(
        `window.surfAce.command({type:'resize-split',path:[],weights:[5,1]})`,
      );
      await until(
        () =>
          evaluate(
            `window.surfAce.getBootstrap().then(({state:s})=>s.layout.children?.[0].weight===5)`,
          ),
        "five-sixths resize",
      );
      current = await state();
      return current.panes.find((p) => p.paneId !== paneId).paneId;
    }
    async function closeSibling(sibling) {
      const current = await state();
      await request("pane.close", {
        surfaceId,
        paneId: sibling,
        expectedTopologyRevision: current.topology.topologyRevision,
      });
    }
    let epoch = 0;
    for (const url of [
      `http://127.0.0.1:${simplePort}/`,
      ...(process.env.SURF_ACE_VIEWPORT_SITE
        ? [process.env.SURF_ACE_VIEWPORT_SITE]
        : []),
    ]) {
      const beforeNavigationSibling = await splitToFiveSixths();
      await closeSibling(beforeNavigationSibling);
      if (process.env.SURF_ACE_VIEWPORT_COVERED === "1") win.hide();
      const targetId = `viewport-${++epoch}`;
      await request("target.apply", {
        paneId,
        surfaceId,
        targetId,
        targetEpoch: epoch,
        requestId: targetId,
        restoreReason: "initial",
        targetKind: "browser_url",
        targetPayload: { url },
        targetHeader: {
          payloadSchemaVersion: 1,
          replaySemantics: "navigate",
          requiredCapabilities: ["target.browser_url.v1"],
          safeToLogFields: ["url"],
          safetyClass: "network",
          summary: "Viewport and paint regression",
        },
      });
      const targetResult = await until(
        () => targetResults.get(targetId),
        "target apply readback",
        20000,
      );
      console.log("TARGET_RESULT=" + JSON.stringify(targetResult));
      const readback = await evaluate(
        `(async()=>{const v=document.querySelector('webview');if(!v)return null;try{return {host:{width:v.clientWidth,height:v.clientHeight},guest:await v.executeJavaScript('({width:innerWidth,height:innerHeight})')}}catch(e){return {error:String(e)}}})()`,
      );
      console.log("PRE_CAPTURE_VIEWPORT=" + JSON.stringify(readback));
      assert.equal(
        targetResult.status,
        "applied",
        JSON.stringify(targetResult),
      );
      if (process.env.SURF_ACE_VIEWPORT_COVERED === "1") win.show();
      await evaluate(
        `document.querySelector('webview').executeJavaScript('window.documentToken = Math.random()')`,
      );
      await pause(1500);
      const initial = await check(`${epoch}-full`);
      const sibling = await splitToFiveSixths();
      const split = await check(`${epoch}-split`);
      assert.ok(split.host.width < initial.host.width * 0.9);
      await closeSibling(sibling);
      const closed = await check(`${epoch}-closed`);
      assert.equal(closed.host.width, initial.host.width);
      assert.equal(split.id, initial.id);
      assert.equal(closed.id, initial.id);
      assert.equal(closed.guest.token, initial.guest.token);
      win.setContentSize(1200, 760);
      await check(`${epoch}-window-resize`);
      win.setContentSize(1440, 900);
    }
    console.log(
      "PASS actual desktop viewport and paint across split, close and window resize",
    );
    await fs.writeFile(
      path.join(output, "evidence.json"),
      JSON.stringify(evidence, null, 2),
    );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
    socket?.terminate();
    for (const client of registry.clients) client.terminate();
    registry.close();
    simple.close();
    // app.exit closes the test windows. Destroying the last one first would
    // start product shutdown and could replace the assertion status with quit(0).
    app.exit(process.exitCode === 1 ? 1 : 0);
  }
}
void run().catch((error) => {
  console.error(error);
  app.exit(1);
});
