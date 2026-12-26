'use strict';
const { app, BrowserWindow, ipcMain, net, safeStorage, session, shell, dialog, Menu } = require('electron');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const download = require('./download');
const game = require('./game');
const auth = require('./auth');
const { ModManager, search, PAGE_SIZE } = require('./mods');
const { startGame, logPath } = require('./runner');
const { createUpdater, fileLogger } = require('./updater');

const ICON = path.join(__dirname, '../renderer/icon.png');
const ROOT = process.env.DAYCLIENT_ROOT || path.join(app.getPath('appData'), '.dayclient');
const BUNDLED_MODS = app.isPackaged
  ? path.join(process.resourcesPath, 'mods')
  : path.join(__dirname, '../../resources/mods');
const dirs = game.layout(ROOT);
const files = { settings: path.join(ROOT, 'settings.json'), account: path.join(ROOT, 'account.bin') };
const mods = new ModManager({ root: ROOT, modsDir: dirs.mods, bundledDir: BUNDLED_MODS });

const maxMemory = Math.max(2048, Math.floor(os.totalmem() / 1024 / 1024 / 512) * 512 - 1024);
let window = null;
let account = null;
let settings = { memoryMb: game.defaultMemoryMb(), hideOnLaunch: true };
let state = { phase: 'idle' }; // idle | preparing | starting | running
let working = 0; // trwające polecenia z okna, np. logowanie albo instalacja moda
let updater = null;
let update = { phase: 'none' }; // none | downloading | ready | installing

const send = (channel, data) => {
  if (window && !window.isDestroyed()) window.webContents.send(channel, data);
};
const setState = (next) => {
  state = next;
  send('state', state);
  updater?.installWhenIdle();
};
const onProgress = (progress) => setState({ phase: 'preparing', ...progress });

async function writeAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(`${file}.tmp`, data);
  await fsp.rename(`${file}.tmp`, file);
}

async function loadState() {
  try {
    applySettings(JSON.parse(await fsp.readFile(files.settings, 'utf8')));
  } catch { /* pierwsze uruchomienie */ }
  try {
    account = JSON.parse(safeStorage.decryptString(await fsp.readFile(files.account)));
  } catch { /* brak konta */ }
}

function applySettings(input) {
  const memory = Math.round(Number(input.memoryMb) / 512) * 512;
  if (Number.isFinite(memory)) settings.memoryMb = Math.max(2048, Math.min(maxMemory, memory));
  if (typeof input.hideOnLaunch === 'boolean') settings.hideOnLaunch = input.hideOnLaunch;
}

async function setAccount(next) {
  account = next;
  if (!next) await fsp.rm(files.account, { force: true });
  // Bez systemowego szyfrowania konto żyje tylko do zamknięcia launchera.
  else if (safeStorage.isEncryptionAvailable()) {
    await writeAtomic(files.account, safeStorage.encryptString(JSON.stringify(next)));
  }
  send('account', publicAccount());
}

const publicAccount = () => account && { id: account.id, name: account.name };

