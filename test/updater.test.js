'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createUpdater } = require('../src/main/updater');

async function setup(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(dir, { recursive: true }));
  const env = { idle: true, installs: 0, statuses: [] };
  const make = () => {
    const autoUpdater = Object.assign(new EventEmitter(), {
      checkForUpdates: async () => {}, quitAndInstall: () => { env.installs++; },
    });
    const updater = createUpdater({
      autoUpdater, attemptFile: path.join(dir, 'attempt'), isIdle: () => env.idle, onStatus: (s) => env.statuses.push(s), noticeMs: 0,
    });
    // Czeka na całą obsługę zdarzenia zamiast na zegar, bo dysk w CI bywa wolny.
    const downloaded = () => Promise.all(autoUpdater.listeners('update-downloaded').map((l) => l({ version: '2.0.0' })));
    return { updater, downloaded };
  };
  return { env, make };
}

test('pobrana wersja instaluje się sama', async (t) => {
  const { env, make } = await setup(t);
  await make().downloaded();
  assert.equal(env.installs, 1);
  assert.equal(env.statuses.at(-1).phase, 'installing');
});

test('w trakcie gry czeka, aż gra się zamknie', async (t) => {
  const { env, make } = await setup(t);
  env.idle = false;
  const { updater, downloaded } = make();
  await downloaded();
  await updater.installWhenIdle();
  assert.equal(env.installs, 0);
  assert.throws(() => updater.install());
  env.idle = true;
  await updater.installWhenIdle();
  assert.equal(env.installs, 1);
});

test('nieudana instalacja nie restartuje launchera w kółko', async (t) => {
  const { env, make } = await setup(t);
  await make().downloaded();
  const second = make(); // launcher wstał znowu w starej wersji
  await second.downloaded();
  assert.equal(env.installs, 1);
  await second.updater.install(); // przycisk nadal działa
  assert.equal(env.installs, 2);
});

test('bez możliwości podmiany tylko mówi o nowej wersji', async () => {
  const autoUpdater = new EventEmitter();
  const statuses = [];
  let opened = 0;
  const updater = createUpdater({ autoUpdater, attemptFile: '', isIdle: () => false, onStatus: (s) => statuses.push(s), openDownload: () => { opened++; } });
  autoUpdater.emit('update-available', { version: '2.0.0' });
  autoUpdater.emit('error', new Error('x'));
  assert.deepEqual([autoUpdater.autoDownload, autoUpdater.autoInstallOnAppQuit], [false, false]);
  assert.deepEqual(statuses, [{ phase: 'available', version: '2.0.0' }]);
  await updater.install();
  assert.equal(opened, 1);
});

test('ponawia sprawdzanie, gdy internet jeszcze nie działa', async () => {
  let calls = 0;
  const autoUpdater = Object.assign(new EventEmitter(), {
    checkForUpdates: async () => { if (++calls < 3) throw new Error('net::ERR_CONNECTION_REFUSED'); },
  });
  createUpdater({ autoUpdater, attemptFile: '', isIdle: () => true, onStatus: () => {}, retryMs: 5 }).start();
  for (let i = 0; calls < 3 && i < 500; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 3);
});
