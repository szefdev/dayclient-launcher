'use strict';
/**
 * Aktualizacja launchera z najnowszego wydania na GitHubie. Nowa wersja pobiera się w tle
 * i instaluje sama, gdy launcher nic nie robi, a gra jest zamknięta.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { format } = require('node:util');

const CHECK_EVERY_MS = 4 * 3600_000;
const NOTICE_MS = 4000;

/** Dziennik aktualizacji, żeby dało się sprawdzić, co poszło nie tak u gracza. */
function fileLogger(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    if (fs.statSync(file).size > 1024 * 1024) fs.rmSync(file);
  } catch { /* nie ma jeszcze pliku */ }
  const write = (level) => (...args) => {
    fs.appendFile(file, `${new Date().toISOString()} ${level} ${format(...args)}\n`, () => {});
  };
  return { info: write('info'), warn: write('warn'), error: write('error') };
}

/**
 * isIdle(): czy można teraz zrestartować launcher.
 * attemptFile: wersja, którą już próbowano zainstalować. Bez tego nieudana instalacja
 * restartowałaby launcher w kółko.
 */
function createUpdater({ autoUpdater, attemptFile, isIdle, onStatus, noticeMs = NOTICE_MS }) {
  let ready = null; // pobrana wersja
  let automatic = false;
  let installing = false;
  let downloading = false;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.disableDifferentialDownload = true;

  const check = () => {
    if (ready || downloading) return Promise.resolve();
    // Brak internetu albo wydania to nie powód, żeby przeszkadzać w graniu.
    return autoUpdater.checkForUpdates().catch((e) => console.error('[aktualizacja]', e.message));
  };

  async function install() {
    if (!ready || installing) return;
    installing = true;
    onStatus({ phase: 'installing', version: ready });
    await new Promise((r) => setTimeout(r, noticeMs));
    if (!isIdle()) {
      installing = false;
      onStatus({ phase: 'ready', version: ready });
      return;
    }
    await fsp.mkdir(path.dirname(attemptFile), { recursive: true });
    await fsp.writeFile(attemptFile, ready);
    autoUpdater.quitAndInstall(true, true);
  }

  /** Wołane, gdy launcher kończy jakąś pracę. */
  const installWhenIdle = () => (ready && automatic && isIdle() ? install() : Promise.resolve());

  autoUpdater.on('update-available', ({ version }) => {
    downloading = true;
    onStatus({ phase: 'downloading', version, percent: 0 });
  });
  autoUpdater.on('download-progress', ({ percent }) => onStatus({ phase: 'downloading', percent }));
  autoUpdater.on('error', () => {
    downloading = false;
    installing = false;
    onStatus(ready ? { phase: 'ready', version: ready } : { phase: 'none' });
  });
  autoUpdater.on('update-downloaded', async ({ version }) => {
    const tried = await fsp.readFile(attemptFile, 'utf8').catch(() => '');
    downloading = false;
    ready = version;
    automatic = tried !== version;
    onStatus({ phase: 'ready', version });
    await installWhenIdle();
  });

  return {
    start() {
      check();
      setInterval(check, CHECK_EVERY_MS).unref();
    },
    install: () => {
      if (!isIdle()) throw new Error('Poczekaj, aż gra się zakończy albo skończy się pobieranie.');
      return install();
    },
    installWhenIdle,
  };
}

module.exports = { createUpdater, fileLogger };
