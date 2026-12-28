const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('libreseek', {
  settings: call('settings'),
  chooseFolder: call('chooseFolder'),
  share: call('share'),
  stopSharing: call('stopSharing'),
  search: call('search'),
  download: call('download'),
  onStatus: (listener) => ipcRenderer.on('status', (_event, status) => listener(status)),
  onLog: (listener) => ipcRenderer.on('log', (_event, line) => listener(line)),
});
