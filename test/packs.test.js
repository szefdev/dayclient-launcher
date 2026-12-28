'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const download = require('../src/main/download');
const { ModManager, FABRIC_API_ID } = require('../src/main/mods');
const { ResourcePacks, safeZipName } = require('../src/main/resourcepacks');
const { ModpackManager, parsePack, safePath } = require('../src/main/modpack');

/** Zip bez kompresji: { nazwa: treść } */
function zip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const [n, data] = [Buffer.from(name), Buffer.from(content)];
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(n.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt16LE(n.length, 28);
    header.writeUInt32LE(offset, 42);
    parts.push(local, n, data);
    central.push(header, n);
    offset += 30 + n.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}
const mod = (id, extra = {}) => zip({ 'fabric.mod.json': JSON.stringify({ id, version: '1.0.0', name: id, ...extra }) });
const sha512 = (data) => crypto.createHash('sha512').update(data).digest('hex');

/** Udawany Modrinth. files: { adres: treść }, projects: { id: { loader, file, dependencies, version } } */
async function setup(t, { projects = {}, files = {} } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(root, { recursive: true }));
  const bundledDir = path.join(root, 'bundled');
  await fsp.mkdir(bundledDir);
  await fsp.writeFile(path.join(bundledDir, 'dayclient-2.jar'), mod('dayclient', { breaks: { zly: '*' } }));
  projects[FABRIC_API_ID] ||= { file: 'fabric-api.jar', data: mod('fabric-api') };
  const version = (id) => {
    const p = projects[id];
    return {
      id: `${id}-${p.version || 'v1'}`, project_id: id, version_number: p.version || 'v1', version_type: 'release', date_published: '2026-01-01',
      loaders: [p.loader || 'fabric'], game_versions: ['1.21.11'],
      dependencies: (p.requires || []).map((project_id) => ({ dependency_type: 'required', project_id })),
      files: [{ primary: true, filename: p.file, url: `https://pobierz/${id}`, hashes: { sha512: sha512(p.data) } }],
    };
  };
  const info = (id) => ({ id, slug: id, title: id.toUpperCase(), loaders: [projects[id]?.loader || 'fabric'] });
  download.configure({
    fetch: async (raw) => {
      const url = new URL(raw);
      if (url.host === 'pobierz') return new Response(projects[url.pathname.slice(1)].data);
      if (url.host === 'cdn.modrinth.com') return new Response(files[raw]);
      if (url.pathname === '/v2/projects') return Response.json(JSON.parse(url.searchParams.get('ids')).map(info));
      const [, id, rest] = /project\/([^/]+)(\/version)?/.exec(url.pathname);
      if (!projects[id]) return new Response('', { status: 404 });
      return Response.json(rest ? [version(id)] : info(id));
    },
  });
  const instanceDir = path.join(root, 'instance');
  const mods = new ModManager({ root, modsDir: path.join(instanceDir, 'mods'), bundledDir });
  const resources = new ResourcePacks({ instanceDir, mods });
  const modpack = new ModpackManager({ root, instanceDir, mods, resources });
  await mods.ensureRequired();
  const read = (name) => fsp.readFile(path.join(instanceDir, name), 'utf8');
  const write = async (name, data) => {
    await fsp.mkdir(path.dirname(path.join(instanceDir, name)), { recursive: true });
    await fsp.writeFile(path.join(instanceDir, name), data);
  };
  return { mods, resources, modpack, projects, files, read, write, names: async () => (await fsp.readdir(path.join(instanceDir, 'mods'))).sort() };
}

const cdn = (id, name) => `https://cdn.modrinth.com/data/${id}/versions/v1/${name}`;
function mrpack(jars, { overrides = {}, minecraft = '1.21.11', extra = [] } = {}) {
  const files = Object.entries(jars).map(([id, data]) => ({
    path: `mods/${id}.jar`, downloads: [cdn(id, `${id}.jar`)], fileSize: data.length, hashes: { sha512: sha512(data) },
  }));
  return zip({
    'modrinth.index.json': JSON.stringify({ formatVersion: 1, game: 'minecraft', files: [...files, ...extra], dependencies: { minecraft, 'fabric-loader': '0.18.0' } }),
    ...Object.fromEntries(Object.entries(overrides).map(([name, data]) => [`overrides/${name}`, data])),
  });
}
function withPack(jars, options) {
  return {
    projects: { paczka: { file: 'paczka.mrpack', data: mrpack(jars, options) } },
    files: Object.fromEntries(Object.entries(jars).map(([id, data]) => [cdn(id, `${id}.jar`), data])),
  };
}

