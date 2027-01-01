'use strict';
const { app, BrowserWindow, ipcMain, nativeImage, net, safeStorage, session, shell, dialog, Menu } = require('electron');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const download = require('./download');
const game = require('./game');
const auth = require('./auth');
const { Accounts } = require('./accounts');
const { ModManager, search, PAGE_SIZE } = require('./mods');
const { ResourcePacks } = require('./resourcepacks');
const { ModpackManager } = require('./modpack');
const { startGame, logPath } = require('./runner');
const { createUpdater, fileLogger } = require('./updater');
const relocate = require('./relocate');
const { GitHub, checkPassword, TOKEN_PAGE } = require('./github');
const { News } = require('./news');
const { findInstances, modsFolder } = require('./launchers');
const { createPlaceTracker } = require('./place');
const discord = require('./discord');
const { Skins } = require('./skins');
const { Wardrobe } = require('./wardrobe');
const { Instances, VERSIONS, hasClient } = require('./instances');
const { t, setLanguage, LANGUAGES } = require('../renderer/i18n');

const DOWNLOAD_PAGE = 'https://github.com/szefdev/dayclient-launcher/releases/latest';
const ICON = path.join(__dirname, '../renderer/icon.png');
const ROOT = process.env.DAYCLIENT_ROOT || path.join(app.getPath('appData'), '.dayclient');
const BUNDLED_MODS = app.isPackaged
  ? path.join(process.resourcesPath, 'mods')
  : path.join(__dirname, '../../resources/mods');
// Ustawienia, konto i logi są zawsze w ROOT. Pliki gry gracz może trzymać gdzie indziej.
const files = {
  settings: path.join(ROOT, 'settings.json'), account: path.join(ROOT, 'account.bin'), admin: path.join(ROOT, 'admin.bin'),
  journal: path.join(ROOT, 'move.json'), background: path.join(ROOT, 'background.jpg'),
};
let dirs;
let mods;
let resources;
let modpack;
let gameInstances = new Instances(ROOT);
let managers = new Map(); // id instancji → jej mody, resource packi i modpack
async function useGameDir(root) {
  gameInstances = await new Instances(root).load();
  managers = new Map();
  useInstance();
}

/** Przełącza launcher na wybraną instancję. Trwająca praca na modach poprzedniej kończy się w jej folderze. */
function useInstance() {
  const instance = gameInstances.selected;
  dirs = { ...gameInstances.dirs(instance), logs: path.join(ROOT, 'launcher-logs') };
  if (!managers.has(instance.id)) {
    const own = { mods: new ModManager({
      root: dirs.home, modsDir: dirs.mods, bundledDir: hasClient(instance) ? BUNDLED_MODS : null, mcVersion: instance.version,
    }) };
    own.resources = new ResourcePacks({ instanceDir: dirs.instance, mods: own.mods });
    own.modpack = new ModpackManager({ root: dirs.home, instanceDir: dirs.instance, mods: own.mods, resources: own.resources });
    managers.set(instance.id, own);
  }
  ({ mods, resources, modpack } = managers.get(instance.id));
}
useInstance();

const maxMemory = Math.max(2048, Math.floor(os.totalmem() / 1024 / 1024 / 512) * 512 - 1024);
let window = null;
let accounts = new Accounts();
const THEMES = ['auto', 'dawn', 'day', 'dusk', 'night'];
const ACCENTS = ['auto', 'orange', 'red', 'pink', 'purple', 'blue', 'cyan', 'green', 'yellow'];
const BACKGROUNDS = ['world', 'own'];
let settings = { memoryMb: game.defaultMemoryMb(), hideOnLaunch: true, discord: true, theme: 'auto', accent: 'auto', background: 'world', language: 'pl', gameDir: ROOT };
let state = { phase: 'idle' }; // idle | preparing | starting | running
let working = 0; // trwające polecenia z okna, np. logowanie albo instalacja moda
let updater = null;
const discordStatus = discord.createDiscord();
let place = { kind: 'menu' }; // gdzie jest gracz, gdy gra działa
let placeSince = Date.now();
let placeKey = '';
const skins = new Skins(download.request);
const wardrobe = new Wardrobe({ dir: path.join(ROOT, 'skins'), request: download.request, isSlim });
const github = new GitHub();
const news = new News(github);
let admin = false; // czy podano hasło do panelu admina
let instances = []; // instancje innych launcherów, pokazane w oknie
let newsImage = null; // zdjęcie wybrane w panelu, jeszcze nieopublikowane
let stateLoaded;
const loaded = new Promise((resolve) => { stateLoaded = resolve; });
let update = { phase: 'none' }; // none | downloading | ready | installing

