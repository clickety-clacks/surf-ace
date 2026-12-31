const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("notes", {
  command: command => ipcRenderer.invoke("surf-ace-notes", command),
  closing: callback => ipcRenderer.on("surf-ace-notes-close", callback),
  changed: callback => ipcRenderer.on("surf-ace-notes-state", (_event, state) => callback(state)),
});
