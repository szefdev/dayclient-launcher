'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Wardrobe } = require('../src/main/wardrobe');
const { uploadSkin } = require('../src/main/auth');
const download = require('../src/main/download');

/** Nagłówek PNG wystarcza, bo szafa nie zagląda w piksele. */
function png(width, height, seed = 0) {
  const data = Buffer.alloc(40, seed);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(data);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}
const reply = (status, body) => new Response(Buffer.isBuffer(body) ? body : body && JSON.stringify(body), { status });
const textures = (SKIN) => ({ properties: [{ name: 'textures', value: Buffer.from(JSON.stringify({ textures: { SKIN } })).toString('base64') }] });

async function setup(t, answers = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(dir, { recursive: true }));
  const asked = [];
  const request = async (url) => { asked.push(url); return answers[url]?.() ?? reply(404, {}); };
  return { dir, asked, wardrobe: new Wardrobe({ dir: path.join(dir, 'skins'), request, isSlim: () => false }) };
}

test('dodaje skin z pliku, a inne pliki odrzuca', async (t) => {
  const { dir, wardrobe } = await setup(t);
  await fsp.writeFile(path.join(dir, 'Mój skin.png'), png(64, 64));
  await wardrobe.addFile(path.join(dir, 'Mój skin.png'));
  await wardrobe.addFile(path.join(dir, 'Mój skin.png'));
  const list = await wardrobe.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'Mój skin');
  for (const bad of [png(128, 128), Buffer.from('tekst')]) await assert.rejects(wardrobe.add(bad, { name: 'x' }), /64×64/);
});

test('pobiera skin gracza po nicku', async (t) => {
  const url = 'http://textures.minecraft.net/texture/abc1';
  const { wardrobe } = await setup(t, {
    'https://api.mojang.com/users/profiles/minecraft/notch': () => reply(200, { id: '069a', name: 'Notch' }),
    'https://sessionserver.mojang.com/session/minecraft/profile/069a': () => reply(200, textures({ url, metadata: { model: 'slim' } })),
    'https://textures.minecraft.net/texture/abc1': () => reply(200, png(64, 64)),
  });
  await wardrobe.addPlayer(' notch ');
  const [skin] = await wardrobe.list();
  assert.deepEqual([skin.name, skin.slim], ['Notch', true]);
  await assert.rejects(wardrobe.addPlayer('nikt_taki'), /nikt_taki/);
  await assert.rejects(wardrobe.addPlayer('../x'), /nick/);
});

test('nie pobiera skina spoza serwera Minecrafta', async (t) => {
  const { asked, wardrobe } = await setup(t);
  await assert.rejects(wardrobe.keep({ name: 'A', skin: 'https://zly.pl/texture/abc' }));
  assert.deepEqual(asked, []);
});

test('zmiana zostawia poprzedni skin w szafie i zaznacza nowy', async (t) => {
  const old = 'https://textures.minecraft.net/texture/aa';
  const fresh = 'https://textures.minecraft.net/texture/bb';
  const { asked, wardrobe } = await setup(t, { [old]: () => reply(200, png(64, 64, 1)) });
  const id = await wardrobe.add(png(64, 64, 2), { name: 'Nowy' });
  await wardrobe.keep({ name: 'Ja', skin: old });
  await wardrobe.setSlim(id, true);
  await wardrobe.wear(id, async (data, slim) => { assert.equal(slim, true); assert.deepEqual(data, png(64, 64, 2)); return fresh; });
  const list = await wardrobe.list();
  assert.deepEqual(list.map((s) => [s.name, s.url, s.wornSlim]), [['Ja', old, false], ['Nowy', fresh, true]]);
  await wardrobe.keep({ name: 'Ja', skin: fresh }); // ten już jest, więc bez pobierania
  assert.equal(asked.length, 1);
});

test('nieudana zmiana niczego nie zaznacza, a usunięty skin znika z dysku', async (t) => {
  const { wardrobe } = await setup(t);
  const id = await wardrobe.add(png(64, 32), { name: 'A' });
  await assert.rejects(wardrobe.wear(id, async () => { throw new Error('429'); }), /429/);
  assert.equal((await wardrobe.list())[0].url, null);
  await wardrobe.remove(id);
  assert.deepEqual(await wardrobe.list(), []);
  await assert.rejects(fsp.access(wardrobe.file(id)));
});

test('wysyła skin w formacie, który rozumie serwer', async (t) => {
  let form;
  const server = http.createServer(async (req, res) => {
    form = await new Response(require('node:stream').Readable.toWeb(req), { headers: req.headers }).formData();
    res.end(JSON.stringify({ skins: [{ state: 'ACTIVE', url: 'http://textures.minecraft.net/texture/cc' }] }));
  }).listen(0, '127.0.0.1');
  await new Promise((done) => server.once('listening', done));
  t.after(() => { server.close(); download.configure({ fetch: globalThis.fetch }); });
  download.configure({ fetch: (url, options) => fetch(`http://127.0.0.1:${server.address().port}`, options) });
  const next = await uploadSkin({ id: '1', accessToken: 'x' }, png(64, 64, 3), true);
  assert.equal(next.skin, 'https://textures.minecraft.net/texture/cc');
  assert.equal(form.get('variant'), 'slim');
  assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), png(64, 64, 3));

  download.configure({ fetch: async () => reply(401, {}) });
  await assert.rejects(uploadSkin({ accessToken: 'x' }, png(64, 64), false), (e) => e.relogin === true);
});
