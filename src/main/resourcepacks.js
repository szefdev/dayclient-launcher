'use strict';
/** Resource packi z Modrinth i dodane ręcznie. Włączone paczki są zapisane w options.txt gry. */
const fsp = require('node:fs/promises');
const path = require('node:path');
const { json, downloadFile } = require('./download');
const { latestVersion, primaryFile, API } = require('./mods');
const { MC_VERSION } = require('./game');
const { t } = require('../renderer/i18n');

const DATA_VERSION = 4671; // numer zapisu Minecrafta 1.21.11, potrzebny, gdy gra nie ma jeszcze ustawień
const LISTS = ['resourcePacks', 'incompatibleResourcePacks'];

function safeZipName(name) {
  const base = path.basename(String(name).replace(/\\/g, '/')).replace(/[<>:"|?*\x00-\x1f]/g, '_');
  if (!/\.zip$/i.test(base) || base.startsWith('.')) throw new Error(t('Nieprawidłowa nazwa resource packa: {name}', { name }));
  return base;
}

function readList(options, key) {
  try {
    return JSON.parse(new RegExp(`^${key}:(.*)$`, 'm').exec(options)[1]);
  } catch {
    return [];
  }
}

function writeList(options, key, list) {
  const line = `${key}:${JSON.stringify(list)}`;
  const pattern = new RegExp(`^${key}:.*$`, 'm');
  return pattern.test(options) ? options.replace(pattern, () => line) : `${options.replace(/\n?$/, '\n')}${line}\n`;
}

class ResourcePacks {
  /** mods: ModManager, bo oba zapisują ten sam plik mods.json i muszą czekać na siebie. */
  constructor({ instanceDir, mods }) {
    this.dir = path.join(instanceDir, 'resourcepacks');
    this.optionsFile = path.join(instanceDir, 'options.txt');
    this.mods = mods;
  }

  async readOptions() {
    try {
      return await fsp.readFile(this.optionsFile, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return `version:${DATA_VERSION}\n`;
    }
  }

  /** Paczka na końcu listy jest w grze na samej górze. replace: stara nazwa, której miejsce zajmuje nowa. */
  async writeEnabled(name, enabled, replace = name) {
    // Na listę niezgodnych trafia też, bo inaczej gra sama wyłącza paczki z innym numerem formatu.
    await this.changeLists((list) => {
      const at = list.indexOf(`file/${replace}`);
      const rest = list.filter((id) => id !== `file/${replace}` && id !== `file/${name}`);
      if (enabled) rest.splice(at < 0 ? rest.length : at, 0, `file/${name}`);
      return rest;
    });
  }

  /** Paczki z modpacka idą pod te, które gracz wybrał sam. */
  enableBelow(names) {
    return this.changeLists((list) => {
      const ids = names.map((name) => `file/${name}`);
      const rest = list.filter((id) => !ids.includes(id));
      const at = rest.findIndex((id) => id.startsWith('file/'));
      rest.splice(at < 0 ? rest.length : at, 0, ...ids);
      return rest;
    });
  }

  async changeLists(change) {
    let options = await this.readOptions();
    for (const key of LISTS) options = writeList(options, key, change(readList(options, key)));
    await fsp.mkdir(path.dirname(this.optionsFile), { recursive: true });
    await fsp.writeFile(`${this.optionsFile}.tmp`, options);
    await fsp.rename(`${this.optionsFile}.tmp`, this.optionsFile);
  }

  async files() {
    await fsp.mkdir(this.dir, { recursive: true });
    const found = [];
    for (const entry of await fsp.readdir(this.dir, { withFileTypes: true })) {
      const folder = entry.isDirectory() && await fsp.access(path.join(this.dir, entry.name, 'pack.mcmeta')).then(() => true, () => false);
      if (folder || (entry.isFile() && /\.zip$/i.test(entry.name))) found.push(entry.name);
    }
    return found;
  }

  async list() {
    const [index, files, options] = await Promise.all([this.mods.readIndex(), this.files(), this.readOptions()]);
    const enabled = new Set(readList(options, 'resourcePacks'));
    const byFile = new Map(Object.entries(index.resourcepacks || {}).map(([id, p]) => [p.file, { id, ...p }]));
    return files.map((file) => {
      const p = byFile.get(file);
      return {
        file, enabled: enabled.has(`file/${file}`), id: p?.id ?? null, title: p?.title ?? file.replace(/\.zip$/i, '').replace(/§./g, ''),
        version: p?.version ?? '', icon: p?.icon ?? null, source: p ? 'modrinth' : 'manual',
        pack: Boolean(index.pack?.files.some((f) => f.path === `resourcepacks/${file}` || f.path.startsWith(`resourcepacks/${file}/`))),
      };
    }).sort((a, b) => a.title.localeCompare(b.title, 'pl'));
  }

  install(projectId) {
    return this.mods.locked(async () => {
      const result = { added: [], warnings: [] };
      await this.installInto(await this.mods.readIndex(), projectId, result, new Set());
      return result;
    });
  }

  async installInto(index, projectId, result, seen) {
    if (seen.has(projectId)) return;
    seen.add(projectId);
    const [project, version] = await Promise.all([
      json(`${API}/project/${encodeURIComponent(projectId)}`), latestVersion(projectId, 'minecraft'),
    ]);
    if (!version) throw new Error(t('{name} nie ma wersji na Minecrafta {version}', { name: project.title, version: MC_VERSION }));
    const file = primaryFile(version);
    if (new URL(file.url).protocol !== 'https:' || !file.hashes?.sha512) throw new Error(t('Nieprawidłowy adres resource packa'));
    const name = safeZipName(file.filename);
    await downloadFile(file.url, path.join(this.dir, name), { sha512: file.hashes.sha512 });

    index.resourcepacks ||= {};
    const old = index.resourcepacks[project.id];
    const wasOff = old && (await this.list()).some((p) => p.file === old.file && !p.enabled);
    if (!wasOff) await this.writeEnabled(name, true, old?.file);
    if (old && old.file !== name) await fsp.rm(path.join(this.dir, safeZipName(old.file)), { force: true });
    index.resourcepacks[project.id] = {
      title: project.title, icon: project.icon_url || null, file: name, version: version.version_number, versionId: version.id,
    };
    await this.mods.writeIndex(index);
    result.added.push(project.title);
    await this.dependencies(index, version, project, result, seen);
  }

  /** Paczka może wymagać innej paczki albo moda. Brak jednego z nich nie psuje gry, więc kończy się ostrzeżeniem. */
  async dependencies(index, version, project, result, seen) {
    const ids = (version.dependencies || []).filter((d) => d.dependency_type === 'required' && d.project_id).map((d) => d.project_id);
    const missing = ids.filter((id) => !index.mods[id] && !index.resourcepacks[id]);
    if (!missing.length) return;
    for (const dep of await json(`${API}/projects?${new URLSearchParams({ ids: JSON.stringify(missing) })}`)) {
      try {
        // Paczki na Modrinth mają loader "minecraft", a mody nazwy swoich loaderów.
        if (dep.loaders?.includes('minecraft')) await this.installInto(index, dep.id, result, seen);
        else {
          const mod = await this.mods.installInto(index, { projectId: dep.id });
          result.added.push(...mod.added);
          result.warnings.push(...mod.warnings);
        }
      } catch (e) {
        console.error('[resource packi]', dep.slug, e);
        result.warnings.push(t('{mod} wymaga też {other}, ale nie udało się tego dodać', { mod: project.title, other: dep.title }));
      }
    }
  }

  addLocal(source) {
    return this.mods.locked(async () => {
      const name = safeZipName(source);
      await fsp.mkdir(this.dir, { recursive: true });
      const target = path.join(this.dir, name);
      if (path.resolve(source) !== path.resolve(target)) await fsp.copyFile(source, target);
      await this.writeEnabled(name, true);
      return { added: [name.replace(/\.zip$/i, '')], warnings: [] };
    });
  }

  updateAll() {
    return this.mods.locked(async () => {
      const index = await this.mods.readIndex();
      const present = await this.files();
      const updated = [];
      for (const [id, pack] of Object.entries(index.resourcepacks || {})) {
        if (!present.includes(pack.file)) continue;
        const latest = await latestVersion(id, 'minecraft');
        if (!latest || latest.id === pack.versionId) continue;
        await this.installInto(index, id, { added: [], warnings: [] }, new Set());
        updated.push(pack.title);
      }
      return { updated, held: [] };
    });
  }

  async assertPresent(file) {
    if (!(await this.files()).includes(file)) throw new Error(t('Nie ma takiego resource packa'));
  }

  setEnabled(file, enabled) {
    return this.mods.locked(async () => {
      await this.assertPresent(file);
      await this.writeEnabled(file, enabled);
    });
  }

  remove(file) {
    return this.mods.locked(async () => {
      await this.assertPresent(file);
      await fsp.rm(path.join(this.dir, file), { recursive: true });
      await this.writeEnabled(file, false);
      const index = await this.mods.readIndex();
      for (const [id, p] of Object.entries(index.resourcepacks || {})) if (p.file === file) delete index.resourcepacks[id];
      await this.mods.writeIndex(index);
    });
  }
}

module.exports = { ResourcePacks, safeZipName, readList };
