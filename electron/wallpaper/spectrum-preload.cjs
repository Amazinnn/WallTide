const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('spectrumHost', {
  listen: callback => ipcRenderer.on('spectrum:frame', (_event, frame) => callback(frame)),
  background: callback => ipcRenderer.on('spectrum:background', (_event, bytes) => callback(bytes)),
  painted: (active, opacity) => ipcRenderer.send('spectrum:painted', active, opacity),
  failed: error => ipcRenderer.send('spectrum:failed', error)
})
