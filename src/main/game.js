'use strict';
/** Instalacja Minecrafta, Fabrica i Javy oraz budowanie komendy startowej. */
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { json, downloadAll } = require('./download');
const { t } = require('../renderer/i18n');

const MC_VERSION = '1.21.11';
const VERSION_MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const JAVA_RUNTIMES =
  'https://piston-meta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json';
const FABRIC_META = 'https://meta.fabricmc.net/v2/versions/loader';
const ASSET_HOST = 'https://resources.download.minecraft.net';

const OS_NAME = { win32: 'windows', darwin: 'osx', linux: 'linux' }[process.platform];
const OS_ARCH = { x64: 'x86_64', ia32: 'x86', arm64: 'arm64' }[process.arch] || process.arch;

function rulesAllow(rules, { osName = OS_NAME, arch = OS_ARCH, features = {} } = {}) {
  if (!rules || !rules.length) return true;
  let allowed = false;
  for (const rule of rules) {
    const osOk = !rule.os || ((!rule.os.name || rule.os.name === osName) && (!rule.os.arch || rule.os.arch === arch));
    const featuresOk = Object.entries(rule.features || {}).every(([k, v]) => Boolean(features[k]) === v);
    if (osOk && featuresOk) allowed = rule.action === 'allow';
  }
  return allowed;
}

/** "grupa:nazwa:wersja[:klasyfikator][@ext]" -> części i ścieżka w repozytorium Maven */
function parseMaven(name) {
  const [coords, ext = 'jar'] = name.split('@');
  const [group, artifact, version, classifier] = coords.split(':');
  const file = `${artifact}-${version}${classifier ? `-${classifier}` : ''}.${ext}`;
  return {
    key: [group, artifact, classifier || ''].join(':'),
    path: [...group.split('.'), artifact, version, file].join('/'),
  };
}

/** Biblioteki Fabrica mają pierwszeństwo, bo dwie wersje ASM naraz wywracają grę. */
function resolveLibraries(fabricLibs, vanillaLibs, ruleContext) {
  const result = new Map();
  for (const lib of [...fabricLibs, ...vanillaLibs]) {
    if (!rulesAllow(lib.rules, ruleContext)) continue;
    const maven = parseMaven(lib.name);
    if (result.has(maven.key)) continue;
    const artifact = lib.downloads?.artifact;
    if (artifact) {
      result.set(maven.key, { path: artifact.path, url: artifact.url, sha1: artifact.sha1, size: artifact.size });
    } else if (lib.url) {
      result.set(maven.key, {
        path: maven.path,
        url: lib.url.replace(/\/?$/, '/') + maven.path,
        sha1: lib.sha1,
        size: lib.size,
      });
    }
  }
  return [...result.values()];
}

function flattenArguments(args = [], ruleContext) {
  return args.flatMap((arg) => {
    if (typeof arg === 'string') return [arg];
    return rulesAllow(arg.rules, ruleContext) ? [].concat(arg.value) : [];
  });
}

const substitute = (arg, vars) => arg.replace(/\$\{(\w+)\}/g, (all, key) => vars[key] ?? all);

function layout(root) {
  return {
    root,
    instance: path.join(root, 'instance'),
    mods: path.join(root, 'instance', 'mods'),
    versions: path.join(root, 'versions'),
    libraries: path.join(root, 'libraries'),
    assets: path.join(root, 'assets'),
    java: path.join(root, 'java'),
    natives: path.join(root, 'natives'),
    logs: path.join(root, 'launcher-logs'),
  };
}

/**
 * Pobiera JSON i zapamiętuje go, żeby gra ruszyła też bez dostępu do serwera z metadanymi.
 * quick: wystarczy zapamiętany, bez pytania serwera.
 */
