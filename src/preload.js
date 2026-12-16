const { contextBridge, ipcRenderer } = require('electron');

const call = async (ch, ...args) => {
  const r = await ipcRenderer.invoke(ch, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

contextBridge.exposeInMainWorld('api', {
  getState: () => call('getState'),
  saveSettings: (patch) => call('saveSettings', patch),
  clearSecretSetting: (k) => call('clearSecretSetting', k),
  pickVideo: () => call('pickVideo'),
  connectAccount: (platform, fields) => call('connectAccount', platform, fields),
  testAccount: (id) => call('testAccount', id),
  removeAccount: (id) => call('removeAccount', id),
  updateAccount: (id, patch) => call('updateAccount', id, patch),
  enqueue: (post) => call('enqueue', post),
  retryJob: (id) => call('retryJob', id),
  cancelJob: (id) => call('cancelJob', id),
  cancelPost: (id) => call('cancelPost', id),
  clearFinished: () => call('clearFinished'),
  openExternal: (url) => call('openExternal', url),
  showFile: (p) => call('showFile', p),
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
});