/** Okno logowania Microsoft w osobnej, nietrwałej sesji. */
function askForCode() {
  return new Promise((resolve, reject) => {
    const popup = new BrowserWindow({
      parent: window, modal: true, width: 520, height: 680, title: 'Logowanie Microsoft', icon: ICON,
      autoHideMenuBar: true, backgroundColor: '#ffffff',
      webPreferences: { partition: `login-${Date.now()}`, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    let done = false;
    const check = (event, url) => {
      const result = auth.parseRedirect(url);
      if (!result || done) return;
      done = true;
      event.preventDefault?.();
      setImmediate(() => popup.destroy());
      if (result.code) resolve(result.code);
      else if (result.error === 'access_denied') resolve(null);
      else reject(new auth.AuthError(`Microsoft zwrócił błąd: ${result.error}`));
    };
    popup.webContents.on('will-redirect', check);
    popup.webContents.on('will-navigate', check);
    popup.webContents.on('did-navigate', check);
    popup.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://')) shell.openExternal(url);
      return { action: 'deny' };
    });
    popup.on('closed', () => { if (!done) { done = true; resolve(null); } });
    popup.loadURL(auth.authorizeUrl()).catch((e) => {
      if (done || e.code === 'ERR_ABORTED') return;
      done = true;
      popup.destroy();
      reject(new Error('Nie udało się otworzyć strony logowania. Sprawdź internet.'));
    });
  });
}

async function login() {
  const code = await askForCode();
  if (code) await setAccount(await auth.loginWithCode(code));
  return publicAccount();
}

async function refreshAccount() {
  if (!account) throw new Error('Najpierw zaloguj się kontem Microsoft.');
  try {
    const fresh = await auth.freshAccount(account);
    if (fresh !== account) await setAccount(fresh);
  } catch (e) {
    if (e.relogin) await setAccount(null);
    throw e;
  }
}

function busyGuard() {
  if (update.phase === 'installing') throw new Error('Launcher właśnie się aktualizuje.');
  if (state.phase !== 'idle') throw new Error('Poczekaj, aż gra się zakończy albo skończy się pobieranie.');
}

async function prepare(deep) {
  const install = await game.installGame(ROOT, { onProgress, deep });
  await mods.ensureRequired(onProgress);
  return install;
}

async function play() {
  busyGuard();
  onProgress({ label: 'Sprawdzam konto', percent: null });
  try {
    await refreshAccount();
    const install = await prepare(false);
    const command = game.buildCommand(install, {
      account, memoryMb: settings.memoryMb, launcherVersion: app.getVersion(),
    });
    setState({ phase: 'starting' });
    startGame(command, logPath(dirs), {
      onReady: () => {
        setState({ phase: 'running' });
        if (settings.hideOnLaunch) window?.hide();
      },
      onExit: ({ code, error, ready, log }) => {
        setState({ phase: 'idle' });
        const failed = error || code !== 0 || !ready;
        if (failed) send('crash', { message: error ? error.message : code === null ? 'Gra została przerwana.' : `Kod wyjścia: ${code}`, log });
        window?.show();
      },
    });
  } catch (e) {
    setState({ phase: 'idle' });
    throw e;
  }
}

async function repair() {
  busyGuard();
  try {
    await prepare(true);
  } finally {
    setState({ phase: 'idle' });
  }
}

/** Zmiana plików modów w trakcie gry kończy się błędem, bo Windows blokuje otwarte pliki. */
const whenIdle = (fn) => async (...args) => { busyGuard(); return fn(...args); };

const FOLDERS = { game: dirs.instance, mods: dirs.mods, logs: dirs.logs };

const handlers = {
  init: async () => ({
    version: app.getVersion(), mcVersion: game.MC_VERSION, account: publicAccount(), settings, state, update, maxMemory, pageSize: PAGE_SIZE,
  }),
  login,
  logout: () => setAccount(null),
  play,
  repair,
  saveSettings: async (input) => {
    applySettings(input || {});
    await writeAtomic(files.settings, JSON.stringify(settings, null, 2));
    return settings;
  },
  openFolder: async (name) => {
    const folder = Object.hasOwn(FOLDERS, name) ? FOLDERS[name] : null;
    if (!folder) throw new Error('Nieznany folder');
    await fsp.mkdir(folder, { recursive: true });
    await shell.openPath(folder);
  },
  modsList: () => mods.list(),
  modsSearch: (query) => search(query || {}),
  modsInstall: whenIdle((id) => mods.install(String(id))),
  modsUpdate: whenIdle(() => mods.updateAll()),
  modsToggle: whenIdle((file, enabled) => mods.setEnabled(String(file), Boolean(enabled))),
  modsRemove: whenIdle((file) => mods.remove(String(file))),
  modsAddFile: whenIdle(async () => {
    const picked = await dialog.showOpenDialog(window, {
      title: 'Wybierz pliki modów', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Mody', extensions: ['jar'] }],
    });
    const result = { added: [], warnings: [] };
    for (const file of picked.filePaths) {
      const { added, warnings } = await mods.addLocal(file);
      result.added.push(...added);
      result.warnings.push(...warnings);
    }
    return result;
  }),
  installUpdate: async () => updater?.install(),
  openModPage: async (slug) => {
    if (!/^[\w!@$()`.+,"\-']{1,64}$/.test(String(slug))) throw new Error('Nieprawidłowy mod');
    await shell.openExternal(`https://modrinth.com/mod/${encodeURIComponent(slug)}`);
  },
};

for (const [name, handler] of Object.entries(handlers)) {
  ipcMain.handle(name, async (event, ...args) => {
    if (event.sender !== window?.webContents) return { error: 'Niedozwolone' };
    const counts = name !== 'installUpdate';
    if (counts) working++;
    try {
      return { data: await handler(...args) };
    } catch (e) {
      console.error(`[${name}]`, e);
      return { error: e instanceof TypeError && /fetch/.test(e.message) ? 'Brak połączenia z internetem.' : friendly(e) };
    } finally {
      if (counts) working--;
      updater?.installWhenIdle();
    }
  });
}

function friendly(e) {
  if (/net::ERR_(INTERNET|NAME|CONNECTION|NETWORK|ADDRESS|PROXY|TUNNEL)/.test(e.message)) return 'Brak połączenia z serwerem. Sprawdź internet i spróbuj ponownie.';
  if (e.name === 'TimeoutError') return 'Serwer nie odpowiada. Spróbuj ponownie za chwilę.';
  if (e.code === 'ENOSPC') return 'Brakuje miejsca na dysku.';
  if (e.code === 'EBUSY' || e.code === 'EPERM') return 'Plik jest używany przez inny program. Zamknij Minecrafta i spróbuj ponownie.';
  return e.message;
}

function startUpdater() {
  if (!app.isPackaged || process.platform !== 'win32') return;
  const { autoUpdater } = require('electron-updater');
  autoUpdater.logger = fileLogger(path.join(dirs.logs, 'update.log'));
  updater = createUpdater({
    autoUpdater,
    attemptFile: path.join(ROOT, 'update-attempt'),
    isIdle: () => state.phase === 'idle' && working === 0,
    onStatus: (next) => {
      update = { ...(next.phase === 'none' ? {} : update), ...next };
      send('update', update);
    },
  });
  updater.start();
}

function createWindow() {
  window = new BrowserWindow({
    width: 1040, height: 680, minWidth: 820, minHeight: 560, title: 'DayClient Launcher', icon: ICON,
    backgroundColor: '#151925', autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (e) => e.preventDefault());
  window.on('closed', () => { window = null; });
  window.loadFile(path.join(__dirname, '../renderer/index.html'));
}

app.setAppUserModelId('eu.dayclient.launcher');
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) return;
    window.show();
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    download.configure({ fetch: (url, options) => net.fetch(url, options), userAgent: `DayClient-Launcher/${app.getVersion()}` });
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    await loadState();
    createWindow();
    startUpdater();
  });
  app.on('window-all-closed', () => app.quit());
}
