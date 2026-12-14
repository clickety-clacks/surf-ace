const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("localEdit", (edit) => ipcRenderer.invoke("demo-local-edit", edit));