async function cachedJson(file, load, quick = false) {
  if (quick) {
    try {
      return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch { /* brak albo uszkodzony, więc pobieramy */ }
  }
  try {
    const data = await load();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, JSON.stringify(data));
    return data;
  } catch (e) {
    try {
      return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch {
      throw e;
    }
  }
}

function loadVanilla(dirs, mcVersion, quick) {
  return cachedJson(path.join(dirs.versions, `${mcVersion}.json`), async () => {
    const manifest = await json(VERSION_MANIFEST);
    const entry = manifest.versions.find((v) => v.id === mcVersion);
    if (!entry) throw new Error(t('Mojang nie udostępnia wersji {version}', { version: mcVersion }));
    return json(entry.url);
  }, quick);
}

function loadFabric(dirs, mcVersion, quick) {
  return cachedJson(path.join(dirs.versions, `fabric-${mcVersion}.json`), async () => {
    const loaders = await json(`${FABRIC_META}/${mcVersion}`);
    const chosen = loaders.find((l) => l.loader.stable) || loaders[0];
    if (!chosen) throw new Error(`Fabric nie wspiera wersji ${mcVersion}`);
    return json(`${FABRIC_META}/${mcVersion}/${chosen.loader.version}/profile/json`);
  }, quick);
}

function javaPlatform() {
  const key = `${process.platform}-${process.arch}`;
  return {
    'win32-x64': 'windows-x64',
    'win32-arm64': 'windows-arm64',
    'win32-ia32': 'windows-x86',
    'linux-x64': 'linux',
    'darwin-x64': 'mac-os',
    'darwin-arm64': 'mac-os-arm64',
  }[key];
}

const JAVA_EXE = { win32: 'bin/javaw.exe', darwin: 'jre.bundle/Contents/Home/bin/java' }[process.platform] || 'bin/java';

async function installJava(dirs, component, { onProgress, deep }) {
  const base = path.join(dirs.java, component);
  const manifest = await cachedJson(path.join(dirs.java, `${component}.json`), async () => {
    const all = await json(JAVA_RUNTIMES);
    const runtime = all[javaPlatform()]?.[component]?.[0];
    if (!runtime) throw new Error(t('Brak Javy dla tego systemu'));
    return json(runtime.manifest.url);
  });
  const files = [];
  for (const [rel, f] of Object.entries(manifest.files)) {
    const target = path.join(base, rel);
    if (f.type === 'directory') await fsp.mkdir(target, { recursive: true });
    if (f.type === 'file') files.push({ ...f.downloads.raw, path: target, executable: f.executable });
  }
  const downloaded = await downloadAll(files, { label: 'Java', onProgress, deep });
  for (const [rel, f] of Object.entries(manifest.files)) {
    if (f.type !== 'link') continue;
    const target = path.join(base, rel);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.symlink(f.target, target).catch((e) => { if (e.code !== 'EEXIST') throw e; });
  }
  const java = path.join(base, JAVA_EXE);
  await shareClasses(java, downloaded > 0);
  return java;
}

/**
 * Java od Mojang nie ma archiwum klas, przez co każdy start trwa dłużej. Zwykła Java ma je od razu,
 * a tutaj robimy je raz po instalacji. Gdy się nie uda, gra działa tak jak wcześniej.
 */
async function shareClasses(java, changed) {
  if (process.platform === 'darwin') return;
  const file = path.join(path.dirname(java), process.platform === 'win32' ? 'server' : '../lib/server', 'classes.jsa');
  if (changed) await fsp.rm(file, { force: true });
  else if (await fsp.access(file).then(() => true, () => false)) return;
  await new Promise((resolve) => {
    execFile(java, ['-Xshare:dump'], { windowsHide: true, timeout: 60_000 }, (e) => {
      if (e) console.error('[archiwum klas]', e.message);
      resolve();
    });
  });
}

const CHECK_EVERY_MS = 24 * 3600_000;
const checkedFile = (dirs, mcVersion) => path.join(dirs.versions, `${mcVersion}.checked`);

/** Czy wszystkie pliki tej wersji były niedawno sprawdzone. Wtedy start nie ogląda ponownie tysięcy plików. */
async function wasChecked(dirs, mcVersion) {
  const stat = await fsp.stat(checkedFile(dirs, mcVersion)).catch(() => null);
  const age = stat && Date.now() - stat.mtimeMs;
  return age !== null && age >= 0 && age < CHECK_EVERY_MS;
}

/** Po nieudanym uruchomieniu następne sprawdza znowu wszystko. */
const forgetChecked = (dirs, mcVersion) => fsp.rm(checkedFile(dirs, mcVersion), { force: true });

async function installGame(root, { onProgress = () => {}, deep = false, dirs = layout(root), mcVersion = MC_VERSION } = {}) {
  await Promise.all([dirs.mods, dirs.natives].map((d) => fsp.mkdir(d, { recursive: true })));

  onProgress({ label: t('Sprawdzam wersję gry'), percent: null });
  const checked = !deep && await wasChecked(dirs, mcVersion);
  const [vanilla, fabric] = await Promise.all([loadVanilla(dirs, mcVersion, checked), loadFabric(dirs, mcVersion, checked)]);

  const knownJava = path.join(dirs.java, vanilla.javaVersion.component, JAVA_EXE);
  const quick = checked && await fsp.access(knownJava).then(() => true, () => false);
  const java = quick ? knownJava : await installJava(dirs, vanilla.javaVersion.component, { onProgress, deep });

  const clientJar = path.join(dirs.versions, `${mcVersion}.jar`);
  const libraries = resolveLibraries(fabric.libraries, vanilla.libraries)
    .map((l) => ({ ...l, path: path.join(dirs.libraries, l.path) }));
  await downloadAll([{ ...vanilla.downloads.client, path: clientJar }, ...libraries], {
    label: t('Minecraft i Fabric'), onProgress, deep,
  });

  const install = { dirs, vanilla, fabric, java, classpath: [...libraries.map((l) => l.path), clientJar] };
  if (quick) return install;

  const indexFile = path.join(dirs.assets, 'indexes', `${vanilla.assetIndex.id}.json`);
  await downloadAll([{ ...vanilla.assetIndex, path: indexFile }], { label: t('lista zasobów'), deep: true });
  const index = JSON.parse(await fsp.readFile(indexFile, 'utf8'));
  const assets = Object.values(index.objects).map(({ hash, size }) => {
    const rel = `${hash.slice(0, 2)}/${hash}`;
    return { url: `${ASSET_HOST}/${rel}`, path: path.join(dirs.assets, 'objects', rel), sha1: hash, size };
  });
  await downloadAll(assets, { label: t('dźwięki i tekstury'), onProgress, deep, concurrency: 32 });

  await fsp.writeFile(checkedFile(dirs, mcVersion), '');
  return install;
}

function buildCommand(install, { account, memoryMb, launcherVersion = '1.0.0' }) {
  const { dirs, vanilla, fabric, java, classpath } = install;
  const vars = {
    auth_player_name: account.name,
    auth_uuid: account.id,
    auth_access_token: account.accessToken,
    auth_xuid: '0',
    clientid: '0',
    user_type: 'msa',
    version_name: fabric.id,
    version_type: 'DayClient',
    game_directory: dirs.instance,
    assets_root: dirs.assets,
    assets_index_name: vanilla.assetIndex.id,
    natives_directory: dirs.natives,
    library_directory: dirs.libraries,
    classpath_separator: path.delimiter,
    classpath: classpath.join(path.delimiter),
    launcher_name: 'DayClient',
    launcher_version: launcherVersion,
  };
  const args = [
    `-Xmx${memoryMb}M`,
    `-Xms${Math.min(1024, memoryMb)}M`,
    ...flattenArguments(vanilla.arguments.jvm),
    ...flattenArguments(fabric.arguments?.jvm),
    fabric.mainClass,
    ...flattenArguments(vanilla.arguments.game),
    ...flattenArguments(fabric.arguments?.game),
  ].map((a) => substitute(a, vars));
  return { command: java, args, cwd: dirs.instance };
}

function defaultMemoryMb(totalBytes = os.totalmem()) {
  const half = Math.floor(totalBytes / 1024 / 1024 / 2 / 512) * 512;
  return Math.max(2048, Math.min(4096, half));
}

module.exports = {
  MC_VERSION, rulesAllow, parseMaven, resolveLibraries, flattenArguments, layout,
  installGame, forgetChecked, buildCommand, defaultMemoryMb,
};
