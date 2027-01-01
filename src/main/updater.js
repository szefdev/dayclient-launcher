'use strict';
/**
 * Aktualizacja launchera z najnowszego wydania na GitHubie. Nowa wersja pobiera się w tle
 * i instaluje sama, gdy launcher nic nie robi, a gra jest zamknięta.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { format } = require('node:util');
const { t } = require('../renderer/i18n');

const CHECK_EVERY_MS = 4 * 3600_000;
const RETRY_MS = 60_000;
const MAX_RETRIES = 5;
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
 * openDownload(): podane tam, gdzie launcher nie może sam się podmienić. Wtedy tylko mówi o nowej wersji.
 * attemptFile: wersja, którą już próbowano zainstalować. Bez tego nieudana instalacja
 * restartowałaby launcher w kółko.
 */
function createUpdater({ autoUpdater, attemptFile, isIdle, onStatus, openDownload = null, noticeMs = NOTICE_MS, retryMs = RETRY_MS }) {
  let ready = null; // pobrana wersja
  let automatic = false;
  let installing = false;
  let downloading = false;

  autoUpdater.autoDownload = !openDownload;
  autoUpdater.autoInstallOnAppQuit = !openDownload;
  autoUpdater.disableDifferentialDownload = true;

  /** Tuż po włączeniu komputera internet może jeszcze nie działać, więc nieudaną próbę ponawia. */
  const check = async (retries = MAX_RETRIES) => {
    if (ready || downloading) return;
    try {
      const result = await autoUpdater.checkForUpdates();
      await result?.downloadPromise;
    } catch (e) {
      // Gracz nie widzi błędu: brak internetu to nie powód, żeby przeszkadzać w graniu.
      console.error('[aktualizacja]', e.message);
      if (retries > 0) setTimeout(() => check(retries - 1), retryMs).unref();
    }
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
    if (openDownload) {
      onStatus({ phase: 'available', version });
      return;
    }
    downloading = true;
    onStatus({ phase: 'downloading', version, percent: 0 });
  });
  autoUpdater.on('download-progress', ({ percent }) => onStatus({ phase: 'downloading', percent }));
  autoUpdater.on('error', () => {
    if (openDownload) return;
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
      setInterval(() => check(), CHECK_EVERY_MS).unref();
    },
    install: () => {
      if (openDownload) return openDownload();
      if (!isIdle()) throw new Error(t('Poczekaj, aż gra się zakończy albo skończy się pobieranie.'));
      return install();
    },
    installWhenIdle,
  };
}

module.exports = { createUpdater, fileLogger };
