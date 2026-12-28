const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pearspectiveDesktop', { show: () => ipcRenderer.send('pearspective:show') });
