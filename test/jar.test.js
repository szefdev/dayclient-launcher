'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const download = require('../src/main/download');
const { versionMatches } = require('../src/main/jar');
const { ModManager, FABRIC_API_ID } = require('../src/main/mods');

/** Najprostsze archiwum zip bez kompresji. */
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(n.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(n.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(head, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}
const jar = (id, version, extra = {}) => zip({ 'fabric.mod.json': Buffer.from(JSON.stringify({ schemaVersion: 1, id, name: id.toUpperCase(), version, ...extra })) });

/** projects: { id: [[wersja, dane fabric.mod.json, zależności Modrinth], ...od najnowszej] } */
async function setup(t, projects) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(root, { recursive: true }));
  const files = new Map();
  const versions = new Map();
  for (const [id, list] of Object.entries(projects)) {
    list.forEach(([number, extra, dependencies = []], i) => {
      const data = jar(id === FABRIC_API_ID ? 'fabric-api' : id, number, extra);
      const url = `https://cdn/${id}-${number}.jar`;
      files.set(url, data);
      versions.set(`${id}-${number}`, {
        id: `${id}-${number}`, project_id: id, version_number: number, version_type: 'release', dependencies,
        date_published: new Date(2026, 0, 30 - i).toISOString(), loaders: ['fabric'], game_versions: ['1.21.11'],
        files: [{ primary: true, filename: `${id}-${number}.jar`, url, hashes: { sha512: crypto.createHash('sha512').update(data).digest('hex') } }],
      });
    });
  }
  download.configure({
    fetch: async (raw) => {
      const url = new URL(raw);
      if (files.has(raw)) return new Response(files.get(raw));
      if (url.pathname === '/v2/projects') return Response.json(JSON.parse(url.searchParams.get('ids')).map((id) => ({ id, title: id })));
      if (url.pathname.includes('/version_file/')) {
        const hash = url.pathname.split('/').pop();
        const known = [...versions.values()].find((v) => v.files[0].hashes.sha512 === hash);
        return known ? Response.json(known) : new Response('{}', { status: 404 });
      }
      const version = /\/version\/(.+)/.exec(url.pathname)?.[1];
      if (version) return Response.json(versions.get(version));
      const id = /project\/([^/]+)/.exec(url.pathname)[1];
      if (!projects[id]) return new Response('{}', { status: 404 });
      return Response.json([...versions.values()].filter((v) => v.project_id === id));
    },
  });
  const modsDir = path.join(root, 'mods');
  const local = async (name, data) => {
    const file = path.join(root, name);
    await fsp.writeFile(file, data);
    return file;
  };
  const names = async () => (await fsp.readdir(modsDir)).sort();
  return { mods: new ModManager({ root, modsDir, bundledDir: root }), local, names, root };
}

test('zakresy wersji Fabric', () => {
  const cases = [
    ['1.21.11', '~1.21.11', true], ['1.21.11', '1.21.x', true], ['1.21.11', '>1.21.10 <26.1.0', true],
    ['1.21.11', '1.20.1', false], ['1.21.11', '~1.20', false], ['1.21.11', ['1.21.10', '1.21.11'], true],
    ['0.8.15+mc1.21.11', '0.8.x', true], ['0.9.0', ['0.8.x'], false], ['1.21.11', '>=1.21.11-rc.1', true],
    ['2.0.0-beta.2', '>=2.0.0', false], ['2.0.0-beta.10', '>2.0.0-beta.2', true], ['1.4.0', '^1.2.3', true],
    ['2.0.0-beta.1', '^1.2.3', false], ['wersja', '*', true], ['wersja', 'inna', false],
  ];
  for (const [version, range, expected] of cases) assert.equal(versionMatches(version, range), expected, `${version} ${range}`);
});

