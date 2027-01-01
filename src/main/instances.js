'use strict';
/**
 * Instancje: osobne światy, mody i ustawienia dla różnych wersji Minecrafta.
 * Pierwsza z nich to DayClient. Jej pliki zostają tam, gdzie były, zanim pojawiły się instancje.
 */
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { MC_VERSION, layout } = require('./game');
const { t } = require('../renderer/i18n');

/** Obsługiwane wersje i numery ich zapisów (world_version), które gra wpisuje do options.txt. */
const VERSIONS = {
  '1.21.11': 4671, '1.21.10': 4556, '1.21.9': 4554, '1.21.8': 4440, '1.21.7': 4438, '1.21.6': 4435, '1.21.5': 4325,
  '1.21.4': 4189, '1.21.3': 4082, '1.21.2': 4080, '1.21.1': 3955, '1.21': 3953,
  '1.20.6': 3839, '1.20.5': 3837, '1.20.4': 3700, '1.20.3': 3698, '1.20.2': 3578, '1.20.1': 3465,
};
const MAIN = { id: 'dayclient', name: 'DayClient', version: MC_VERSION };
const ID = /^[0-9a-f-]{36}$/;
const MAX_NAME = 40;

/** DayClient działa tylko na jednej wersji gry, więc inne dostają samego Fabrica. */
const hasClient = (instance) => instance.version === MC_VERSION;

function cleanName(name) {
  const clean = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  if (!clean) throw new Error(t('Wpisz nazwę instancji.'));
  return clean;
}

class Instances {
  constructor(root) {
    this.root = root;
    this.file = path.join(root, 'instances.json');
    this.list = [MAIN];
    this.selectedId = MAIN.id;
  }

  async load() {
    const saved = await fsp.readFile(this.file, 'utf8').then(JSON.parse).catch(() => null);
    const valid = (saved?.list ?? []).filter((i) => ID.test(i?.id) && typeof i.name === 'string' && Object.hasOwn(VERSIONS, i.version));
    this.list = [MAIN, ...valid.map(({ id, name, version }) => ({ id, name, version }))];
    this.selectedId = this.list.some((i) => i.id === saved?.selectedId) ? saved.selectedId : MAIN.id;
    return this;
  }

  async save() {
    await fsp.mkdir(this.root, { recursive: true });
    await fsp.writeFile(`${this.file}.tmp`, JSON.stringify({ selectedId: this.selectedId, list: this.list.slice(1) }, null, 2));
    await fsp.rename(`${this.file}.tmp`, this.file);
  }

  get selected() {
    return this.get(this.selectedId);
  }

  get(id) {
    const found = this.list.find((i) => i.id === id);
    if (!found) throw new Error(t('Nie ma takiej instancji.'));
    return found;
  }

  /** home: lista modów i kopie modpacka; instance: folder, który widzi gra. Reszta plików jest wspólna. */
  dirs({ id, version }) {
    const shared = layout(this.root);
    if (id === MAIN.id) return { ...shared, home: this.root };
    const home = path.join(this.root, 'instances', id);
    const natives = path.join(shared.natives, version);
    return { ...shared, natives, home, instance: path.join(home, 'minecraft'), mods: path.join(home, 'minecraft', 'mods') };
  }

  async create({ name, version }) {
    if (!Object.hasOwn(VERSIONS, version)) throw new Error(t('Nieobsługiwana wersja Minecrafta.'));
    const instance = { id: randomUUID(), name: cleanName(name), version };
    await fsp.mkdir(this.dirs(instance).mods, { recursive: true });
    this.list.push(instance);
    this.selectedId = instance.id;
    await this.save();
    return instance;
  }

  async select(id) {
    this.selectedId = this.get(id).id;
    await this.save();
  }

  async rename(id, name) {
    this.assertOwn(id).name = cleanName(name);
    await this.save();
  }

  /** trash przenosi folder do kosza, bo w środku są światy gracza. */
  async remove(id, trash) {
    const { home } = this.dirs(this.assertOwn(id));
    if (await fsp.access(home).then(() => true, () => false)) await trash(home);
    this.list = this.list.filter((i) => i.id !== id);
    if (this.selectedId === id) this.selectedId = MAIN.id;
    await this.save();
  }

  assertOwn(id) {
    if (id === MAIN.id) throw new Error(t('Instancji DayClient nie można zmienić ani usunąć.'));
    return this.get(id);
  }

  toPublic() {
    return { selectedId: this.selectedId, list: this.list.map((i) => ({ ...i, main: i.id === MAIN.id, client: hasClient(i) })) };
  }
}

module.exports = { Instances, VERSIONS, hasClient };
