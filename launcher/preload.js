const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("launcherApi", {
  minimize: () => ipcRenderer.invoke("window:minimize"),
  close: () => ipcRenderer.invoke("window:close"),
  getConfig: () => ipcRenderer.invoke("config:get"),
  saveConfig: (data) => ipcRenderer.invoke("config:save", data),
  pickGtaFolder: () => ipcRenderer.invoke("dialog:pickGta"),
  queryServer: () => ipcRenderer.invoke("server:query"),
  installCef: () => ipcRenderer.invoke("cef:install"),
  launchGame: () => ipcRenderer.invoke("game:launch"),
  openFolder: (p) => ipcRenderer.invoke("shell:openFolder", p),
  inspectDeps: () => ipcRenderer.invoke("deps:inspect"),
  autoFindGta: () => ipcRenderer.invoke("deps:autoFindGta"),
  installDep: (depId, forceOnline) => ipcRenderer.invoke("deps:installOne", depId, Boolean(forceOnline)),
  installAllDeps: () => ipcRenderer.invoke("deps:installAll"),
  autoUpdate: () => ipcRenderer.invoke("deps:autoUpdate"),
  cancelDeps: () => ipcRenderer.invoke("deps:cancel"),
  repairGame: (mode) => ipcRenderer.invoke("deps:repair", mode),
  onDepsProgress: (cb) => {
    ipcRenderer.removeAllListeners("deps:progress");
    ipcRenderer.on("deps:progress", (_evt, payload) => cb(payload));
  }
});
