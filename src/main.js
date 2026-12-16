const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, Notification, safeStorage, net, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Store } = require('./store');
const { Scheduler } = require('./scheduler');
const platforms = require('./platforms');
const { probe } = require('./util/media');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win = null;
  let tray = null;
  let quitting = false;
  let store;
  let scheduler;

  const ICON = path.join(__dirname, '..', 'assets', 'icon.png');

  function showWindow() {
    if (!win) createWindow();
    win.show();
    win.focus();
  }

  function createWindow() {
    win = new BrowserWindow({
      width: 1120,
      height: 800,
      minWidth: 860,
      minHeight: 600,
      title: 'Reel Poster',
      icon: ICON,
      backgroundColor: '#0f1115',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    win.on('close', (e) => {
      const pending = store.state.jobs.some((j) => j.status === 'queued' || j.status === 'running');
      if (!quitting && store.state.settings.closeToTray && pending) {
        e.preventDefault();
        win.hide();
        notify('Reel Poster is still running', 'Queued posts will go out on schedule. Use the tray icon (or launch the app again) to reopen it.');
      }
    });
    win.on('closed', () => {
      win = null;
    });
  }

  function createTray() {
    try {
      tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 22, height: 22 }));
      tray.setToolTip('Reel Poster');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: 'Open Reel Poster', click: showWindow },
        { type: 'separator' },
        { label: 'Quit (stops scheduled posts)', click: () => { quitting = true; app.quit(); } },
      ]));
      tray.on('click', showWindow);
    } catch {
      tray = null;
    }
  }

  function notify(title, body) {
    if (Notification.isSupported()) new Notification({ title, body, icon: ICON }).show();
  }

  // ---- state for the UI ----
  function publicState() {
    const s = store.state;
    const settings = store.getPublicSettings();
    return {
      settings,
      encrypted: store.encrypted,
      accounts: s.accounts,
      posts: s.posts,
      jobs: s.jobs,
      platforms: platforms.list.map((p) => ({ id: p.id, label: p.label, captionLimit: p.captionLimit, connectKind: p.connectKind })),
      redirectUris: {
        x: `http://127.0.0.1:${settings.oauthPort}/callback`,
        tiktok: `http://127.0.0.1:${settings.oauthPort}/callback/`,
      },
      tiktokPrivacyLevels: platforms.byId.tiktok.PRIVACY_LEVELS,
      now: Date.now(),
    };
  }

  function broadcast() {
    if (win && !win.isDestroyed()) win.webContents.send('state', publicState());
  }

  function ctxFor(account) {
    return {
      account,
      settings: store.getSettings(),
      secrets: { ...store.getAccountSecrets(account.id) },
      saveSecrets: (val) => store.setAccountSecrets(account.id, val),
      netFetch: (url, opts) => net.fetch(url, opts),
      openExternal: (url) => shell.openExternal(url),
    };
  }

  async function runJob(job, { progress }) {
    const account = store.state.accounts.find((a) => a.id === job.accountId);
    if (!account) throw new Error('Account was removed.');
    const post = store.state.posts.find((p) => p.id === job.postId);
    if (!post) throw new Error('Post data missing.');
    const platform = platforms.byId[job.platform];
    const caption = (post.overrides?.[job.platform] || '').trim() || post.caption || '';
    if ([...new Intl.Segmenter().segment(caption)].length > platform.captionLimit) {
      throw new Error(`Caption is longer than ${platform.label}'s ${platform.captionLimit}-character limit. Add a shorter ${platform.label} caption and retry.`);
    }
    if (!fs.existsSync(post.videoPath)) throw new Error(`Video file not found: ${post.videoPath}`);
    progress('Reading video…');
    const buffer = await fs.promises.readFile(post.videoPath);
    return platform.post({ ...ctxFor(account), buffer, videoPath: post.videoPath, caption, media: post.media, progress });
  }

  function addAccounts(platformId, found) {
    const added = [];
    for (const f of found) {
      let acc = store.state.accounts.find((a) => a.platform === platformId && a.externalId && a.externalId === f.externalId);
      if (acc) {
        Object.assign(acc, { name: f.name, meta: f.meta, options: { ...(acc.options || {}), ...(f.options || {}) } });
      } else {
        acc = { id: crypto.randomUUID(), platform: platformId, name: f.name, externalId: f.externalId, meta: f.meta, options: f.options || {}, addedAt: Date.now() };
        store.state.accounts.push(acc);
      }
      store.setAccountSecrets(acc.id, f.secrets);
      added.push(acc.name);
    }
    store.save();
    broadcast();
    return added;
  }

  // ---- IPC ----
  const handle = (ch, fn) => ipcMain.handle(ch, async (_e, ...args) => {
    try {
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  function registerIpc() {
    handle('getState', () => publicState());
    handle('saveSettings', (patch) => { store.updateSettings(patch); broadcast(); });
    handle('clearSecretSetting', (k) => { store.clearSecretSetting(k); broadcast(); });

    handle('pickVideo', async () => {
      const r = await dialog.showOpenDialog(win, {
        title: 'Choose a reel',
        properties: ['openFile'],
        filters: [{ name: 'Video', extensions: ['mp4', 'mov', 'm4v', 'webm'] }],
      });
      if (r.canceled || !r.filePaths[0]) return null;
      const file = r.filePaths[0];
      const stat = await fs.promises.stat(file);
      return { path: file, name: path.basename(file), size: stat.size, media: await probe(file) };
    });

    handle('connectAccount', async (platformId, fields = {}) => {
      const p = platforms.byId[platformId];
      const found = await p.connect({ settings: store.getSettings(), fields, openExternal: (u) => shell.openExternal(u), netFetch: (u, o) => net.fetch(u, o) });
      return addAccounts(platformId, found);
    });

    handle('testAccount', async (id) => {
      const account = store.state.accounts.find((a) => a.id === id);
      return platforms.byId[account.platform].test(ctxFor(account));
    });

    handle('removeAccount', (id) => {
      scheduler.cancelForAccount(id);
      store.state.accounts = store.state.accounts.filter((a) => a.id !== id);
      store.deleteAccountSecrets(id);
      store.save();
      broadcast();
    });

    handle('updateAccount', (id, patch) => {
      const acc = store.state.accounts.find((a) => a.id === id);
      if (patch.label !== undefined) acc.label = patch.label;
      if (patch.options) acc.options = { ...(acc.options || {}), ...patch.options };
      store.save();
      broadcast();
    });

    handle('enqueue', (p) => {
      if (!p.videoPath || !fs.existsSync(p.videoPath)) throw new Error('Choose a video file first.');
      const r = scheduler.enqueue(p);
      return r.jobs.length;
    });
    handle('retryJob', (id) => scheduler.retry(id));
    handle('cancelJob', (id) => scheduler.cancel(id));
    handle('cancelPost', (postId) => {
      for (const j of store.state.jobs) if (j.postId === postId && j.status === 'queued') scheduler.cancel(j.id);
    });
    handle('clearFinished', () => scheduler.clearFinished());
    handle('openExternal', (url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); });
    handle('showFile', (p) => shell.showItemInFolder(p));
  }

  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    store = new Store(app.getPath('userData'), safeStorage);
    const accountName = (id) => store.state.accounts.find((a) => a.id === id)?.name || 'account';
    scheduler = new Scheduler({ store, runJob });
    scheduler.on('change', broadcast);
    scheduler.on('job-done', (j) => notify(`Posted to ${platforms.byId[j.platform].label}`, accountName(j.accountId)));
    scheduler.on('job-failed', (j) => notify(`${platforms.byId[j.platform].label} post failed`, `${accountName(j.accountId)}: ${j.error}`.slice(0, 250)));
    registerIpc();
    createWindow();
    createTray();
    scheduler.start();
  });

  app.on('before-quit', () => { quitting = true; });
  app.on('window-all-closed', () => {
    const pending = store?.state.jobs.some((j) => j.status === 'queued' || j.status === 'running');
    if (!(store?.state.settings.closeToTray && pending)) app.quit();
  });
  app.on('activate', showWindow);
}
