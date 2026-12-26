'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { findInstances, modsFolder } = require('../src/main/launchers');

async function setup(t, files) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(root, { recursive: true }));
  for (const [name, content] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fsp.writeFile(path.join(root, name), typeof content === 'function' ? content(root) : content);
  }
  const find = () => findInstances({ appData: path.join(root, 'app'), home: path.join(root, 'home'), exclude: path.join(root, 'nasz/mods') });
  return { root, find };
}

test('znajduje instancje z modami w różnych launcherach', async (t) => {
  const { find } = await setup(t, {
    'app/.minecraft/mods/a.jar': '',
    'app/.minecraft/launcher_profiles.json': (root) => JSON.stringify({
      profiles: { 1: { name: 'Mój profil', gameDir: path.join(root, 'inny') }, 2: { name: 'Nasz', gameDir: path.join(root, 'nasz') }, 3: { name: 'Bez folderu' } },
    }),
    'inny/mods/b.jar': '',
    'nasz/mods/c.jar': '',
    'app/ModrinthApp/profiles/Fabulously/mods/d.jar': '',
    'app/ModrinthApp/profiles/Fabulously/mods/e.jar': '',
    'app/ModrinthApp/profiles/Pusty/options.txt': '',
    'home/curseforge/minecraft/Instances/Paczka/mods/f.jar': '',
    'app/PrismLauncher/prismlauncher.cfg': (root) => `[General]\nInstanceDir=${path.join(root, 'prism').replace(/\\/g, '/')}\n`,
    'prism/1.21/instance.cfg': '[General]\nname=PvP\n',
    'prism/1.21/minecraft/mods/g.jar': '',
    'app/gdlauncher_carbon/data/instances/x/instance.json': '{"name":"GD"}',
    'app/gdlauncher_carbon/data/instances/x/instance/mods/h.jar': '',
    'app/ATLauncher/instances/AT/mods/i.jar': '',
  });
  assert.deepEqual((await find()).map((i) => `${i.launcher}/${i.name}/${i.count}`), [
    'Minecraft Launcher/.minecraft/1', 'Minecraft Launcher/Mój profil/1', 'Modrinth App/Fabulously/2', 'CurseForge/Paczka/1',
    'Prism Launcher/PvP/1', 'GDLauncher/GD/1', 'ATLauncher/AT/1',
  ]);
});

test('bez innych launcherów lista jest pusta', async (t) => {
  const { find } = await setup(t, {});
  assert.deepEqual(await find(), []);
});

test('ręcznie wybrany folder instancji', async (t) => {
  const { root } = await setup(t, { 'inst/.minecraft/mods/a.jar': '', 'pusty/x.txt': '' });
  assert.equal((await modsFolder(path.join(root, 'inst'))).count, 1);
  await assert.rejects(modsFolder(path.join(root, 'pusty')), /nie ma modów/);
});
