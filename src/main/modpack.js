'use strict';
/**
 * Modpack z Modrinth, najwyżej jeden naraz. Mody trafiają obok DayClienta, a pozostałe pliki
 * tylko tam, gdzie gracz nie ma jeszcze swoich. Dzięki temu usunięcie modpacka przywraca stan sprzed niego.
 */
const fsp = require('node:fs/promises');
const path = require('node:path');
const { json, downloadAll, downloadFile, hashFile } = require('./download');
const { MC_VERSION } = require('./game');
const { zipEntries, readEntry, readMeta } = require('./jar');
const { ConflictError, primaryFile, API, BUILTIN, FABRIC_API_ID } = require('./mods');
const { readList } = require('./resourcepacks');
const { t } = require('../renderer/i18n');

// Tylko stąd wolno pobierać pliki według opisu formatu .mrpack.
const HOSTS = new Set(['cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com']);
const MOD_FILE = /^mods\/[^/]+\.jar$/i;
const BACKUP = 'modpack-backup';

/** Ścieżka z modpacka, która na pewno zostaje w folderze gry. */
function safePath(raw) {
  const parts = String(raw).replace(/\\/g, '/').split('/').filter((p) => p !== '.' && p !== '');
  const bad = /^\//.test(raw) || !parts.length || parts.some((p) => p === '..' || /[<>:"|?*\x00-\x1f]|[. ]$/.test(p)) || parts[0].toLowerCase() === BACKUP;
  if (bad) throw new Error(t('Modpack zawiera nieprawidłową ścieżkę: {path}', { path: String(raw).slice(0, 200) }));
  return parts.join('/');
}

function allowedUrl(urls) {
  return (urls || []).find((raw) => {
    try {
      const url = new URL(raw);
      return url.protocol === 'https:' && HOSTS.has(url.hostname);
    } catch {
      return false;
    }
  });
}

/** Zawartość pliku .mrpack: files do pobrania i overrides, czyli pliki z samego archiwum. */
function parsePack(buf, mcVersion = MC_VERSION) {
  const entries = zipEntries(buf);
  const entry = entries.get('modrinth.index.json');
  if (!entry) throw new Error(t('To nie jest modpack z Modrinth'));
  const index = JSON.parse(readEntry(buf, entry).toString('utf8'));
  if (index.formatVersion !== 1 || index.game !== 'minecraft') throw new Error(t('Nieobsługiwany format modpacka'));
  const wanted = index.dependencies?.minecraft;
  if (wanted !== mcVersion) {
    throw new Error(t('Ten modpack jest na Minecrafta {range}, a ta instancja jest na {version}', { range: wanted, version: mcVersion }));
  }
  if (!index.dependencies['fabric-loader']) throw new Error(t('Ten modpack nie jest na Fabric'));
  const files = index.files.filter((f) => f.env?.client !== 'unsupported').map((f) => {
    const url = allowedUrl(f.downloads);
    if (!url || !f.hashes?.sha512) throw new Error(t('Modpack chce pobrać plik z niedozwolonego adresu: {path}', { path: String(f.path).slice(0, 200) }));
    return { path: safePath(f.path), url, sha512: f.hashes.sha512, size: f.fileSize };
  });
  const overrides = new Map();
  for (const root of ['overrides/', 'client-overrides/']) {
    for (const [name, data] of entries) {
      if (name.startsWith(root) && !name.endsWith('/')) overrides.set(safePath(name.slice(root.length)), data);
    }
  }
  return { files, overrides };
}

/** Adres pliku na Modrinth zdradza, z którego projektu i wersji pochodzi. */
function modrinthIds(url) {
  const m = /^https:\/\/cdn\.modrinth\.com\/data\/(\w+)\/versions\/(\w+)\//.exec(url || '');
  return m ? { projectId: m[1], versionId: m[2] } : null;
}

class ModpackManager {
  constructor({ root, instanceDir, mods, resources }) {
    this.root = root;
    this.instanceDir = instanceDir;
    this.backupDir = path.join(instanceDir, BACKUP);
    this.mods = mods;
    this.resources = resources;
  }

