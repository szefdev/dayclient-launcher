'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const download = require('../src/main/download');
const { ModManager, pickVersion, safeJarName, FABRIC_API_ID } = require('../src/main/mods');

const JAR = Buffer.from('PK test');
const sha512 = crypto.createHash('sha512').update(JAR).digest('hex');
const version = (project, extra = {}) => ({
  id: `${project}-v1`, project_id: project, version_number: '1', version_type: 'release', date_published: '2026-01-01',
  loaders: ['fabric'], game_versions: ['1.21.11'], dependencies: [],
  files: [{ primary: true, filename: `${project}.jar`, url: `https://cdn/${project}.jar`, hashes: { sha512 } }], ...extra,
});

/** Udawany Modrinth: { id projektu: wersja } */
async function setup(t, projects) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(root, { recursive: true }));
  const bundledDir = path.join(root, 'bundled');
  await fsp.mkdir(bundledDir);
  await fsp.writeFile(path.join(bundledDir, 'dayclient-2.jar'), JAR);
  download.configure({
    fetch: async (raw, options) => {
      const url = new URL(raw);
      if (url.host === 'cdn') return new Response(JAR);
      if (url.pathname === '/v2/projects') return Response.json(JSON.parse(url.searchParams.get('ids')).map((id) => ({ id, title: id.toUpperCase() })));
      if (url.pathname === '/v2/version_files') {
        return Response.json(JSON.parse(options.body).hashes.includes(sha512) ? { [sha512]: { project_id: 'znany' } } : {});
      }
      const id = /project\/([^/]+)/.exec(url.pathname)?.[1];
      return Response.json(projects[id] ? [projects[id]] : []);
    },
  });
  const modsDir = path.join(root, 'mods');
  return { mods: new ModManager({ root, modsDir, bundledDir }), modsDir, bundledDir };
}

test('stabilna wersja przed nowszą betą, obce wersje gry odpadają', () => {
  const picked = pickVersion([
    version('a', { id: 'beta', version_type: 'beta', date_published: '2026-05-01' }),
    version('a', { id: 'stable' }),
    version('a', { id: 'old', game_versions: ['1.20'], date_published: '2026-06-01' }),
  ]);
  assert.equal(picked.id, 'stable');
});

test('nazwa pliku nie wychodzi poza folder modów', () => {
  assert.equal(safeJarName('../../evil.jar'), 'evil.jar');
  assert.equal(safeJarName('..\\..\\evil.jar'), 'evil.jar');
  assert.throws(() => safeJarName('evil.exe'));
});

test('instaluje zależności, przełącza i usuwa', async (t) => {
  const { mods, modsDir } = await setup(t, {
    a: version('a', { dependencies: [{ dependency_type: 'required', project_id: 'b' }, { dependency_type: 'optional', project_id: 'c' }] }),
    b: version('b'),
  });
  assert.deepEqual(await mods.install('a'), { added: ['A', 'B'], warnings: [] });
  await mods.setEnabled('b.jar', false);
  assert.deepEqual((await fsp.readdir(modsDir)).sort(), ['a.jar', 'b.jar.disabled']);
  await mods.remove('b.jar');
  assert.deepEqual((await mods.list()).map((m) => m.title), ['A']);
});

test('odrzuca plik ze złą sumą kontrolną', async (t) => {
  const bad = version('a');
  bad.files[0].hashes = { sha512: 'zla' };
  const { mods, modsDir } = await setup(t, { a: bad });
  await assert.rejects(mods.install('a'), /Uszkodzony/);
  assert.deepEqual(await fsp.readdir(modsDir), []);
});

test('nowy DayClient zastępuje stary i nie da się go usunąć', async (t) => {
  const { mods, modsDir, bundledDir } = await setup(t, { [FABRIC_API_ID]: version(FABRIC_API_ID) });
  await mods.ensureRequired();
  await fsp.rename(path.join(bundledDir, 'dayclient-2.jar'), path.join(bundledDir, 'dayclient-3.jar'));
  await mods.ensureRequired();
  assert.deepEqual((await fsp.readdir(modsDir)).sort(), [`${FABRIC_API_ID}.jar`, 'dayclient-3.jar']);
  await assert.rejects(mods.remove('dayclient-3.jar'), /wymagany/);
});

test('przenoszenie z innego launchera pomija niepasujące mody i nie rusza oryginałów', async (t) => {
  const { mods, modsDir, bundledDir } = await setup(t, { znany: version('znany') });
  const other = path.join(path.dirname(bundledDir), 'inny');
  await fsp.mkdir(other);
  await fsp.writeFile(path.join(other, 'stara-wersja.jar'), JAR);
  await fsp.writeFile(path.join(other, 'obcy.jar'), 'cos innego');
  await fsp.writeFile(path.join(other, 'odznaczony.jar'), 'jeszcze cos');
  const { added, failed } = await mods.importFrom(other, ['stara-wersja.jar', 'obcy.jar']);
  assert.deepEqual(added, ['stara-wersja.jar']);
  assert.deepEqual(failed.map((f) => f.title), ['obcy.jar']);
  assert.deepEqual(await fsp.readdir(modsDir), ['znany.jar']);
  assert.equal((await fsp.readdir(other)).length, 3);
  assert.equal((await mods.readFolder(other)).find((m) => m.name === 'stara-wersja.jar').present, true);
});
