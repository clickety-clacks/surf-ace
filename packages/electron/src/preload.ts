import { contextBridge, ipcRenderer } from "electron";
const guestPreloadPath = String(ipcRenderer.sendSync("surface:get-guest-preload-path"));

contextBridge.exposeInMainWorld("surfAce", {
  clearToast: (paneId: number) => ipcRenderer.send("surface:clear-toast", { paneId }),
  command: (payload: Record<string, unknown>) => ipcRenderer.send("surface:command", payload),
  openExternalUrl: (url: string) => ipcRenderer.send("surface:open-external-url", { url }),
  finishAnnotation: (payload: Record<string, unknown>) => ipcRenderer.invoke("surface:annotation-done", payload) as Promise<import("./annotation-done-state.js").AnnotationDoneState>,
  resizeSplit: (payload: Record<string, unknown>) => ipcRenderer.invoke("surface:resize-split", payload) as Promise<boolean>,
  captureAnnotationOpen: (paneId: number, openedAt: number) =>
    ipcRenderer.invoke("surface:annotation-open", { paneId, openedAt }) as Promise<boolean>,
  refreshBrowserFrame: (paneId: number) => ipcRenderer.invoke("surface:refresh-browser-frame", { paneId }) as Promise<boolean>,
  guestPreloadPath,
  getBootstrap: () => ipcRenderer.invoke("surface:get-bootstrap"),
  onBlockedStatus: (listener: (message: string | null) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, message: string | null) => listener(message);
    ipcRenderer.on("surface:blocked-status", wrapped);
    return () => ipcRenderer.removeListener("surface:blocked-status", wrapped);
  },
  setPanePresentation: (payload: Record<string, unknown>) => ipcRenderer.invoke("surface:pane-presentation", payload),
  onPanePresentationOwnership: (listener: (notice: unknown) => void) => {
    const wrapped = (_event: unknown, notice: unknown) => listener(notice);
    ipcRenderer.on("surface:pane-presentation-ownership", wrapped);
    return () => ipcRenderer.removeListener("surface:pane-presentation-ownership", wrapped);
  },
  onKeyboardIntent: (listener: (intent: unknown) => void) => {
    const wrapped = (_event: unknown, intent: unknown) => listener(intent);
    ipcRenderer.on("surface:keyboard-intent", wrapped);
    return () => ipcRenderer.removeListener("surface:keyboard-intent", wrapped);
  },
  onState: (listener: (state: unknown) => void) => {
    const wrapped = (_event: unknown, state: unknown) => listener(state);
    ipcRenderer.on("surface:state", wrapped);
    return () => ipcRenderer.removeListener("surface:state", wrapped);
  },
  reportOverlayRegions: (payload: Record<string, unknown>) => ipcRenderer.send("surface:overlay-regions", payload),
  reportPage: (payload: Record<string, unknown>) => ipcRenderer.send("surface:page", payload),
  reportRendererDiagnostic: (payload: Record<string, unknown>) => ipcRenderer.send("surface:renderer-diagnostic", payload),
  reportSnapshot: (payload: Record<string, unknown>) => ipcRenderer.send("surface:snapshot", payload),
});

declare global {
  interface Window {
    surfAce: {
      clearToast: (paneId: number) => void;
      command: (payload: Record<string, unknown>) => void;
      openExternalUrl: (url: string) => void;
      finishAnnotation: (payload: Record<string, unknown>) => Promise<import("./annotation-done-state.js").AnnotationDoneState>;
      resizeSplit: (payload: Record<string, unknown>) => Promise<boolean>;
      captureAnnotationOpen: (paneId: number, openedAt: number) => Promise<boolean>;
      refreshBrowserFrame: (paneId: number) => Promise<boolean>;
      guestPreloadPath: string;
      getBootstrap: () => Promise<unknown>;
      onBlockedStatus: (listener: (message: string | null) => void) => () => void;
      setPanePresentation: (payload: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; revision?: number; authorityRevision?: number; presentationCleared?: boolean; presentationBlocked?: boolean }>;
      onPanePresentationOwnership: (listener: (notice: unknown) => void) => () => void;
      onKeyboardIntent: (listener: (intent: unknown) => void) => () => void;
      onState: (listener: (state: unknown) => void) => () => void;
      reportOverlayRegions: (payload: Record<string, unknown>) => void;
      reportPage: (payload: Record<string, unknown>) => void;
      reportRendererDiagnostic: (payload: Record<string, unknown>) => void;
      reportSnapshot: (payload: Record<string, unknown>) => void;
    };
  }
}
