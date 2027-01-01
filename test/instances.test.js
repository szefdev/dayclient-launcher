'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Instances, VERSIONS, hasClient } = require('../src/main/instances');
const { ModManager } = require('../src/main/mods');
const { ResourcePacks } = require('../src/main/resourcepacks');

async function setup(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(root, { recursive: true }));
  return { root, instances: await new Instances(root).load() };
}
const exists = (p) => fsp.access(p).then(() => true, () => false);

test('na początku jest DayClient w dotychczasowym folderze', async (t) => {
  const { root, instances } = await setup(t);
  assert.equal(instances.selected.version, '1.21.11');
  assert.ok(hasClient(instances.selected));
  assert.equal(instances.dirs(instances.selected).instance, path.join(root, 'instance'));
  assert.equal(instances.dirs(instances.selected).home, root);
});

test('nowa instancja ma osobne mody i światy, a wspólne pliki gry', async (t) => {
  const { root, instances } = await setup(t);
  const created = await instances.create({ name: '  Stare   czasy ', version: '1.20.1' });
  assert.equal(created.name, 'Stare czasy');
  assert.equal(hasClient(created), false);
  const dirs = instances.dirs(created);
  assert.ok(dirs.mods.startsWith(path.join(root, 'instances', created.id)));
  assert.equal(dirs.assets, path.join(root, 'assets'));
  const again = await new Instances(root).load();
  assert.deepEqual(again.toPublic(), instances.toPublic());
  assert.equal(again.selectedId, created.id);
});

test('usunięcie oddaje do kosza tylko folder instancji i wraca do DayClienta', async (t) => {
  const { root, instances } = await setup(t);
  const created = await instances.create({ name: 'A', version: '1.21.4' });
  const trashed = [];
  await instances.remove(created.id, async (dir) => { trashed.push(dir); });
  assert.deepEqual(trashed, [path.join(root, 'instances', created.id)]);
  assert.equal(instances.selectedId, 'dayclient');
  await assert.rejects(instances.remove('dayclient', assert.fail), /DayClient/);
});

test('gdy kosz nie działa, instancja zostaje', async (t) => {
  const { instances } = await setup(t);
  const created = await instances.create({ name: 'A', version: '1.21.4' });
  await assert.rejects(instances.remove(created.id, async () => { throw new Error('kosz'); }), /kosz/);
  assert.equal(instances.selectedId, created.id);
});

test('odrzuca nieznane wersje, puste nazwy i uszkodzony zapis', async (t) => {
  const { root, instances } = await setup(t);
  await assert.rejects(instances.create({ name: 'A', version: '1.19.4' }));
  await assert.rejects(instances.create({ name: ' ', version: '1.21' }));
  await fsp.writeFile(path.join(root, 'instances.json'), JSON.stringify({ selectedId: 'x', list: [{ id: '../..', name: 'zła', version: '1.21' }, null] }));
  assert.equal((await new Instances(root).load()).list.length, 1);
  assert.equal(Object.keys(VERSIONS).length, 18);
});

test('instancja bez DayClienta nie dostaje jego pliku, a options.txt ma numer swojej wersji', async (t) => {
  const { instances } = await setup(t);
  const dirs = instances.dirs(await instances.create({ name: 'A', version: '1.20.1' }));
  await fsp.writeFile(path.join(dirs.mods, 'fabric-api-0.92.jar'), 'x');
  const mods = new ModManager({ root: dirs.home, modsDir: dirs.mods, bundledDir: null, mcVersion: '1.20.1' });
  await mods.ensureRequired();
  assert.deepEqual(await fsp.readdir(dirs.mods), ['fabric-api-0.92.jar']);
  await new ResourcePacks({ instanceDir: dirs.instance, mods }).writeEnabled('a.zip', true);
  assert.match(await fsp.readFile(path.join(dirs.instance, 'options.txt'), 'utf8'), /^version:3465\n/);
  assert.ok(await exists(dirs.home));
});
