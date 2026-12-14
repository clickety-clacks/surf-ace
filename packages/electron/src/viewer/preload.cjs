const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("localEdit", (edit) => ipcRenderer.invoke("surf-ace-local-edit", edit));
contextBridge.exposeInMainWorld("draw", (command) => ipcRenderer.invoke("surf-ace-drawing", command));
contextBridge.exposeInMainWorld("popOut", (command) => ipcRenderer.send("surf-ace-pop-out", command));