const send = (channel, data) => {
  if (window && !window.isDestroyed()) window.webContents.send(channel, data);
};
const setState = (next) => {
  state = next;
  send('state', state);
  showOnDiscord();
  updater?.installWhenIdle();
};
/** Czas na Discordzie liczy się od wejścia do launchera, gry, świata albo na serwer. */
function showOnDiscord() {
  const key = state.phase === 'running' ? JSON.stringify(place) : 'launcher';
  if (key !== placeKey) {
    placeKey = key;
    placeSince = Date.now();
  }
  if (settings.discord) discordStatus.show(discord.activity({ phase: state.phase, place, since: placeSince, mcVersion: gameInstances.selected.version }));
  else discordStatus.hide();
}
const onProgress = (progress) => setState({ phase: 'preparing', ...progress });

async function writeAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(`${file}.tmp`, data);
  await fsp.rename(`${file}.tmp`, file);
}

/** Tylko to, czego potrzebuje okno, żeby się otworzyć. Resztę wczytuje loadState. */
async function loadSettings() {
  let saved = null;
  try {
    saved = JSON.parse(await fsp.readFile(files.settings, 'utf8'));
    applySettings(saved);
    if (typeof saved.gameDir === 'string' && path.isAbsolute(saved.gameDir)) settings.gameDir = saved.gameDir;
  } catch { /* pierwsze uruchomienie */ }
  if (!LANGUAGES.includes(saved?.language)) await chooseFirstLanguage(Boolean(saved));
}

async function loadState() {
  await relocate.recover({ journal: files.journal, current: settings.gameDir }).catch((e) => console.error('[przenoszenie]', e));
  await useGameDir(settings.gameDir);
  try {
    accounts = new Accounts(JSON.parse(safeStorage.decryptString(await fsp.readFile(files.account))));
  } catch { /* brak konta */ }
  try {
    github.token = safeStorage.decryptString(await fsp.readFile(files.admin));
  } catch { /* to nie jest komputer admina */ }
}

/** Nowy gracz dostaje język systemu. U tych, którzy grali przed dodaniem angielskiego, zostaje polski. */
async function chooseFirstLanguage(hadSettings) {
  const known = hadSettings || await fsp.access(files.account).then(() => true, () => false);
  applySettings({ language: known || app.getLocale().startsWith('pl') ? 'pl' : 'en' });
  await writeAtomic(files.settings, JSON.stringify(settings, null, 2)).catch((e) => console.error('[język]', e));
}

function applySettings(input) {
  const memory = Math.round(Number(input.memoryMb) / 512) * 512;
  if (Number.isFinite(memory)) settings.memoryMb = Math.max(2048, Math.min(maxMemory, memory));
  if (typeof input.hideOnLaunch === 'boolean') settings.hideOnLaunch = input.hideOnLaunch;
  if (typeof input.discord === 'boolean') settings.discord = input.discord;
  if (THEMES.includes(input.theme)) settings.theme = input.theme;
  if (ACCENTS.includes(input.accent)) settings.accent = input.accent;
  if (BACKGROUNDS.includes(input.background)) settings.background = input.background;
  if (LANGUAGES.includes(input.language)) settings.language = input.language;
  setLanguage(settings.language);
}

async function saveAccounts() {
  if (!accounts.list.length) await fsp.rm(files.account, { force: true });
  // Bez systemowego szyfrowania konta żyją tylko do zamknięcia launchera.
  else if (safeStorage.isEncryptionAvailable()) {
    await writeAtomic(files.account, safeStorage.encryptString(JSON.stringify(accounts)));
  }
  send('accounts', accounts.toPublic());
}

