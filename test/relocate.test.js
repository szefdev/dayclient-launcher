'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { resolveTarget, inspect, moveGame, recover } = require('../src/main/relocate');

const WORLD = path.join('instance', 'saves', 'Świat', 'level.dat');
const has = (...p) => fsp.access(path.join(...p)).then(() => true, () => false);
const otherDisk = async () => { throw Object.assign(new Error('inny dysk'), { code: 'EXDEV' }); };

async function setup(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(dir, { recursive: true }));
  const [from, to, journal] = ['stary', 'nowy', 'move.json'].map((n) => path.join(dir, n));
  await fsp.mkdir(path.join(from, path.dirname(WORLD)), { recursive: true });
  await fsp.writeFile(path.join(from, WORLD), 'moje domy');
  await fsp.writeFile(path.join(from, 'mods.json'), '{}');
  await fsp.writeFile(path.join(from, 'settings.json'), '{}');
  return { dir, from, to, journal };
}

for (const [name, rename] of [['ten sam dysk', undefined], ['inny dysk', otherDisk]]) {
  test(`przenosi światy i mody, ustawienia zostają: ${name}`, async (t) => {
    const { from, to, journal } = await setup(t);
    let oldThereAtCommit;
    await moveGame({ from, to, journal, rename, commit: async () => { oldThereAtCommit = await has(from, WORLD); } });
    assert.equal(await fsp.readFile(path.join(to, WORLD), 'utf8'), 'moje domy');
    assert.equal(await has(to, 'mods.json'), true);
    assert.equal(await has(from, 'instance'), false);
    assert.equal(await has(from, 'settings.json'), true);
    assert.equal(await has(journal), false);
    if (rename) assert.equal(oldThereAtCommit, true); // kopia zapisana, zanim znikną stare pliki
  });
}

test('błąd w połowie zostawia stare pliki nietknięte', async (t) => {
  const { from, to, journal } = await setup(t);
  let calls = 0;
  const rename = async (a, b) => {
    if (++calls === 2) throw Object.assign(new Error('zajęty'), { code: 'EPERM' });
    return fsp.rename(a, b);
  };
  await assert.rejects(moveGame({ from, to, journal, rename, commit: () => assert.fail() }), /zajęty/);
  assert.equal(await has(from, WORLD), true);
  assert.equal(await has(from, 'mods.json'), true);
});

test('po wyłączeniu komputera w trakcie wraca do starego folderu', async (t) => {
  const { from, to, journal } = await setup(t);
  await fsp.mkdir(to);
  await fsp.rename(path.join(from, 'instance'), path.join(to, 'instance'));
  await fsp.writeFile(journal, JSON.stringify({ mode: 'rename', from, to, items: ['instance', 'mods.json'] }));
  await recover({ journal, current: from });
  assert.equal(await has(from, WORLD), true);

  await fsp.cp(path.join(from, 'instance'), path.join(to, 'instance'), { recursive: true });
  await fsp.writeFile(journal, JSON.stringify({ mode: 'copy', from, to, items: ['instance'] }));
  await recover({ journal, current: from });
  assert.equal(await has(from, WORLD), true);
  assert.equal(await has(to, 'instance'), false);
});

test('po zapisaniu nowego folderu odzyskiwanie niczego nie cofa', async (t) => {
  const { from, to, journal } = await setup(t);
  await moveGame({ from, to, journal, commit: async () => {} });
  await fsp.writeFile(journal, JSON.stringify({ mode: 'copy', from, to, items: ['instance'] }));
  await recover({ journal, current: to });
  assert.equal(await has(to, WORLD), true);
});

test('wybór folderu', async (t) => {
  const { dir, from, to } = await setup(t);
  await fsp.mkdir(to);
  assert.equal(await resolveTarget(to), to);
  assert.equal(await resolveTarget(dir), path.join(dir, 'DayClient'));
  assert.deepEqual(await inspect(to, { current: from }), { hasGame: false });
  await assert.rejects(inspect(from, { current: from }), /już jest/);
  await assert.rejects(inspect(path.join(from, 'instance', 'x'), { current: from }), /poza/);
  await assert.rejects(inspect(path.join(dir, 'gry!'), { current: from }), /!/);
  await assert.rejects(inspect(path.join(dir, 'app', 'x'), { current: from, forbidden: [path.join(dir, 'app')] }), /launchera/);
});
