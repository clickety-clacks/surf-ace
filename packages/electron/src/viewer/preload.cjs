const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("localEdit", (edit) => ipcRenderer.invoke("surf-ace-local-edit", edit));
contextBridge.exposeInMainWorld("draw", (command) => ipcRenderer.invoke("surf-ace-drawing", command));
contextBridge.exposeInMainWorld("overlaySize", (size) => ipcRenderer.send("surf-ace-overlay-size", size));
contextBridge.exposeInMainWorld("overlayAction", (action) => ipcRenderer.send("surf-ace-overlay-action", action));
