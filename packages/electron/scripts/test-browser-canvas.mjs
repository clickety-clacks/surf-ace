// Render the production pane renderer and ordinary Chromium windows side by side.
// SURF_ACE_CANVAS_ACCEPTANCE_URL optionally adds a reachable sign-in site.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, nativeTheme, webContents } from "electron";
const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "surf-ace-canvas-"));
app.setPath("userData", path.join(scratch, "profile"));
const output = process.env.SURF_ACE_CANVAS_OUTPUT || path.join(scratch, "evidence");
await fs.mkdir(output, { recursive: true });
const pane = {
  paneId: 1,
  label: "1",
  displayId: "canvas-fixture",
  visibleAddress: "data:canvas-fixture",
  activeKeyboardPane: true,
  annotationBorderVisible: false,
  drawings: [],
  externalNative: false,
  flushInFlight: false,
  showDone: false,
  toast: null,
  canGoBack: false,
  canGoForward: false,
  name: null,
  ownerName: null,
  provenance: null,
  provenanceName: null,
  content: {
    content: { url: "about:blank" },
    contentId: "canvas-fixture",
    contentType: "browser_url",
    reloadable: false,
    renderVersion: 1,
    revision: 1,
  },
};
const state = {
  connectionBar: "disconnected",
  geometryRevision: 1,
  topologyRevision: 1,
  surfaceEpoch: "private-canvas-fixture",
  surfaceId: "private-canvas-fixture",
  windowLabel: "private-canvas-fixture",
  name: "Private browser canvas fixture",
  providerName: null,
  panes: [pane],
  viewport: { height: 760, width: 1100, scale: 1 },
  layout: { type: "pane", paneId: 1, weight: 1 },
};

const preloadPath = path.join(scratch, "fixture-preload.cjs");
await fs.writeFile(preloadPath, `window.fixtureState=${JSON.stringify(state)};
window.fixtureCommands=[];
window.surfAce={
  guestPreloadPath:${JSON.stringify(path.join(packageDir, "dist/guest-preload.cjs"))},
  getBootstrap:async()=>({state:window.fixtureState,surfaceId:'private-canvas-fixture'}),
  onState:callback=>{window.fixtureStateUpdate=callback},
  onBlockedStatus(){},onPanePresentationOwnership(){},
  onKeyboardIntent:callback=>{window.fixtureKeyboard=callback},
  command:command=>window.fixtureCommands.push(command),
  reportPage(){},reportSnapshot(){},reportOverlayRegions(){},reportRendererDiagnostic(){},clearToast(){},
};`);


const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let win, reference;
const results = [];
const watchdog = setTimeout(() => { console.error("Canvas acceptance timed out"); app.exit(1); }, 180_000);
async function run() {
try {
  console.log("Waiting for app readiness");
  await app.whenReady();
  console.log("App ready");
  win = new BrowserWindow({ width: 1100, height: 760, show: true,
    webPreferences: { preload: preloadPath, webviewTag: true, contextIsolation: false, sandbox: false, backgroundThrottling: false }});
  win.webContents.on("did-attach-webview", (_event, guest) => guest.setBackgroundThrottling(false));
  win.webContents.on("console-message", (event) => console.log("renderer:", event.message));
  reference = new BrowserWindow({ width: 1100, height: 760, show: true });
  await win.loadFile(path.join(packageDir, "dist/renderer/index.html"));
  for (let n=0;n<100;n++) {
    if (await win.webContents.executeJavaScript("typeof window.fixtureStateUpdate === 'function'")) break;
    await pause(100);
  }
  assert.ok(await win.webContents.executeJavaScript("typeof window.fixtureStateUpdate === 'function'"), "renderer subscribed");
  const plain = "<!doctype html><html><body><h1>Ordinary document</h1><p>Dark text with no author background.</p></body></html>";
  const dark = "<!doctype html><html><head><style>:root{color-scheme:dark}</style></head><body><h1>Dark canvas</h1><p>No author background.</p></body></html>";
  const pages = [["plain", plain, false], ["dark-scheme", dark, false],
    ["standard-site", "https://www.w3.org/History/19921103-hypertext/hypertext/WWW/TheProject.html", true]];
  if (process.env.SURF_ACE_CANVAS_ACCEPTANCE_URL) pages.push(["sign-in", process.env.SURF_ACE_CANVAS_ACCEPTANCE_URL, true]);
  for (const theme of ["light", "dark"]) {
    nativeTheme.themeSource = theme;
    for (const [name, value, isURL] of pages) {
      const url = isURL ? value : `data:text/html;charset=utf-8,${encodeURIComponent(value)}`;
      const label = `${theme}-${name}`;
      await win.webContents.executeJavaScript(`(() => {
        const state=structuredClone(window.fixtureState);const pane=state.panes[0];
        pane.content={content:${JSON.stringify(isURL ? {url} : {html:value})},contentId:${JSON.stringify(label)},contentType:${JSON.stringify(isURL ? 'browser_url' : 'html')},reloadable:false,renderVersion:++pane.content.renderVersion,revision:++pane.content.revision};
        window.fixtureState=state;window.fixtureStateUpdate(state);
      })()`);
      let guest;
      for (let n=0;n<200;n++) {
        await pause(100);
        const id = await win.webContents.executeJavaScript(`(() => {const v=document.querySelector('webview');return v?.dataset.guestReady==='true'?v.getWebContentsId():null})()`);
        guest = id ? webContents.fromId(id) : null;
        if (guest && guest.getURL() !== 'about:blank' && !guest.isLoading() && (await guest.executeJavaScript('document.readyState'))==='complete') break;
      }
      assert.ok(guest && guest.getURL() !== "about:blank" && !guest.isLoading(), label + " loaded");
      const text = await guest.executeJavaScript("document.body.innerText");
      assert.match(text, name === "sign-in" ? /Sign in/ : name === "standard-site" ? /World Wide Web/ : name === "plain" ? /Ordinary document/ : /Dark canvas/, label);
      await reference.loadURL(url);
      win.show(); win.focus();
      await pause(1000);
      const hostImage = await win.webContents.capturePage();
      reference.show(); reference.focus();
      await pause(1000);
      const referenceImage = await reference.webContents.capturePage();
      await fs.writeFile(path.join(output, `pane-${label}.png`), hostImage.toPNG());
      await fs.writeFile(path.join(output, `browser-${label}.png`), referenceImage.toPNG());
      // Sample the composed pane: transformed guest capturePage can return an
      // empty transparent image even though the host is visibly rendering it.
      const canvas = image => [...image.crop({x:Math.floor(image.getSize().width*0.9),y:Math.floor(image.getSize().height*0.5),width:1,height:1}).toBitmap()];
      const actual = canvas(hostImage), expected = canvas(referenceImage);
      console.log(JSON.stringify({label, actual, expected, title: guest.getTitle()}));
      assert.deepEqual(actual, expected, label + " default canvas matches Chromium");
      if (name==='plain') assert.ok(actual[0]>240, label + " white canvas");
      if (name==='dark-scheme') assert.ok(actual[0]<60, label + " dark canvas");

      results.push({label,actual,expected,title:await guest.getTitle()});
    }
  }
  await fs.writeFile(path.join(output, "results.json"), JSON.stringify(results,null,2));
  console.log(JSON.stringify({passed:true,output,results}));
} catch (error) { console.error(error); process.exitCode=1; }
finally {
  clearTimeout(watchdog); win?.destroy(); reference?.destroy();
  await fs.rm(scratch, { recursive: true, force: true });
  app.exit(process.exitCode || 0);
}

}
void run();
