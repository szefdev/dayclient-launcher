'use strict';
/** Mody: DayClient dołączony do launchera, Modrinth i pliki dodane ręcznie. */
const fsp = require('node:fs/promises');
const path = require('node:path');
const { json, downloadFile, hashFile } = require('./download');
const { MC_VERSION } = require('./game');

const API = 'https://api.modrinth.com/v2';
const FABRIC_API_ID = 'P7dR8mSH';
const PAGE_SIZE = 20;
const SORTS = ['relevance', 'downloads', 'follows', 'newest', 'updated'];

async function search({ query = '', offset = 0, sort = 'relevance' }) {
  const params = new URLSearchParams({
    query: String(query).slice(0, 200),
    facets: JSON.stringify([
      ['project_type:mod'],
      ['categories:fabric'],
      [`versions:${MC_VERSION}`],
      ['client_side:required', 'client_side:optional'],
    ]),
    index: SORTS.includes(sort) ? sort : 'relevance',
    offset: String(Math.max(0, Number(offset) || 0)),
    limit: String(PAGE_SIZE),
  });
  const res = await json(`${API}/search?${params}`);
  return {
    total: res.total_hits,
    hits: res.hits.map((h) => ({
      id: h.project_id, slug: h.slug, title: h.title, description: h.description,
      author: h.author, icon: h.icon_url, downloads: h.downloads,
    })),
  };
}

/** Najnowsza wersja stabilna, a gdy jej nie ma, najnowsza beta lub alfa. */
function pickVersion(versions) {
  const fits = versions
    .filter((v) => v.loaders.includes('fabric') && v.game_versions.includes(MC_VERSION) && v.files.length)
    .sort((a, b) => Date.parse(b.date_published) - Date.parse(a.date_published));
  return fits.find((v) => v.version_type === 'release') || fits[0] || null;
}

async function latestVersion(projectId) {
  const params = new URLSearchParams({
    loaders: JSON.stringify(['fabric']),
    game_versions: JSON.stringify([MC_VERSION]),
  });
  return pickVersion(await json(`${API}/project/${encodeURIComponent(projectId)}/version?${params}`));
}