  async current() {
    const { pack } = await this.mods.readIndex();
    return pack ? { id: pack.id, title: pack.title, version: pack.version, icon: pack.icon } : null;
  }

  install(projectId, onProgress = () => {}) {
    return this.mods.locked(async () => this.installInto(await this.mods.readIndex(), projectId, onProgress));
  }

  async installInto(index, projectId, onProgress, known = null) {
    onProgress({ label: t('Przygotowuję modpack'), percent: null });
    const [project, version] = await Promise.all([
      json(`${API}/project/${encodeURIComponent(projectId)}`), known || this.mods.latest(projectId),
    ]);
    if (!version) throw new Error(t('{name} nie ma wersji na Fabric {version}', { name: project.title, version: this.mods.mcVersion }));
    const archive = primaryFile(version);
    if (new URL(archive.url).protocol !== 'https:' || !archive.hashes?.sha512) throw new Error(t('Nieprawidłowy adres modpacka'));

    const staging = await fsp.mkdtemp(path.join(this.root, 'staging-'));
    try {
      const packFile = path.join(staging, 'pack.mrpack');
      await downloadFile(archive.url, packFile, { sha512: archive.hashes.sha512 });
      const content = await this.stage(packFile, path.join(staging, 'files'), project.title, onProgress);
      // Od tego miejsca wszystko jest już pobrane, więc zerwany internet niczego nie zepsuje.
      if (index.pack) await this.removeFrom(index);
      const { plan, skipped } = await this.chooseMods(index, content);
      await this.apply(index, { project, version, plan, content });
      return { title: project.title, count: plan.size, skipped };
    } finally {
      await fsp.rm(staging, { recursive: true, force: true });
    }
  }

