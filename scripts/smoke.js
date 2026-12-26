'use strict';
/**
 * Prawdziwy start gry bez konta, tylko do testów: tryb demo Minecrafta z nieważnym tokenem.
 * Użycie: node scripts/smoke.js <pusty folder> [id moda z Modrinth...]
 */
const path = require('node:path');
const game = require('../src/main/game');
const { ModManager } = require('../src/main/mods');
const { startGame, logPath } = require('../src/main/runner');

(async () => {
  const [folder, ...extra] = process.argv.slice(2);
  if (!folder) throw new Error('Podaj folder testowy');
  const root = path.resolve(folder);
  let last = '';
  const onProgress = (p) => { if (p.label !== last) console.log(last = p.label); };
  const install = await game.installGame(root, { onProgress });
  const mods = new ModManager({ root, modsDir: install.dirs.mods, bundledDir: path.join(__dirname, '../resources/mods') });
  await mods.ensureRequired(onProgress);
  for (const id of extra) console.log('Dodano:', await mods.install(id));
  console.log((await mods.list()).map((m) => `${m.title} ${m.version}`).join('\n'));

  const command = game.buildCommand(install, {
    account: { name: 'Test', id: '00000000000000000000000000000000', accessToken: '0' }, memoryMb: 2048,
  });
  command.args.push('--demo');
  const log = logPath(install.dirs);
  console.log('Log gry:', log);
  const child = startGame(command, log, {
    onReady: () => console.log('OKNO GRY DZIAŁA'),
    onExit: ({ code, signal, ready, log: text }) => {
      console.log(`Koniec: kod ${code}, sygnał ${signal}, okno: ${ready}`);
      if (!ready) { console.log(text); process.exit(1); }
      process.exit(0);
    },
  });
  const seconds = Number(process.env.SMOKE_SECONDS || 90);
  setTimeout(() => child.kill(), seconds * 1000);
})().catch((e) => { console.error(e); process.exit(1); });
