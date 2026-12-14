const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("localEdit", (edit) => ipcRenderer.invoke("surf-ace-local-edit", edit));
contextBridge.exposeInMainWorld("draw", (command) => ipcRenderer.invoke("surf-ace-drawing", command));
