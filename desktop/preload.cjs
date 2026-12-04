'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bioInfoBuddyDesktop', {
  platform: process.platform === 'win32' ? 'windows' : 'macos',
  installEnvironment: id => ipcRenderer.invoke('environment:install', id),
  runner: {
    listEnvironments: () => ipcRenderer.invoke('runner:listEnvironments'),
    beginInputs: conversationId => ipcRenderer.invoke('runner:beginInputs', conversationId),
    appendInput: (id, conversationId, part) => ipcRenderer.invoke('runner:appendInput', id, conversationId, part),
    discardInputs: (id, conversationId) => ipcRenderer.invoke('runner:discardInputs', id, conversationId),
    start: request => ipcRenderer.invoke('runner:start', request),
    get: id => ipcRenderer.invoke('runner:get', id),
    stop: id => ipcRenderer.invoke('runner:stop', id),
    list: conversationId => ipcRenderer.invoke('runner:list', conversationId),
    readArtifact: (id, name) => ipcRenderer.invoke('runner:readArtifact', id, name),
    saveArtifact: (id, name) => ipcRenderer.invoke('runner:saveArtifact', id, name),
  },
});