  /** Pobiera i rozpakowuje wszystko do folderu tymczasowego. Zwraca Map: ścieżka w grze -> { path, url }. */
  async stage(packFile, dir, title, onProgress) {
    const buf = await fsp.readFile(packFile);
    const { files, overrides } = parsePack(buf, this.mods.mcVersion);
    const content = new Map();
    for (const f of files) content.set(f.path, { path: path.join(dir, f.path), url: f.url });
    await downloadAll(files.map((f) => ({ ...f, path: path.join(dir, f.path) })), { label: title, onProgress, concurrency: 8 });
    for (const [name, entry] of overrides) {
      const target = path.join(dir, name);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, readEntry(buf, entry));
      content.set(name, { path: target });
    }
    return content;
  }

  /** Pomija mody, z którymi gra by się nie uruchomiła, bo kłócą się z DayClientem albo modami gracza. */
  async chooseMods(index, content) {
    const installed = await this.mods.installedMetas();
    const required = installed.filter((f) => f.file === index.bundled || f.file === index.mods[FABRIC_API_ID]?.file).map((f) => f.meta?.id).filter(Boolean);
    const plan = new Map();
    for (const [name, item] of content) {
      if (!MOD_FILE.test(name)) continue;
      const meta = await readMeta(item.path);
      const ids = modrinthIds(item.url);
      // DayClient i Fabric API daje launcher.
      if (ids?.projectId === FABRIC_API_ID || required.includes(meta?.id)) continue;
      plan.set(ids?.projectId || name, { name: path.basename(name), path: item.path, meta, versionId: ids?.versionId });
    }

    const skipped = [];
    const drop = (meta, reason) => {
      if (!meta) return false;
      for (const [key, item] of plan) {
        if (item.meta !== meta) continue;
        plan.delete(key);
        skipped.push({ title: meta.name, reason });
        return true;
      }
      return false;
    };
    for (;;) {
      try {
        this.mods.verify(index, installed, plan, new Set());
      } catch (e) {
        if (e instanceof ConflictError && (drop(e.mod, e.message) || drop(e.other, e.message))) continue;
        throw e;
      }
      const lacking = this.findLacking(index, installed, plan);
      if (!lacking) return { plan, skipped };
      drop(lacking.meta, t('{mod} wymaga moda {id}, którego nie ma w tym modpacku', { mod: lacking.meta.name, id: lacking.id }));
    }
  }

  /** Pierwszy mod z modpacka, któremu brakuje wymaganego moda. Fabric nie uruchomiłby z nim gry. */
  findLacking(index, installed, plan) {
    const planned = [...plan.values()].map((p) => p.meta).filter(Boolean);
    const all = [...planned, ...installed.filter((f) => f.enabled && f.meta).map((f) => f.meta)];
    for (const meta of planned) {
      const id = Object.keys(meta.depends).find((dep) => !BUILTIN.has(dep) && !all.some((m) => m.provided.has(dep)));
      if (id) return { meta, id };
    }
    return null;
  }

  async apply(index, { project, version, plan, content }) {
    const installed = await this.mods.installedMetas();
    const projects = await this.projects([...plan].filter(([, p]) => p.versionId).map(([id]) => id));
    const pack = {
      id: project.id, title: project.title, icon: project.icon_url || null, version: version.version_number, versionId: version.id,
      jars: [], files: [], previous: [], resourcepacks: [],
    };

    // Mody gracza zastąpione przez modpack czekają w kopii na jego usunięcie.
    await fsp.rm(this.backupDir, { recursive: true, force: true });
    await fsp.mkdir(this.backupDir, { recursive: true });
    for (const [id, item] of plan) {
      for (const f of installed) {
        const same = f.file === item.name || f.file === index.mods[id]?.file || (item.meta && f.meta?.id === item.meta.id);
        if (!same || pack.previous.some((p) => p.file === f.file)) continue;
        const [entryId, entry] = Object.entries(index.mods).find(([, m]) => m.file === f.file) || [];
        pack.previous.push({ file: f.file, enabled: f.enabled, id: entryId ?? null, entry: entry ?? null });
        await fsp.copyFile(path.join(this.mods.modsDir, f.enabled ? f.file : `${f.file}.disabled`), path.join(this.backupDir, f.file));
      }
    }
    for (const [name, item] of content) {
      if (MOD_FILE.test(name)) continue;
      if (await fsp.lstat(path.join(this.instanceDir, name)).then(() => true, () => false)) continue; // plik gracza zostaje
      pack.files.push({ path: name, sha1: await hashFile(item.path, 'sha1') });
    }
    // Gdy gracz ma już swoje ustawienia, bierzemy z modpacka tylko to, które paczki mają być włączone.
    const options = content.get('options.txt');
    if (options && !pack.files.some((f) => f.path === 'options.txt')) {
      pack.resourcepacks = readList(await fsp.readFile(options.path, 'utf8'), 'resourcePacks')
        .filter((id) => /^file\/[^/]+$/.test(id)).map((id) => id.slice(5))
        .filter((name) => pack.files.some((f) => f.path === `resourcepacks/${name}` || f.path.startsWith(`resourcepacks/${name}/`)));
    }
    pack.jars = [...plan.values()].map((p) => p.name);
    // Lista jest zapisana przed kopiowaniem, żeby po przerwaniu dało się wszystko cofnąć.
    index.pack = pack;
    await this.mods.writeIndex(index);

    for (const old of pack.previous) {
      await this.mods.deleteFile(old.file);
      if (old.id) delete index.mods[old.id];
    }
    for (const [id, item] of plan) {
      await fsp.copyFile(item.path, path.join(this.mods.modsDir, item.name));
      if (!item.versionId) continue;
      const info = projects.get(id);
      index.mods[id] = {
        title: info?.title || item.meta?.name || item.name, icon: info?.icon_url || null, file: item.name,
        version: item.meta?.version || '', versionId: item.versionId, pack: true,
      };
    }
    for (const { path: name } of pack.files) {
      const target = path.join(this.instanceDir, name);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.copyFile(content.get(name).path, target);
    }
    if (pack.resourcepacks.length) await this.resources.enableBelow(pack.resourcepacks);
    await this.mods.writeIndex(index);
  }

  /** Nazwy i ikony. Bez nich modpack też działa, więc błąd niczego nie przerywa. */
  async projects(ids) {
    const found = new Map();
    for (let i = 0; i < ids.length; i += 100) {
      const part = await json(`${API}/projects?${new URLSearchParams({ ids: JSON.stringify(ids.slice(i, i + 100)) })}`).catch(() => []);
      for (const p of part) found.set(p.id, p);
    }
    return found;
  }

  remove() {
    return this.mods.locked(async () => {
      const index = await this.mods.readIndex();
      if (!index.pack) throw new Error(t('Nie masz zainstalowanego modpacka'));
      const { title } = index.pack;
      await this.removeFrom(index);
      return { title };
    });
  }

  async removeFrom(index) {
    const { pack } = index;
    const installed = await this.mods.installedMetas();
    // Mod zaktualizowany albo dodany ponownie przez gracza nie ma już znacznika pack.
    const owned = (file) => pack.jars.includes(file) && !Object.values(index.mods).some((m) => m.file === file && !m.pack);
    const previous = await Promise.all(pack.previous.map(async (p) => ({
      ...p, meta: await readMeta(path.join(this.backupDir, p.file)).catch(() => null),
    })));

    // Zostają te mody z modpacka, których wymagają mody gracza.
    const kept = installed.filter((f) => !owned(f.file));
    const restored = previous.filter((p) => !kept.some((f) => f.file === p.file || (p.meta && f.meta?.id === p.meta.id)));
    const metas = [...kept, ...restored].filter((f) => f.enabled && f.meta).map((f) => f.meta);
    const needed = new Set();
    for (const meta of metas) { // lista rośnie w trakcie o zostawione mody
      for (const dep of Object.keys(meta.depends)) {
        if (BUILTIN.has(dep) || metas.some((m) => m.provided.has(dep))) continue;
        const provider = installed.find((f) => owned(f.file) && f.meta?.provided.has(dep));
        if (!provider) continue;
        needed.add(provider.file);
        metas.push(provider.meta);
      }
    }

    for (const f of installed) {
      if (!owned(f.file)) continue;
      const id = Object.keys(index.mods).find((key) => index.mods[key].file === f.file);
      if (needed.has(f.file)) {
        if (id) delete index.mods[id].pack;
      } else {
        await this.mods.deleteFile(f.file);
        if (id) delete index.mods[id];
      }
    }
    for (const p of restored) {
      const source = path.join(this.backupDir, p.file);
      const copied = await fsp.copyFile(source, path.join(this.mods.modsDir, p.enabled ? p.file : `${p.file}.disabled`)).then(() => true, () => false);
      if (copied && p.id) index.mods[p.id] = p.entry;
    }
    await this.removeFiles(pack.files);
    for (const name of pack.resourcepacks) await this.resources.writeEnabled(name, false);
    index.pack = null;
    await this.mods.writeIndex(index);
    await fsp.rm(this.backupDir, { recursive: true, force: true });
  }

  /** Usuwa tylko pliki, których nikt nie zmienił. Światów nie rusza nigdy. */
  async removeFiles(files) {
    for (const f of files) {
      if (/^saves\//i.test(f.path)) continue;
      const target = path.join(this.instanceDir, f.path);
      const hash = await hashFile(target, 'sha1').catch(() => null);
      if (hash !== f.sha1) continue;
      await fsp.rm(target, { force: true });
      for (let dir = path.dirname(target); dir !== this.instanceDir; dir = path.dirname(dir)) {
        if (!(await fsp.rmdir(dir).then(() => true, () => false))) break; // niepusty folder zostaje
      }
    }
  }

  update(onProgress = () => {}) {
    return this.mods.locked(async () => {
      const index = await this.mods.readIndex();
      if (!index.pack) throw new Error(t('Nie masz zainstalowanego modpacka'));
      const latest = await this.mods.latest(index.pack.id);
      if (!latest || latest.id === index.pack.versionId) return null;
      return this.installInto(index, index.pack.id, onProgress, latest);
    });
  }
}

module.exports = { ModpackManager, parsePack, safePath };
