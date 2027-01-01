'use strict';
/** Mody: DayClient dołączony do launchera, Modrinth i pliki dodane ręcznie. */
const fsp = require('node:fs/promises');
const path = require('node:path');
const { json, downloadFile, hashFile } = require('./download');
const { MC_VERSION } = require('./game');
const { readMeta, versionMatches } = require('./jar');
const { jars } = require('./launchers');
const { t } = require('../renderer/i18n');

const API = 'https://api.modrinth.com/v2';
const FABRIC_API_ID = 'P7dR8mSH';
const PAGE_SIZE = 20;
const BUILTIN = new Set(['minecraft', 'java', 'fabricloader', 'mixinextras']);
const SORTS = ['relevance', 'downloads', 'follows', 'newest', 'updated'];

const FACETS = {
  mod: [['project_type:mod'], ['categories:fabric'], ['client_side:required', 'client_side:optional']],
  resourcepack: [['project_type:resourcepack']],
  modpack: [['project_type:modpack'], ['categories:fabric'], ['client_side:required', 'client_side:optional']],
};

async function search({ query = '', offset = 0, sort = 'relevance', type = 'mod' }, mcVersion = MC_VERSION) {
  const params = new URLSearchParams({
    query: String(query).slice(0, 200),
    facets: JSON.stringify([...(Object.hasOwn(FACETS, type) ? FACETS[type] : FACETS.mod), [`versions:${mcVersion}`]]),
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
function pickVersion(versions, loader = 'fabric', mcVersion = MC_VERSION) {
  const fits = versions
    .filter((v) => v.loaders.includes(loader) && v.game_versions.includes(mcVersion) && v.files.length)
    .sort((a, b) => Date.parse(b.date_published) - Date.parse(a.date_published));
  return fits.find((v) => v.version_type === 'release') || fits[0] || null;
}

async function latestVersion(projectId, loader = 'fabric', mcVersion = MC_VERSION) {
  const params = new URLSearchParams({
    loaders: JSON.stringify([loader]),
    game_versions: JSON.stringify([mcVersion]),
  });
  return pickVersion(await json(`${API}/project/${encodeURIComponent(projectId)}/version?${params}`), loader, mcVersion);
}

const primaryFile = (version) => version.files.find((f) => f.primary) || version.files[0];

function safeJarName(name) {
  const base = path.basename(String(name).replace(/\\/g, '/')).replace(/[<>:"|?*\x00-\x1f]/g, '_');
  if (!/\.jar$/i.test(base) || base.startsWith('.')) throw new Error(t('Nieprawidłowa nazwa pliku moda: {name}', { name }));
  return base;
}

/** mod: dane moda, który ma wymaganie; other: dane moda, z którym się kłóci. */
class ConflictError extends Error {
  constructor(message, mod, other = null) {
    super(message);
    this.mod = mod;
    this.other = other;
  }
}

class ModManager {
  /** bundledDir: folder z DayClientem albo null, gdy instancja jest na inną wersję gry. */
  constructor({ root, modsDir, bundledDir, mcVersion = MC_VERSION }) {
    this.mcVersion = mcVersion;
    this.modsDir = modsDir;
    this.bundledDir = bundledDir;
    this.indexFile = path.join(root, 'mods.json');
    this.queue = Promise.resolve();
  }

  latest(projectId, loader = 'fabric') {
    return latestVersion(projectId, loader, this.mcVersion);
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
      const index = await this.readIndex();
      await fsp.mkdir(this.modsDir, { recursive: true });
      if (this.bundledDir) await this.ensureClient(index, onProgress);

      const files = await this.files();
      const api = index.mods[FABRIC_API_ID];
      const onDisk = api && files.find((f) => f.file === api.file);
      if (!onDisk) {
        const manual = files.some((f) => f.enabled && /^fabric-api-/i.test(f.file));
        if (!manual) {
          onProgress({ label: t('Pobieram Fabric API'), percent: null });
          await this.installInto(index, { projectId: FABRIC_API_ID });
        }
      } else if (!onDisk.enabled) {
        await this.rename(api.file, true);
      }
    });
  }

  async ensureClient(index, onProgress) {
    onProgress({ label: t('Przygotowuję DayClient'), percent: null });
    const jars = (await fsp.readdir(this.bundledDir)).filter((n) => n.endsWith('.jar'));
    if (jars.length !== 1) throw new Error(t('W launcherze musi być dokładnie jeden plik DayClient'));
    const source = path.join(this.bundledDir, jars[0]);
    const target = path.join(this.modsDir, jars[0]);
    if (index.bundled && index.bundled !== jars[0]) await this.deleteFile(index.bundled);
    await fsp.rm(`${target}.disabled`, { force: true });
    const current = await hashFile(target, 'sha1').catch(() => null);
    if (current !== (await hashFile(source, 'sha1'))) await fsp.copyFile(source, target);
    index.bundled = jars[0];
    await this.writeIndex(index);
  }

  async list() {
    const [index, files] = await Promise.all([this.readIndex(), this.installedMetas()]);
    const byFile = new Map(Object.entries(index.mods).map(([id, m]) => [m.file, { id, ...m }]));
    return files
      .map(({ file, enabled, meta }) => {
        const m = byFile.get(file);
        const bundled = file === index.bundled;
        return {
          file, enabled,
          id: m?.id ?? null,
          title: bundled ? 'DayClient' : m?.title ?? meta?.name ?? file,
          version: bundled ? file.replace(/^dayclient-|\.jar$/gi, '') : m?.version ?? meta?.version ?? '',
          icon: m?.icon ?? null,
          source: bundled ? 'bundled' : m ? 'modrinth' : 'manual',
          required: bundled || m?.id === FABRIC_API_ID,
          pack: Boolean(m?.pack || index.pack?.jars.includes(file)),
        };
      })
      .sort((a, b) => b.required - a.required || a.title.localeCompare(b.title, 'pl'));
  }

  install(projectId) {
    return this.locked(async () => this.installInto(await this.readIndex(), { projectId }));
  }

  addLocal(sourcePath) {
    return this.locked(async () => {
      const name = safeJarName(sourcePath);
      const meta = await readMeta(sourcePath);
      if (!meta) throw new Error(`${name} nie jest modem na Fabric`);
      // Plik pobrany wcześniej z Modrinth rozpoznajemy po sumie, żeby znać jego zależności i móc go aktualizować.
      const hash = await hashFile(sourcePath, 'sha512');
      const found = await json(`${API}/version_file/${hash}?algorithm=sha512`).catch(() => null);
      const version = found && pickVersion([found], 'fabric', this.mcVersion);
      return this.installInto(await this.readIndex(), { local: { path: sourcePath, name, meta, version } });
    });
  }

  /** Mody z folderu innego launchera. present: taki mod już tu jest, więc nie trzeba go przenosić. */
  async readFolder(dir) {
    const names = await jars(dir);
    const files = await Promise.all(names.map(async (name) => {
      const file = path.join(dir, name);
      return { name, file, meta: await readMeta(file).catch(() => null), hash: await hashFile(file, 'sha512') };
    }));
    const versions = files.length ? await json(`${API}/version_files`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes: files.map((f) => f.hash), algorithm: 'sha512' }),
    }) : {};
    const [index, installed] = await Promise.all([this.readIndex(), this.installedMetas()]);
    return files.map(({ name, meta, hash }) => {
      const projectId = versions[hash]?.project_id ?? null;
      return {
        name, projectId, title: meta?.name || name, version: meta?.version || '',
        present: installed.some((f) => (meta && f.meta?.id === meta.id) || (projectId && f.file === index.mods[projectId]?.file)),
      };
    }).sort((a, b) => a.title.localeCompare(b.title, 'pl'));
  }

  /**
   * Kopiuje wybrane mody z innego launchera, a tamte zostawia bez zmian. Mod na inną wersję gry
   * zastępuje wersją na tę z Modrinth. Jeden niepasujący mod nie przerywa reszty.
   */
  async importFrom(dir, names, onProgress = () => {}) {
    const chosen = (await this.readFolder(dir)).filter((m) => names.includes(m.name));
    const metas = new Map(await Promise.all(chosen.map(async (m) => [m, await readMeta(path.join(dir, m.name)).catch(() => null)])));

    // Najpierw biblioteki, żeby mody, które ich wymagają, nie pobierały ich drugi raz.
    const order = new Set();
    const visiting = new Set();
    const visit = (mod) => {
      if (visiting.has(mod)) return;
      visiting.add(mod);
      for (const modId of Object.keys(metas.get(mod)?.depends || {})) chosen.filter((m) => metas.get(m)?.provided.has(modId)).forEach(visit);
      order.add(mod);
    };
    chosen.forEach(visit);

    const result = { added: [], failed: [], warnings: [] };
    let done = 0;
    for (const mod of order) {
      onProgress({ done: done++, total: order.size, title: mod.title });
      try {
        // Mod mógł już dojść jako zależność poprzedniego.
        const now = (await this.installedMetas()).some((f) => f.meta && f.meta.id === metas.get(mod)?.id);
        if (!now) result.warnings.push(...(await this.importOne(path.join(dir, mod.name), mod.projectId, metas.get(mod))).warnings);
        result.added.push(mod.title);
      } catch (e) {
        console.error('[przenoszenie modów]', mod.name, e);
        result.failed.push({ title: mod.title, reason: e.message });
      }
    }
    return result;
  }

  async importOne(file, projectId, meta) {
    const fits = meta && versionMatches(this.mcVersion, meta.depends.minecraft ?? '*');
    if (!projectId) return this.addLocal(file);
    if (!fits) return this.install(projectId);
    try {
      return await this.addLocal(file);
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e;
      return this.install(projectId);
    }
  }

  /** Mody na dysku razem z danymi z ich plików. */
  async installedMetas() {
    return Promise.all((await this.files()).map(async (f) => ({
      ...f, meta: await readMeta(path.join(this.modsDir, f.enabled ? f.file : `${f.file}.disabled`)).catch(() => null),
    })));
  }

  /**
   * Instaluje mod i wszystko, czego wymaga. Pliki trafiają najpierw do folderu tymczasowego,
   * więc gdy coś nie pasuje, zainstalowane mody zostają bez zmian.
   */
  async installInto(index, { projectId, local }) {
    const staging = await fsp.mkdtemp(path.join(path.dirname(this.indexFile), 'staging-'));
    try {
      const installed = await this.installedMetas();
      const present = new Set(installed.map((f) => f.file));
      for (const [id, m] of Object.entries(index.mods)) if (!present.has(m.file)) delete index.mods[id];

      const plan = new Map(); // id projektu (albo "local") -> { version, name, path, meta }
      const enable = new Set();
      const planned = (modId) => [...plan.values()].find((p) => p.meta?.provided.has(modId));
      const existing = (modId) => installed.find((f) => f.meta?.provided.has(modId));

      const collect = async (id, pinned) => {
        if (plan.has(id)) return;
        const version = pinned || (await this.latest(id));
        if (!version) {
          const p = await json(`${API}/project/${encodeURIComponent(id)}`).catch(() => null);
          throw new Error(`${p?.title || id} nie ma wersji na Fabric ${this.mcVersion}`);
        }
        const key = version.project_id; // id mogło być skrótem (slug)
        if (plan.has(key)) return;
        const file = primaryFile(version);
        if (new URL(file.url).protocol !== 'https:') throw new Error(t('Nieprawidłowy adres moda'));
        if (!file.hashes?.sha512) throw new Error(`Brak sumy kontrolnej moda ${file.filename}`);
        const name = safeJarName(file.filename);
        const target = path.join(staging, name);
        await downloadFile(file.url, target, { sha512: file.hashes.sha512 });
        const item = { version, name, path: target, meta: await readMeta(target) };
        plan.set(key, item);
        await modrinthDependencies(item);
        await metaDependencies(item);
      };

      // Zależności podane przez autora na Modrinth.
      const modrinthDependencies = async ({ version, meta }) => {
        for (const dep of version.dependencies || []) {
          if (dep.dependency_type !== 'required') continue;
          let depId = dep.project_id;
          let pinned = null;
          if (dep.version_id) {
            const v = await json(`${API}/version/${encodeURIComponent(dep.version_id)}`).catch(() => null);
            depId ||= v?.project_id;
            if (v && pickVersion([v], 'fabric', this.mcVersion)) pinned = v;
          }
          if (!depId || plan.has(depId)) continue;
          const have = index.mods[depId] && installed.find((f) => f.file === index.mods[depId].file);
          if (have) {
            const fits = Object.entries(meta?.depends || {}).every(
              ([modId, range]) => !have.meta?.provided.has(modId) || versionMatches(have.meta.provided.get(modId), range),
            );
            if (fits) {
              if (!have.enabled) enable.add(have.file);
              continue;
            }
          }
          await collect(depId, depId === FABRIC_API_ID ? null : pinned);
        }
      };

      // Zależności zapisane w samym pliku. Działa też dla plików dodanych ręcznie.
      const metaDependencies = async ({ meta }) => {
        for (const [modId, range] of Object.entries(meta?.depends || {})) {
          if (BUILTIN.has(modId) || planned(modId)) continue;
          const have = existing(modId);
          if (have && versionMatches(have.meta.provided.get(modId), range)) {
            if (!have.enabled) enable.add(have.file);
            continue;
          }
          // Biblioteka zwykle ma na Modrinth adres równy swojemu id; moduły Fabric API są w Fabric API.
          const id = /^fabric(-api$|-.+-v\d+$|$)/.test(modId) ? FABRIC_API_ID : modId;
          const candidate = await this.latest(id).catch((e) => { if (e.status === 404) return null; throw e; });
          if (!candidate || plan.has(candidate.project_id)) continue;
          await collect(id, candidate);
          const got = plan.get(candidate.project_id);
          if (!got.meta?.provided.has(modId)) plan.delete(candidate.project_id); // inny mod o tej samej nazwie
        }
      };

      if (local) {
        plan.set(local.version?.project_id || 'local', local);
        if (local.version) await modrinthDependencies(local);
        await metaDependencies(local);
      } else {
        await collect(projectId);
      }

      const warnings = this.verify(index, installed, plan, enable);
      const projectIds = [...plan.keys()].filter((id) => id !== 'local');
      const projects = projectIds.length
        ? await json(`${API}/projects?${new URLSearchParams({ ids: JSON.stringify(projectIds) })}`)
        : [];

      const added = [];
      for (const [id, item] of plan) {
        const old = installed.filter((f) => f.file === item.name || f.file === index.mods[id]?.file || (item.meta && f.meta?.id === item.meta.id));
        const stayDisabled = old.length > 0 && old.every((f) => !f.enabled) && id === [...plan.keys()][0] && !local;
        for (const f of old) {
          await this.deleteFile(f.file);
          for (const [key, m] of Object.entries(index.mods)) if (m.file === f.file) delete index.mods[key];
        }
        await fsp.copyFile(item.path, path.join(this.modsDir, item.name));
        if (stayDisabled && id !== FABRIC_API_ID) await this.rename(item.name, false);
        const project = projects.find((p) => p.id === id);
        const title = project?.title || item.meta?.name || item.name;
        if (id !== 'local') {
          index.mods[id] = {
            title, icon: project?.icon_url || null, file: item.name,
            version: item.version.version_number, versionId: item.version.id,
          };
        }
        await this.writeIndex(index);
        added.push(title);
      }
      for (const file of enable) await this.rename(file, true);
      return { added, warnings };
    } finally {
      await fsp.rm(staging, { recursive: true, force: true });
    }
  }

  /** Rzuca błąd, gdy gra nie ruszyłaby z nowymi modami. Zwraca ostrzeżenia o brakach. */
  verify(index, installed, plan, enable) {
    const replaced = (f) => [...plan].some(([id, p]) => f.file === p.name || f.file === index.mods[id]?.file || (p.meta && f.meta?.id === p.meta.id));
    for (const p of plan.values()) {
      if (index.bundled && p.meta && installed.some((f) => f.file === index.bundled && f.meta?.id === p.meta.id)) {
        throw new Error(t('DayClient jest już w launcherze'));
      }
    }
    const news = [...plan.values()].filter((p) => p.meta).map((p) => p.meta);
    const kept = installed.filter((f) => f.meta && (f.enabled || enable.has(f.file)) && !replaced(f)).map((f) => f.meta);
    const all = [...news, ...kept];
    const isNew = new Set(news);
    const warnings = [];
    for (const mod of all) {
      for (const [modId, range] of Object.entries(mod.depends)) {
        const text = [].concat(range).join(t(' lub '));
        if (modId === 'minecraft') {
          if (isNew.has(mod) && !versionMatches(this.mcVersion, range)) {
            throw new ConflictError(t('{mod} jest na Minecrafta {range}, a ta instancja jest na {version}', { mod: mod.name, range: text, version: this.mcVersion }), mod);
          }
          continue;
        }
        if (BUILTIN.has(modId)) continue;
        const provider = all.find((m) => m.provided.has(modId));
        if (!provider) {
          if (isNew.has(mod)) warnings.push(t('{mod} wymaga moda {id}, którego nie udało się znaleźć. Dodaj go ręcznie.', { mod: mod.name, id: modId }));
        } else if ((isNew.has(mod) || isNew.has(provider)) && !versionMatches(provider.provided.get(modId), range)) {
          throw new ConflictError(t('{mod} wymaga {other} w wersji {range}, a dostępna jest {version}', { mod: mod.name, other: provider.name, range: text, version: provider.provided.get(modId) }), mod, provider);
        }
      }
      for (const [modId, range] of Object.entries(mod.breaks)) {
        const other = all.find((m) => m !== mod && m.provided.has(modId));
        if (other && (isNew.has(mod) || isNew.has(other)) && versionMatches(other.provided.get(modId), range)) {
          throw new ConflictError(t('{mod} nie działa razem z {other}', { mod: mod.name, other: other.name }), mod, other);
        }
      }
    }
    return warnings;
  }

  /** Aktualizuje mody z Modrinth. Mody z modpacka zmieniają się tylko razem z nim. `held` to te, których nowa wersja kłóci się z innymi modami. */
  updateAll() {
    return this.locked(async () => {
      const index = await this.readIndex();
      const present = new Set((await this.files()).map((f) => f.file));
      const updated = [];
      const held = [];
      for (const id of Object.keys(index.mods)) {
        const mod = index.mods[id];
        if (!mod || mod.pack || !present.has(mod.file)) continue;
        const latest = await this.latest(id);
        if (!latest || latest.id === mod.versionId) continue;
        try {
          await this.installInto(index, { projectId: id });
          updated.push(mod.title);
        } catch (e) {
          if (!(e instanceof ConflictError)) throw e;
          held.push(mod.title);
        }
      }
      return { updated, held };
    });
  }

  async rename(file, enabled) {
    const target = path.join(this.modsDir, safeJarName(file));
    await fsp.rename(enabled ? `${target}.disabled` : target, enabled ? target : `${target}.disabled`);
  }

  async assertOptional(file) {
    const mod = (await this.list()).find((m) => m.file === file);
    if (!mod) throw new Error(t('Nie ma takiego moda'));
    if (mod.required) throw new Error(t('{mod} jest wymagany do działania klienta', { mod: mod.title }));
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

module.exports = { ModManager, ConflictError, search, pickVersion, latestVersion, primaryFile, safeJarName, API, BUILTIN, FABRIC_API_ID, PAGE_SIZE };
