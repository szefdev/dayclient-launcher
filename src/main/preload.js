'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const METHODS = [
  'init', 'login', 'logout', 'selectAccount', 'skin', 'skinsList', 'skinsAddFile', 'skinsAddPlayer', 'skinsSlim', 'skinsRemove', 'skinsWear',
  'instancesCreate', 'instancesSelect', 'instancesRename', 'instancesRemove', 'pickBackground', 'play', 'repair', 'saveSettings', 'openFolder', 'chooseGameDir', 'checkDefaultGameDir', 'changeGameDir',
  'modsList', 'modsSearch', 'modsInstall', 'modsUpdate', 'modsToggle', 'modsRemove', 'modsAddFile', 'openModPage', 'installUpdate',
  'resourcesList', 'resourcesInstall', 'resourcesUpdate', 'resourcesToggle', 'resourcesRemove', 'resourcesAddFile',
  'modpackCurrent', 'modpackInstall', 'modpackUpdate', 'modpackRemove',
  'newsList', 'adminUnlock', 'adminTokenPage', 'adminConnect', 'adminDisconnect', 'newsPickImage', 'newsSave', 'newsRemove',
  'importInstances', 'importPickFolder', 'importList', 'importMods',
];
const EVENTS = ['state', 'accounts', 'crash', 'update', 'import'];

const api = Object.fromEntries(METHODS.map((name) => [name, async (...args) => {
  const { data, error } = await ipcRenderer.invoke(name, ...args);
  if (error) throw new Error(error);
  return data;
}]));
api.on = (event, callback) => {
  if (EVENTS.includes(event)) ipcRenderer.on(event, (_e, data) => callback(data));
};
contextBridge.exposeInMainWorld('launcher', api);
