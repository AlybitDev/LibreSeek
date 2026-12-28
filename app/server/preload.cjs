const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('server', {
  state: () => ipcRenderer.invoke('state'),
  start: (port) => ipcRenderer.invoke('start', port),
  stop: () => ipcRenderer.invoke('stop'),
});