/** Okno logowania Microsoft w osobnej, nietrwałej sesji. */
function askForCode() {
  return new Promise((resolve, reject) => {
    const popup = new BrowserWindow({
      parent: window, modal: true, width: 520, height: 680, title: t('Logowanie Microsoft'), icon: ICON,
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
      else reject(new auth.AuthError(t('Microsoft zwrócił błąd: {code}', { code: result.error })));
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
      reject(new Error(t('Nie udało się otworzyć strony logowania. Sprawdź internet.')));
    });
  });
}

async function login() {
  const code = await askForCode();
  if (code) {
    accounts.add(await auth.loginWithCode(code));
    await saveAccounts();
  }
  return Boolean(code);
}

/** Nick i skin mogły się zmienić od ostatniego razu. Bez internetu zostają stare. */
async function refreshProfile() {
  const before = accounts.active;
  if (!before || before.expired) return;
  try {
    const fresh = await auth.freshAccount(before);
    const next = fresh === before ? await auth.withProfile(before) : fresh;
    if (accounts.update(before, next)) await saveAccounts();
  } catch (e) {
    console.error('[profil]', e);
  }
}

// Odświeżenia idą po kolei, bo dwa naraz mogłyby unieważnić sobie tokeny.
let profileRefresh = Promise.resolve();
const queueProfileRefresh = () => { profileRefresh = profileRefresh.then(refreshProfile); };

async function selectAccount(id) {
  accounts.select(id);
  await saveAccounts();
  queueProfileRefresh();
}

/** Zwraca aktywne konto z ważnym tokenem. */
async function freshActive() {
  // Z ważnym tokenem nie trzeba czekać na odświeżanie nicku i skina.
  if (!accounts.active || !auth.hasFreshToken(accounts.active)) await profileRefresh;
  const before = accounts.active;
  if (!before) throw new Error(t('Najpierw zaloguj się kontem Microsoft.'));
  try {
    const fresh = await auth.freshAccount(before);
    if (fresh !== before && accounts.update(before, fresh)) await saveAccounts();
    return fresh;
  } catch (e) {
    if (e.relogin && accounts.update(before, { ...before, expired: true })) await saveAccounts();
    throw e;
  }
}

function busyGuard() {
  if (update.phase === 'installing') throw new Error(t('Launcher właśnie się aktualizuje.'));
  if (state.phase !== 'idle') throw new Error(t('Poczekaj, aż gra się zakończy albo skończy się pobieranie.'));
}

/** Np. odłączony dysk. Bez tego mody i światy wyglądałyby na skasowane. */
async function assertGameDir() {
  try {
    await fsp.mkdir(settings.gameDir, { recursive: true });
  } catch {
    throw new Error(t('Folder gry jest niedostępny: {path}. Podłącz dysk albo zmień folder w ustawieniach.', { path: settings.gameDir }));
  }
}

async function chooseGameDir() {
  const picked = await dialog.showOpenDialog(window, {
    title: t('Wybierz folder na pliki gry'), properties: ['openDirectory', 'createDirectory'], defaultPath: settings.gameDir,
  });
  return picked.canceled || !picked.filePaths.length ? null : checkGameDir(await relocate.resolveTarget(picked.filePaths[0]));
}

async function checkGameDir(target) {
  const forbidden = app.isPackaged ? [path.dirname(app.getPath('exe'))] : [];
  return { path: target, ...(await relocate.inspect(target, { current: settings.gameDir, forbidden })) };
}

/** move: przenieś obecne pliki. Inaczej launcher używa tego, co jest w nowym folderze, a stare zostają. */
async function changeGameDir(target, move) {
  busyGuard();
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new Error(t('Nieprawidłowy folder'));
  setState({ phase: 'preparing', label: t('Przenoszę pliki gry'), percent: null });
  try {
    const { hasGame } = await checkGameDir(target);
    if (move && hasGame) throw new Error(t('W tym folderze są już pliki gry. Wybierz pusty folder albo użyj tych plików.'));
    await relocate.assertWritable(target);
    const commit = async () => {
      const next = { ...settings, gameDir: target };
      await writeAtomic(files.settings, JSON.stringify(next, null, 2));
      settings = next;
      await useGameDir(target);
    };
    let last = 0;
    if (move) {
      await relocate.moveGame({
        from: settings.gameDir, to: target, journal: files.journal, commit,
        onProgress: (percent) => {
          if (Date.now() - last < 100) return;
          last = Date.now();
          onProgress({ label: t('Przenoszę pliki gry'), percent });
        },
      });
    } else {
      await commit();
    }
    return settings;
  } finally {
    setState({ phase: 'idle' });
  }
}