test('resource pack włącza się w grze nad innymi, a wyłączony i usunięty znika z ustawień', async (t) => {
  const { resources, read, write } = await setup(t, { projects: { ladny: { loader: 'minecraft', file: 'ladny.zip', data: zip({ 'pack.mcmeta': '{}' }) } } });
  await write('options.txt', 'version:4671\nfov:0.5\nresourcePacks:["vanilla","file/stary.zip"]\nincompatibleResourcePacks:[]\n');
  assert.deepEqual(await resources.install('ladny'), { added: ['LADNY'], warnings: [] });
  assert.match(await read('options.txt'), /^version:4671\nfov:0\.5\nresourcePacks:\["vanilla","file\/stary\.zip","file\/ladny\.zip"\]$/m);
  assert.deepEqual((await resources.list()).map((p) => [p.title, p.enabled]), [['LADNY', true]]);
  await resources.setEnabled('ladny.zip', false);
  assert.deepEqual((await resources.list()).map((p) => p.enabled), [false]);
  await resources.setEnabled('ladny.zip', true);
  await resources.remove('ladny.zip');
  assert.deepEqual(await resources.list(), []);
  assert.doesNotMatch(await read('options.txt'), /ladny/);
});

test('aktualizacja resource packa zostawia jego miejsce, a wyłączony zostaje wyłączony', async (t) => {
  const data = zip({ 'pack.mcmeta': '{}' });
  const { resources, projects, read } = await setup(t, {
    projects: { a: { loader: 'minecraft', file: 'a1.zip', data }, b: { loader: 'minecraft', file: 'b1.zip', data }, c: { loader: 'minecraft', file: 'c1.zip', data } },
  });
  for (const id of ['a', 'b', 'c']) await resources.install(id);
  await resources.setEnabled('c1.zip', false);
  Object.assign(projects.a, { file: 'a2.zip', version: 'v2' });
  Object.assign(projects.c, { file: 'c2.zip', version: 'v2' });
  assert.deepEqual((await resources.updateAll()).updated, ['A', 'C']);
  assert.match(await read('options.txt'), /^resourcePacks:\["file\/a2\.zip","file\/b1\.zip"\]$/m);
  assert.deepEqual((await resources.list()).map((p) => p.file), ['a2.zip', 'b1.zip', 'c2.zip']);
});

test('resource pack dodaje też wymaganego moda, a brak jednego nie przerywa', async (t) => {
  const { resources, names } = await setup(t, {
    projects: {
      paczka: { loader: 'minecraft', file: 'paczka.zip', data: zip({ 'pack.mcmeta': '{}' }), requires: ['potrzebny', 'nieistniejacy'] },
      potrzebny: { file: 'potrzebny.jar', data: mod('potrzebny') },
    },
  });
  const { added, warnings } = await resources.install('paczka');
  assert.deepEqual(added, ['PACZKA', 'POTRZEBNY']);
  assert.equal(warnings.length, 1);
  assert.ok((await names()).includes('potrzebny.jar'));
});

test('modpack: usunięcie przywraca mody i pliki gracza sprzed instalacji', async (t) => {
  const jars = { wspolny: mod('wspolny', { version: '2.0.0' }), nowy: mod('nowy', { depends: { wspolny: '>=2' } }) };
  const { mods, modpack, projects, names, read, write } = await setup(t, withPack(jars, {
    overrides: { 'config/moje.json': 'z paczki', 'config/nowe.json': 'z paczki', 'config/zmienione.json': 'z paczki', 'saves/Swiat/level.dat': 'swiat' },
  }));
  projects.wspolny = { file: 'wspolny-stary.jar', data: mod('wspolny') };
  await mods.install('wspolny');
  await write('config/moje.json', 'gracza');
  const before = await names();

  const { count, skipped } = await modpack.install('paczka');
  assert.deepEqual([count, skipped], [2, []]);
  assert.deepEqual(await names(), ['dayclient-2.jar', 'fabric-api.jar', 'nowy.jar', 'wspolny.jar']);
  assert.deepEqual((await mods.list()).filter((m) => m.pack).map((m) => m.title), ['NOWY', 'WSPOLNY']);
  assert.equal(await read('config/moje.json'), 'gracza');
  await write('config/zmienione.json', 'gracz zmienił');

  await modpack.remove();
  assert.equal(await modpack.current(), null);
  assert.deepEqual(await names(), before);
  assert.equal((await mods.list()).find((m) => m.id === 'wspolny').version, 'v1');
  assert.equal(await read('config/moje.json'), 'gracza');
  assert.equal(await read('config/zmienione.json'), 'gracz zmienił');
  assert.equal(await read('saves/Swiat/level.dat'), 'swiat');
  await assert.rejects(read('config/nowe.json'), /ENOENT/);
});

