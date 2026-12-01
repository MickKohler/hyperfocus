'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('hf', {
  getState: () => ipcRenderer.invoke('state:get'),
  pickPdf: () => ipcRenderer.invoke('pdf:pick'),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  openPdf: (pdfPath) => ipcRenderer.invoke('pdf:open', pdfPath),
  startSession: (args) => ipcRenderer.invoke('session:start', args),
  status: () => ipcRenderer.invoke('session:status'),
  savePage: (page) => ipcRenderer.send('session:page', page),
  exitCode: () => ipcRenderer.invoke('exit:code'),
  exitConfirm: (typed) => ipcRenderer.invoke('exit:confirm', typed),
  quit: () => ipcRenderer.send('app:quit'),
  onEnded: (cb) => ipcRenderer.on('session:ended', (_e, data) => cb(data)),
  chatSites: () => ipcRenderer.invoke('chat:sites'),
  chatOpen: (id) => ipcRenderer.invoke('chat:open', id),
  chatShow: (on) => ipcRenderer.send('chat:show', on),
  chatBounds: (rect) => ipcRenderer.send('chat:bounds', rect),
  chatNav: (what) => ipcRenderer.send('chat:nav', what),
  copyImage: (dataUrl) => ipcRenderer.invoke('chat:copyImage', dataUrl),
});