async function prepare(deep) {
  await assertGameDir();
  const install = await game.installGame(settings.gameDir, { onProgress, deep, dirs, mcVersion: gameInstances.selected.version });
  await mods.ensureRequired(onProgress);
  return install;
}

async function play() {
  busyGuard();
  onProgress({ label: t('Sprawdzam konto'), percent: null });
  try {
    const account = await freshActive();
    const install = await prepare(false);
    const command = game.buildCommand(install, {
      account, memoryMb: settings.memoryMb, launcherVersion: app.getVersion(),
    });
    const { version } = gameInstances.selected;
    setState({ phase: 'starting' });
    place = { kind: 'menu' };
    const tracker = createPlaceTracker({ onPlace: (next) => { place = next; showOnDiscord(); } });
    const child = startGame(command, logPath(dirs), {
      onReady: () => {
        setState({ phase: 'running' });
        if (settings.hideOnLaunch) window?.hide();
      },
      onLine: tracker.line,
      onExit: ({ code, error, ready, log }) => {
        tracker.stop();
        setState({ phase: 'idle' });
        const failed = error || code !== 0 || !ready;
        if (failed) game.forgetChecked(dirs, version).catch((e) => console.error('[sprawdzanie plików]', e));
        if (failed) send('crash', { message: error ? error.message : code === null ? t('Gra została przerwana.') : t('Kod wyjścia: {code}', { code }), log });
        window?.show();
      },
    });
    tracker.start(child.pid);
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

/** Praca na modpacku trwa długo, więc postęp widać na przycisku Graj, a gra nie ruszy w połowie. */
const asPreparing = (fn) => async (...args) => {
  busyGuard();
  onProgress({ label: t('Przygotowuję modpack'), percent: null });
  try {
    await assertGameDir();
    // DayClient i Fabric API muszą już być, żeby sprawdzić, które mody do nich pasują.
    await mods.ensureRequired(onProgress);
    return await fn(...args);
  } finally {
    setState({ phase: 'idle' });
  }
};

/** Zmiana plików modów w trakcie gry kończy się błędem, bo Windows blokuje otwarte pliki. */
const whenIdle = (fn) => async (...args) => { busyGuard(); return fn(...args); };

const asAdmin = (fn) => async (...args) => {
  if (!admin) throw new Error(t('Najpierw otwórz panel admina.'));
  return fn(...args);
};

/** Wybrane zdjęcie jako JPG, zmniejszone, żeby szybko się wczytywało u graczy. */
async function pickImage(maxWidth = 1280) {
  const picked = await dialog.showOpenDialog(window, {
    title: t('Wybierz zdjęcie'), properties: ['openFile'], filters: [{ name: t('Zdjęcia'), extensions: ['png', 'jpg', 'jpeg'] }],
  });
  if (picked.canceled || !picked.filePaths.length) return null;
  let image = nativeImage.createFromPath(picked.filePaths[0]);
  if (image.isEmpty()) throw new Error(t('Nie udało się otworzyć tego zdjęcia.'));
  if (image.getSize().width > maxWidth) image = image.resize({ width: maxWidth, quality: 'best' });
  return image.toJPEG(88);
}

const jpegUrl = (data) => `data:image/jpeg;base64,${data.toString('base64')}`;

async function importInstances() {
  instances = await findInstances({ appData: app.getPath('appData'), home: app.getPath('home'), exclude: dirs.mods });
  return instances;
}

async function importPickFolder() {
  const picked = await dialog.showOpenDialog(window, { title: t('Wybierz folder z modami lub instancję'), properties: ['openDirectory'] });
  if (picked.canceled || !picked.filePaths.length) return null;
  const instance = await modsFolder(picked.filePaths[0]);
  instances.push(instance);
  return instance;
}

/** Okno podaje tylko foldery, które wcześniej dostało z listy. */
function knownInstance(dir) {
  if (!instances.some((i) => i.dir === dir)) throw new Error(t('Nieznany folder modów.'));
  return dir;
}

/** Wąskie ręce poznajemy po pustym miejscu obok ręki. Stare skiny 64x32 zawsze mają szerokie. */
function isSlim(png) {
  const image = nativeImage.createFromBuffer(png);
  return image.getSize().height === 64 && image.toBitmap()[(20 * 64 + 54) * 4 + 3] === 0;
}

async function addSkinFile() {
  const picked = await dialog.showOpenDialog(window, {
    title: t('Wybierz skin'), properties: ['openFile'], filters: [{ name: t('Skiny'), extensions: ['png'] }],
  });
  if (!picked.canceled && picked.filePaths.length) await wardrobe.addFile(picked.filePaths[0]);
  return wardrobe.list();
}

async function listSkins() {
  // Skin z konta też trafia do szafy. Bez internetu widać tylko zapisane.
  if (accounts.active) await wardrobe.keep(accounts.active).catch((e) => console.error('[szafa]', e));
  return wardrobe.list();
}

async function wearSkin(id) {
  await profileRefresh;
  const account = await freshActive();
  await wardrobe.keep(account);
  await wardrobe.wear(id, async (png, slim) => {
    const next = await auth.uploadSkin(account, png, slim).catch(async (e) => {
      if (e.relogin && accounts.update(account, { ...account, expired: true })) await saveAccounts();
      throw e;
    });
    if (accounts.update(account, next)) await saveAccounts();
    return next.skin;
  });
  return wardrobe.list();
}

const backgroundUrl = async () => (settings.background === 'own' ? fsp.readFile(files.background).then(jpegUrl, () => null) : null);

/** Własne tło kopiujemy, żeby zostało po przeniesieniu albo usunięciu oryginału. */
async function pickBackground() {
  const data = await pickImage(2560);
  if (data) {
    await writeAtomic(files.background, data);
    settings.background = 'own';
    await writeAtomic(files.settings, JSON.stringify(settings, null, 2));
  }
  return backgroundUrl();
}

/** Zmienia instancje i od razu przełącza na wybraną. */
const changeInstances = (fn) => whenIdle(async (...args) => {
  await assertGameDir();
  await fn(...args);
  useInstance();
  showOnDiscord();
  return gameInstances.toPublic();
});

async function removeInstance(id) {
  // Kolejka modów, żeby nie zabrać folderu w połowie instalowania.
  const own = managers.get(id);
  const remove = () => gameInstances.remove(id, (dir) => shell.trashItem(dir));
  await (own ? own.mods.locked(remove) : remove());
  managers.delete(id);
}

async function addFiles(manager, { title, name, extension }) {
  const picked = await dialog.showOpenDialog(window, {
    title, properties: ['openFile', 'multiSelections'], filters: [{ name, extensions: [extension] }],
  });
  const result = { added: [], warnings: [] };
  for (const file of picked.filePaths) {
    const { added, warnings } = await manager.addLocal(file);
    result.added.push(...added);
    result.warnings.push(...warnings);
  }
  return result;
}

const FOLDERS = { game: () => dirs.instance, mods: () => dirs.mods, resourcepacks: () => resources.dir, logs: () => dirs.logs };

const handlers = {
  init: async () => (await loaded, {
    version: app.getVersion(), versions: Object.keys(VERSIONS), instances: gameInstances.toPublic(), background: await backgroundUrl(), accounts: accounts.toPublic(), settings, state, update, maxMemory, pageSize: PAGE_SIZE, defaultGameDir: ROOT, discord: discord.enabled, platform: process.platform,
  }),
  login,
  logout: async (id) => {
    accounts.remove(id);
    await saveAccounts();
  },
  selectAccount,
  skinsList: listSkins,
  skinsAddFile: addSkinFile,
  skinsAddPlayer: async (nick) => { await wardrobe.addPlayer(nick); return wardrobe.list(); },
  skinsSlim: async (id, slim) => { await wardrobe.setSlim(String(id), slim); return wardrobe.list(); },
  skinsRemove: async (id) => { await wardrobe.remove(String(id)); return wardrobe.list(); },
  skinsWear: wearSkin,
  pickBackground,
  instancesCreate: changeInstances((input) => gameInstances.create(input || {})),
  instancesSelect: changeInstances((id) => gameInstances.select(id)),
  instancesRename: changeInstances((id, name) => gameInstances.rename(id, name)),
  instancesRemove: changeInstances(removeInstance),
  play,
  repair,
  saveSettings: async (input) => {
    const before = settings.language;
    applySettings(input || {});
    showOnDiscord();
    await writeAtomic(files.settings, JSON.stringify(settings, null, 2));
    if (settings.language !== before) setImmediate(() => loadPage('settings'));
    return settings;
  },
  openFolder: async (name) => {
    const folder = Object.hasOwn(FOLDERS, name) ? FOLDERS[name]() : null;
    if (!folder) throw new Error(t('Nieznany folder'));
    await fsp.mkdir(folder, { recursive: true });
    await shell.openPath(folder);
  },
  chooseGameDir: whenIdle(chooseGameDir),
  checkDefaultGameDir: whenIdle(() => checkGameDir(ROOT)),
  changeGameDir,
  modsList: async () => { await assertGameDir(); return mods.list(); },
  modsSearch: (query) => search(query || {}, mods.mcVersion),
  modsInstall: whenIdle((id) => mods.install(String(id))),
  modsUpdate: whenIdle(() => mods.updateAll()),
  modsToggle: whenIdle((file, enabled) => mods.setEnabled(String(file), Boolean(enabled))),
  modsRemove: whenIdle((file) => mods.remove(String(file))),
  modsAddFile: whenIdle(() => addFiles(mods, { title: t('Wybierz pliki modów'), name: t('Mody'), extension: 'jar' })),
  resourcesList: async () => { await assertGameDir(); return resources.list(); },
  resourcesInstall: whenIdle((id) => resources.install(String(id))),
  resourcesUpdate: whenIdle(() => resources.updateAll()),
  resourcesToggle: whenIdle((file, enabled) => resources.setEnabled(String(file), Boolean(enabled))),
  resourcesRemove: whenIdle((file) => resources.remove(String(file))),
  resourcesAddFile: whenIdle(() => addFiles(resources, { title: t('Wybierz resource packi'), name: t('Resource packi'), extension: 'zip' })),
  modpackCurrent: () => modpack.current(),
  modpackInstall: asPreparing((id) => modpack.install(String(id), onProgress)),
  modpackUpdate: asPreparing(() => modpack.update(onProgress)),
  modpackRemove: asPreparing(() => modpack.remove()),
  newsList: () => news.list(),
  skin: (url) => skins.get(String(url)),
  adminUnlock: async (password) => {
    if (!checkPassword(password)) throw new Error(t('Złe hasło.'));
    admin = true;
    return { connected: Boolean(github.token) };
  },
  adminTokenPage: asAdmin(() => shell.openExternal(TOKEN_PAGE)),
  adminConnect: asAdmin(async (token) => {
    await github.connect(token);
    if (safeStorage.isEncryptionAvailable()) await writeAtomic(files.admin, safeStorage.encryptString(github.token));
  }),
  adminDisconnect: asAdmin(async () => {
    github.token = null;
    await fsp.rm(files.admin, { force: true });
  }),
  newsPickImage: asAdmin(async () => {
    const picked = await pickImage();
    if (!picked) return null;
    newsImage = picked;
    return jpegUrl(picked);
  }),
  /** image: new (wybrane zdjęcie), none albo keep */
  newsSave: asAdmin(async ({ id, title, text, image }) => {
    const items = await news.save({ id, title, text, image: { new: newsImage, none: null }[image] });
    newsImage = null;
    return items;
  }),
  newsRemove: asAdmin((id) => news.remove(id)),
  importInstances,
  importPickFolder,
  importList: whenIdle(async (dir) => {
    knownInstance(dir);
    await assertGameDir();
    // DayClient i Fabric API muszą już być, żeby nie przeniosły się drugi raz.
    await mods.ensureRequired();
    return mods.readFolder(dir);
  }),
  importMods: whenIdle((dir, names) => mods.importFrom(knownInstance(dir), names, (progress) => send('import', progress))),
  installUpdate: async () => updater?.install(),
  openModPage: async (slug, type) => {
    if (!/^[\w!@$()`.+,"\-']{1,64}$/.test(String(slug))) throw new Error(t('Nieprawidłowy mod'));
    await shell.openExternal(`https://modrinth.com/${['resourcepack', 'modpack'].includes(type) ? type : 'mod'}/${encodeURIComponent(slug)}`);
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
      return { error: e instanceof TypeError && /fetch/.test(e.message) ? t('Brak połączenia z internetem.') : friendly(e) };
    } finally {
      if (counts) working--;
      updater?.installWhenIdle();
    }
  });
}

function friendly(e) {
  if (/net::ERR_(INTERNET|NAME|CONNECTION|NETWORK|ADDRESS|PROXY|TUNNEL)/.test(e.message)) return t('Brak połączenia z serwerem. Sprawdź internet i spróbuj ponownie.');
  if (e.name === 'TimeoutError') return t('Serwer nie odpowiada. Spróbuj ponownie za chwilę.');
  if (e.code === 'ENOSPC') return t('Brakuje miejsca na dysku.');
  if (e.code === 'EBUSY' || e.code === 'EPERM') return t('Plik jest używany przez inny program. Zamknij Minecrafta i spróbuj ponownie.');
  return e.message;
}

function startUpdater() {
  if (!app.isPackaged) return;
  // macOS podmienia tylko aplikacje z płatnym podpisem Apple, a pakiet .deb wymaga hasła administratora.
  const automatic = process.platform === 'win32' || Boolean(process.env.APPIMAGE);
  const { autoUpdater } = require('electron-updater');
  autoUpdater.logger = fileLogger(path.join(dirs.logs, 'update.log'));
  updater = createUpdater({
    autoUpdater,
    attemptFile: path.join(ROOT, 'update-attempt'),
    openDownload: automatic ? null : () => shell.openExternal(DOWNLOAD_PAGE),
    isIdle: () => state.phase === 'idle' && working === 0,
    onStatus: (next) => {
      update = { ...(next.phase === 'none' ? {} : update), ...next };
      send('update', update);
    },
  });
  updater.start();
}

/** Zmiana języka wczytuje okno od nowa i wraca na tę samą stronę. */
function loadPage(page = 'play') {
  window?.loadFile(path.join(__dirname, '../renderer/index.html'), { query: { lang: settings.language, page, platform: process.platform } });
}

function createWindow() {
  window = new BrowserWindow({
    width: 1160, height: 740, minWidth: 900, minHeight: 600, title: 'DayClient Launcher', icon: ICON,
    backgroundColor: '#12141f', autoHideMenuBar: true,
    titleBarStyle: 'hidden', trafficLightPosition: { x: 16, y: 14 }, titleBarOverlay: { color: '#00000000', symbolColor: '#ffffff', height: 44 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (e) => e.preventDefault());
  window.on('closed', () => { window = null; });
  loadPage();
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
    // Na macOS bez menu nie działają skróty takie jak Cmd+C i Cmd+V.
    Menu.setApplicationMenu(process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null);
    download.configure({ fetch: (url, options) => net.fetch(url, options), userAgent: `DayClient-Launcher/${app.getVersion()}` });
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    await loadSettings();
    // Okno wczytuje się, gdy my czytamy konta i instancje.
    createWindow();
    await loadState().finally(stateLoaded);
    showOnDiscord();
    queueProfileRefresh();
    // Wczytanie modułu aktualizacji na chwilę zatrzymuje launcher, więc czeka, aż okno będzie gotowe.
    setTimeout(startUpdater, 2000);
  });
  app.on('window-all-closed', () => app.quit());
}