test('plik .jar dostaje brakujące biblioteki z Modrinth', async (t) => {
  const { mods, local, names } = await setup(t, { lib: [['2.0', { depends: { base: '*' } }]], base: [['1.0']] });
  const result = await mods.addLocal(await local('moj.jar', jar('moj', '1', { depends: { lib: '>=2', minecraft: '~1.21.11', java: '>=21' } })));
  assert.deepEqual(result, { added: ['MOJ', 'lib', 'base'], warnings: [] });
  assert.deepEqual(await names(), ['base-1.0.jar', 'lib-2.0.jar', 'moj.jar']);
});

test('plik znany z Modrinth zachowuje się jak mod z Modrinth', async (t) => {
  const dep = [{ dependency_type: 'required', project_id: 'lib' }];
  const { mods, local, names } = await setup(t, { a: [['1.0', {}, dep]], lib: [['1.0']] });
  await mods.addLocal(await local('pobrany.jar', jar('a', '1.0')));
  assert.deepEqual(await names(), ['lib-1.0.jar', 'pobrany.jar']);
  assert.deepEqual((await mods.list()).map((m) => m.source), ['modrinth', 'modrinth']);
});

test('zależność spoza Modrinth daje ostrzeżenie', async (t) => {
  const { mods, local } = await setup(t, {});
  const { warnings } = await mods.addLocal(await local('moj.jar', jar('moj', '1', { depends: { nieznany: '*' } })));
  assert.match(warnings[0], /nieznany/);
});

test('odrzuca plik na inną wersję gry i plik spoza Fabric', async (t) => {
  const { mods, local, names } = await setup(t, {});
  await fsp.mkdir(mods.modsDir);
  await assert.rejects(mods.addLocal(await local('stary.jar', jar('stary', '1', { depends: { minecraft: '1.20.1' } }))), /1\.20\.1/);
  await assert.rejects(mods.addLocal(await local('forge.jar', zip({ 'META-INF/mods.toml': Buffer.from('x') }))), /nie jest modem na Fabric/);
  assert.deepEqual(await names(), []);
});

test('nowszy plik tego samego moda zastępuje stary', async (t) => {
  const { mods, local, names } = await setup(t, {});
  await mods.addLocal(await local('moj-1.jar', jar('moj', '1')));
  await mods.addLocal(await local('moj-2.jar', jar('moj', '2')));
  assert.deepEqual(await names(), ['moj-2.jar']);
});

test('za nowa zależność jest zamieniana na wymaganą, a aktualizacja jej nie psuje', async (t) => {
  const pin = [{ dependency_type: 'required', project_id: 'lib', version_id: 'lib-1.0' }];
  const { mods, names } = await setup(t, { lib: [['2.0'], ['1.0']], a: [['1.0', { depends: { lib: '1.x' } }, pin]] });
  await mods.install('lib');
  await mods.install('a');
  assert.deepEqual(await names(), ['a-1.0.jar', 'lib-1.0.jar']);
  assert.deepEqual(await mods.updateAll(), { updated: [], held: ['lib'] });
  assert.deepEqual(await names(), ['a-1.0.jar', 'lib-1.0.jar']);
});

test('włącza wyłączoną zależność', async (t) => {
  const { mods, names } = await setup(t, { lib: [['1.0']], a: [['1.0', { depends: { lib: '*' } }, [{ dependency_type: 'required', project_id: 'lib' }]]] });
  await mods.install('lib');
  await mods.setEnabled('lib-1.0.jar', false);
  await mods.install('a');
  assert.deepEqual(await names(), ['a-1.0.jar', 'lib-1.0.jar']);
});

test('nie instaluje modów, które się wykluczają', async (t) => {
  const { mods, names, root } = await setup(t, { a: [['1.0']], b: [['1.0', { breaks: { a: '*' } }]] });
  await mods.install('a');
  await assert.rejects(mods.install('b'), /nie działa razem z A/);
  assert.deepEqual(await names(), ['a-1.0.jar']);
  assert.deepEqual((await fsp.readdir(root)).filter((n) => n.startsWith('staging')), []);
});