test('modpack pomija mody, które kłócą się z DayClientem, razem z tymi, które ich wymagają', async (t) => {
  const { modpack, names } = await setup(t, withPack({ dobry: mod('dobry'), zly: mod('zly'), zalezny: mod('zalezny', { depends: { zly: '*' } }), dayclient: mod('dayclient') }));
  const { skipped } = await modpack.install('paczka');
  assert.deepEqual(skipped.map((s) => s.title), ['zly', 'zalezny']);
  assert.deepEqual(await names(), ['dayclient-2.jar', 'dobry.jar', 'fabric-api.jar']);
});

test('po usunięciu modpacka zostaje mod, którego wymaga mod gracza', async (t) => {
  const { mods, modpack, projects, names } = await setup(t, withPack({ biblioteka: mod('biblioteka'), zbedny: mod('zbedny') }));
  await modpack.install('paczka');
  projects.gracza = { file: 'gracza.jar', data: mod('gracza', { depends: { biblioteka: '*' } }) };
  await mods.install('gracza');
  await modpack.remove();
  assert.deepEqual(await names(), ['biblioteka.jar', 'dayclient-2.jar', 'fabric-api.jar', 'gracza.jar']);
  assert.equal((await mods.list()).find((m) => m.file === 'biblioteka.jar').pack, false);
});

test('nowa wersja modpacka zastępuje starą, a nieudane pobieranie niczego nie zmienia', async (t) => {
  const { modpack, projects, files, names } = await setup(t, withPack({ stary: mod('stary') }));
  await modpack.install('paczka');
  assert.equal(await modpack.update(), null);
  const nowy = mod('nowy');
  Object.assign(projects.paczka, { version: 'v2', data: mrpack({ nowy }) });
  files[cdn('nowy', 'nowy.jar')] = 'popsute';
  await assert.rejects(modpack.update(), /Uszkodzony/);
  assert.ok((await names()).includes('stary.jar'));
  files[cdn('nowy', 'nowy.jar')] = nowy;
  assert.equal((await modpack.update()).count, 1);
  assert.deepEqual(await names(), ['dayclient-2.jar', 'fabric-api.jar', 'nowy.jar']);
});

test('modpack włącza swoje resource packi pod paczkami gracza', async (t) => {
  const { modpack, read, write } = await setup(t, withPack({ a: mod('a') }, {
    overrides: { 'options.txt': 'resourcePacks:["vanilla","file/z-paczki.zip","file/brak.zip"]\n', 'resourcepacks/z-paczki.zip': 'zip' },
  }));
  const options = 'version:4671\nresourcePacks:["vanilla","file/moja.zip"]\nincompatibleResourcePacks:[]\n';
  await write('options.txt', options);
  await modpack.install('paczka');
  assert.match(await read('options.txt'), /^resourcePacks:\["vanilla","file\/z-paczki\.zip","file\/moja\.zip"\]$/m);
  await modpack.remove();
  assert.equal(await read('options.txt'), options);
});

test('modpack nie zapisuje poza folderem gry i nie pobiera z obcych stron', () => {
  for (const bad of ['../x', 'mods/../../x', '/etc/x', 'C:/x', 'a\\..\\..\\x', '', 'modpack-backup/x', 'config/x. ']) assert.throws(() => safePath(bad), bad);
  assert.equal(safePath('config\\a/./b.json'), 'config/a/b.json');
  assert.equal(safeZipName('../../a.zip'), 'a.zip');
  assert.throws(() => safeZipName('a.exe'));
  const file = (url) => ({ path: 'mods/a.jar', downloads: [url], hashes: { sha512: 'x' } });
  for (const url of ['https://zla.strona/a.jar', 'http://cdn.modrinth.com/a.jar', 'file:///a.jar']) assert.throws(() => parsePack(mrpack({}, { extra: [file(url)] })), url);
  assert.throws(() => parsePack(mrpack({}, { overrides: { '../../x': '' } })));
  assert.throws(() => parsePack(mrpack({}, { minecraft: '1.20.1' })), /1\.20\.1/);
  assert.equal(parsePack(mrpack({}, { extra: [{ ...file('https://zla.strona/a.jar'), env: { client: 'unsupported' } }] })).files.length, 0);
});