function safeJarName(name) {
  const base = path.basename(String(name).replace(/\\/g, '/')).replace(/[<>:"|?*\x00-\x1f]/g, '_');
  if (!/\.jar$/i.test(base) || base.startsWith('.')) throw new Error(`Nieprawidłowa nazwa pliku moda: ${name}`);
  return base;
}

class ModManager {
  constructor({ root, modsDir, bundledDir }) {
    this.modsDir = modsDir;
    this.bundledDir = bundledDir;
    this.indexFile = path.join(root, 'mods.json');
    this.queue = Promise.resolve();
  }

  /** Operacje na modach idą po kolei, żeby dwa kliknięcia nie nadpisały sobie listy. */
  locked(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async readIndex() {
    try {
      return JSON.parse(await fsp.readFile(this.indexFile, 'utf8'));
    } catch {
      return { bundled: null, mods: {} };
    }
  }

  async writeIndex(index) {
    const tmp = `${this.indexFile}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(index, null, 2));
    await fsp.rename(tmp, this.indexFile);
  }

  /** Pliki w folderze mods; wyłączony mod ma dopisek .disabled. */
  async files() {
    await fsp.mkdir(this.modsDir, { recursive: true });
    const names = await fsp.readdir(this.modsDir);
    return names
      .filter((n) => /\.jar(\.disabled)?$/i.test(n))
      .map((n) => ({ file: n.replace(/\.disabled$/i, ''), enabled: !/\.disabled$/i.test(n) }));
  }

  async deleteFile(file) {
    const target = path.join(this.modsDir, safeJarName(file));
    await fsp.rm(target, { force: true });
    await fsp.rm(`${target}.disabled`, { force: true });
  }

  /** Kopiuje DayClienta z launchera i pilnuje, żeby było Fabric API. */
  ensureRequired(onProgress = () => {}) {
    return this.locked(async () => {
      onProgress({ label: 'Przygotowuję DayClient', percent: null });
      const jars = (await fsp.readdir(this.bundledDir)).filter((n) => n.endsWith('.jar'));
      if (jars.length !== 1) throw new Error('W launcherze musi być dokładnie jeden plik DayClient');
      const index = await this.readIndex();
      const source = path.join(this.bundledDir, jars[0]);
      const target = path.join(this.modsDir, jars[0]);
      await fsp.mkdir(this.modsDir, { recursive: true });
      if (index.bundled && index.bundled !== jars[0]) await this.deleteFile(index.bundled);
      await fsp.rm(`${target}.disabled`, { force: true });
      const current = await hashFile(target, 'sha1').catch(() => null);
      if (current !== (await hashFile(source, 'sha1'))) await fsp.copyFile(source, target);
      index.bundled = jars[0];
      await this.writeIndex(index);

      const files = await this.files();
      const api = index.mods[FABRIC_API_ID];
      const onDisk = api && files.find((f) => f.file === api.file);
      if (!onDisk) {
        const manual = files.some((f) => f.enabled && /^fabric-api-/i.test(f.file));
        if (!manual) {
          onProgress({ label: 'Pobieram Fabric API', percent: null });
          await this.installInto(index, FABRIC_API_ID);
        }
      } else if (!onDisk.enabled) {
        await this.rename(api.file, true);
      }
    });
  }

  async list() {
    const [index, files] = await Promise.all([this.readIndex(), this.files()]);
    const byFile = new Map(Object.entries(index.mods).map(([id, m]) => [m.file, { id, ...m }]));
    return files
      .map(({ file, enabled }) => {
        const m = byFile.get(file);
        const bundled = file === index.bundled;
        return {
          file, enabled,
          id: m?.id ?? null,
          title: bundled ? 'DayClient' : m?.title ?? file,
          version: bundled ? file.replace(/^dayclient-|\.jar$/gi, '') : m?.version ?? '',
          icon: m?.icon ?? null,
          source: bundled ? 'bundled' : m ? 'modrinth' : 'manual',
          required: bundled || m?.id === FABRIC_API_ID,
        };
      })
      .sort((a, b) => b.required - a.required || a.title.localeCompare(b.title, 'pl'));
  }

  install(projectId) {
    return this.locked(async () => this.installInto(await this.readIndex(), projectId));
  }

  /** Instaluje mod razem z wymaganymi zależnościami. Zwraca nazwy tego, co doszło. */
  async installInto(index, projectId) {
    const present = new Set((await this.files()).map((f) => f.file));
    for (const [id, m] of Object.entries(index.mods)) if (!present.has(m.file)) delete index.mods[id];

    const plan = new Map();
    const collect = async (id, version) => {
      if (plan.has(id)) return;
      const chosen = version || (await latestVersion(id));
      if (!chosen) {
        const p = await json(`${API}/project/${encodeURIComponent(id)}`).catch(() => null);
        throw new Error(`${p?.title || id} nie ma wersji na Fabric ${MC_VERSION}`);
      }
      if (plan.has(chosen.project_id)) return;
      plan.set(chosen.project_id, chosen); // id mogło być skrótem (slug)
      for (const dep of chosen.dependencies || []) {
        if (dep.dependency_type !== 'required') continue;
        let depId = dep.project_id;
        let depVersion = null;
        if (dep.version_id) {
          const v = await json(`${API}/version/${encodeURIComponent(dep.version_id)}`).catch(() => null);
          depId ||= v?.project_id;
          if (v && pickVersion([v])) depVersion = v;
        }
        if (depId && !index.mods[depId]) await collect(depId, depId === FABRIC_API_ID ? null : depVersion);
      }
    };
    await collect(projectId);

    for (const [id, version] of plan) {
      const clash = (version.dependencies || []).find(
        (d) => d.dependency_type === 'incompatible' && !d.version_id && d.project_id && (index.mods[d.project_id] || plan.has(d.project_id)),
      );
      if (clash) {
        const other = index.mods[clash.project_id]?.title || 'innym wybranym modem';
        throw new Error(`Ten mod nie działa razem z: ${other}`);
      }
      if (!version.files.some((f) => f.hashes?.sha512)) throw new Error(`Brak sumy kontrolnej moda ${id}`);
    }

    const projects = await json(`${API}/projects?${new URLSearchParams({ ids: JSON.stringify([...plan.keys()]) })}`);
    const added = [];
    for (const [id, version] of plan) {
      const file = version.files.find((f) => f.primary) || version.files[0];
      if (new URL(file.url).protocol !== 'https:') throw new Error('Nieprawidłowy adres moda');
      const name = safeJarName(file.filename);
      const previous = index.mods[id];
      const wasDisabled = previous && (await this.files()).some((f) => f.file === previous.file && !f.enabled);
      await downloadFile(file.url, path.join(this.modsDir, name), { sha512: file.hashes.sha512 });
      if (previous && previous.file !== name) await this.deleteFile(previous.file);
      if (wasDisabled && id !== FABRIC_API_ID) await this.rename(name, false);
      const project = projects.find((p) => p.id === id);
      index.mods[id] = {
        title: project?.title || name, icon: project?.icon_url || null,
        file: name, version: version.version_number, versionId: version.id,
      };
      await this.writeIndex(index);
      added.push(index.mods[id].title);
    }
    return added;
  }

  /** Aktualizuje mody z Modrinth, zwraca nazwy zaktualizowanych. */
  updateAll() {
    return this.locked(async () => {
      const index = await this.readIndex();
      const present = new Set((await this.files()).map((f) => f.file));
      const updated = [];
      for (const [id, mod] of Object.entries(index.mods)) {
        if (!present.has(mod.file)) continue;
        const latest = await latestVersion(id);
        if (!latest || latest.id === mod.versionId) continue;
        await this.installInto(index, id);
        updated.push(mod.title);
      }
      return updated;
    });
  }

  addLocal(sourcePath) {
    return this.locked(async () => {
      const name = safeJarName(sourcePath);
      const handle = await fsp.open(sourcePath);
      const { buffer } = await handle.read(Buffer.alloc(4), 0, 4, 0).finally(() => handle.close());
      if (buffer.toString('latin1', 0, 2) !== 'PK') throw new Error(`${name} nie jest plikiem moda`);
      await fsp.mkdir(this.modsDir, { recursive: true });
      await fsp.copyFile(sourcePath, path.join(this.modsDir, name));
      return name;
    });
  }

  async rename(file, enabled) {
    const target = path.join(this.modsDir, safeJarName(file));
    await fsp.rename(enabled ? `${target}.disabled` : target, enabled ? target : `${target}.disabled`);
  }

  async assertOptional(file) {
    const mod = (await this.list()).find((m) => m.file === file);
    if (!mod) throw new Error('Nie ma takiego moda');
    if (mod.required) throw new Error(`${mod.title} jest wymagany do działania klienta`);
    return mod;
  }

  setEnabled(file, enabled) {
    return this.locked(async () => {
      const mod = await this.assertOptional(file);
      if (mod.enabled !== enabled) await this.rename(file, enabled);
    });
  }

  remove(file) {
    return this.locked(async () => {
      const mod = await this.assertOptional(file);
      await this.deleteFile(file);
      if (mod.id) {
        const index = await this.readIndex();
        delete index.mods[mod.id];
        await this.writeIndex(index);
      }
    });
  }
}

module.exports = { ModManager, search, pickVersion, safeJarName, FABRIC_API_ID, PAGE_SIZE };
