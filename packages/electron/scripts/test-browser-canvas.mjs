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
  onKeyboardIntent:callback=>{window.fixtureKeyboard=callback},
  command:command=>window.fixtureCommands.push(command),
  reportSnapshot(){},reportOverlayRegions(){},reportRendererDiagnostic(){},clearToast(){},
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
  reference = new BrowserWindow({ width: 1100, height: 760, show: true });
  await win.loadFile(path.join(packageDir, "dist/renderer/index.html"));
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
        const state=window.fixtureState;const pane=state.panes[0];
        pane.content={content:${JSON.stringify(isURL ? {url} : {html:value})},contentId:${JSON.stringify(label)},contentType:${JSON.stringify(isURL ? 'browser_url' : 'html')},reloadable:false,renderVersion:++pane.content.renderVersion,revision:++pane.content.revision};
        window.fixtureStateUpdate(state);
      })()`);
      let guest;
      for (let n=0;n<200;n++) {
        await pause(100);
        const id = await win.webContents.executeJavaScript(`(() => {const v=document.querySelector('webview');return v?.dataset.guestReady==='true'?v.getWebContentsId():null})()`);
        guest = id ? webContents.fromId(id) : null;
        if (guest && !guest.isLoading() && (await guest.executeJavaScript('document.readyState'))==='complete') break;
      }
      assert.ok(guest && !guest.isLoading(), label + " loaded");
      await reference.loadURL(url);
      await pause(2000);
      const paneImage = await guest.capturePage();
      const referenceImage = await reference.webContents.capturePage();
      const corner = image => [...image.crop({x:image.getSize().width-2,y:image.getSize().height-2,width:1,height:1}).toBitmap()];
      const actual = corner(paneImage), expected = corner(referenceImage);
      assert.deepEqual(actual, expected, label + " default canvas matches Chromium");
      if (name==='plain') assert.ok(actual[0]>240, label + " white canvas");
      if (name==='dark-scheme') assert.ok(actual[0]<60, label + " dark canvas");
      await fs.writeFile(path.join(output, `pane-${label}.png`), (await win.webContents.capturePage()).toPNG());
      await fs.writeFile(path.join(output, `browser-${label}.png`), referenceImage.toPNG());
      results.push({label,actual,expected,title:await guest.getTitle()});
    }
  }
  await fs.writeFile(path.join(output, "results.json"), JSON.stringify(results,null,2));
  console.log(JSON.stringify({passed:true,output,results}));
} catch (error) { console.error(error); process.exitCode=1; }
finally { clearTimeout(watchdog); win?.destroy(); reference?.destroy(); app.exit(process.exitCode || 0); }

}
void run();
