'use strict';
/** Szuka instancji innych launcherów Minecrafta, żeby można było przenieść z nich mody. */
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { t } = require('../renderer/i18n');

const text = (file) => fsp.readFile(file, 'utf8').catch(() => '');
const jsonFile = async (file) => { try { return JSON.parse(await text(file)); } catch { return null; } };
const subfolders = async (dir) => (await fsp.readdir(dir, { withFileTypes: true }).catch(() => []))
  .filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => path.join(dir, e.name));
const jars = async (dir) => (await fsp.readdir(dir).catch(() => [])).filter((n) => /\.jar$/i.test(n));
const iniValue = (ini, key) => new RegExp(`^${key}=(.*)$`, 'm').exec(ini)?.[1].trim().replace(/^"(.*)"$/, '$1');

/** Oficjalny launcher, a także te, które używają jego folderu, np. TLauncher i SKLauncher. */
async function official(appData) {
  const root = path.join(appData, '.minecraft');
  const profiles = Object.values((await jsonFile(path.join(root, 'launcher_profiles.json')))?.profiles ?? {});
  return [
    { name: '.minecraft', dir: root },
    ...profiles.filter((p) => p?.gameDir).map((p) => ({ name: p.name || path.basename(p.gameDir), dir: p.gameDir })),
    ...(await subfolders(path.join(root, 'versions'))).map((dir) => ({ name: path.basename(dir), dir })),
  ];
}

/** Prism Launcher i jego poprzednicy. Folder instancji można w nich zmienić. */
async function prism(root, config) {
  const custom = iniValue(await text(path.join(root, config)), 'InstanceDir') || 'instances';
  const folders = await subfolders(path.resolve(root, custom));
  return Promise.all(folders.flatMap((dir) => ['minecraft', '.minecraft'].map(async (game) => ({
    name: iniValue(await text(path.join(dir, 'instance.cfg')), 'name') || path.basename(dir), dir: path.join(dir, game),
  }))));
}

async function gdLauncher(appData) {
  const folders = await subfolders(path.join(appData, 'gdlauncher_carbon/data/instances'));
  return Promise.all(folders.map(async (dir) => {
    const name = (await jsonFile(path.join(dir, 'instance.json')))?.name;
    return { name: typeof name === 'string' ? name : path.basename(dir), dir: path.join(dir, 'instance') };
  }));
}

const plain = async (root) => (await subfolders(root)).map((dir) => ({ name: path.basename(dir), dir }));

/** Zwraca instancje, w których są jakieś mody. exclude: folder modów tego launchera. */
async function findInstances({ appData, home = os.homedir(), exclude }) {
  const sources = [
    ['Minecraft Launcher', official(appData)],
    ['Modrinth App', plain(path.join(appData, 'ModrinthApp/profiles'))],
    ['Modrinth App', plain(path.join(appData, 'com.modrinth.theseus/profiles'))],
    ['CurseForge', plain(path.join(home, 'curseforge/minecraft/Instances'))],
    ['Prism Launcher', prism(path.join(appData, 'PrismLauncher'), 'prismlauncher.cfg')],
    ['PolyMC', prism(path.join(appData, 'PolyMC'), 'polymc.cfg')],
    ['MultiMC', prism(path.join(appData, 'multimc'), 'multimc.cfg')],
    ['GDLauncher', gdLauncher(appData)],
    ['ATLauncher', plain(path.join(appData, 'ATLauncher/instances'))],
  ];
  const found = [];
  const seen = new Set([path.resolve(exclude)]);
  for (const [launcher, instances] of sources) {
    for (const { name, dir } of await instances) {
      const modsDir = path.resolve(dir, 'mods');
      if (seen.has(modsDir)) continue;
      seen.add(modsDir);
      const count = (await jars(modsDir)).length;
      if (count) found.push({ launcher, name, dir: modsDir, count });
    }
  }
  return found;
}

/** Folder wskazany ręcznie: same mody, folder gry albo folder instancji. */
async function modsFolder(picked) {
  for (const sub of ['.', 'mods', '.minecraft/mods', 'minecraft/mods', 'instance/mods']) {
    const dir = path.join(picked, sub);
    const count = (await jars(dir)).length;
    if (count) return { launcher: t('Wybrany folder'), name: path.basename(picked), dir, count };
  }
  throw new Error(t('W tym folderze nie ma modów.'));
}

module.exports = { findInstances, modsFolder, jars };
