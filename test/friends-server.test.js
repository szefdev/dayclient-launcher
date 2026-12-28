'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const modules = spawnSync('php', ['-m'], { encoding: 'utf8' }).stdout || '';
const skip = !/pdo_sqlite/i.test(modules) && 'brak PHP z pdo_sqlite';
const ID = { Ala: 'a'.repeat(32), Bartek: 'b'.repeat(32), Celina: 'c'.repeat(32) };

/** Uruchamia prawdziwy friends.php i udawany serwer sesji Mojang. */
async function start(t) {
  const joined = new Map();
  const mojang = http.createServer((req, res) => {
    const { searchParams } = new URL(req.url, 'http://x');
    const name = searchParams.get('username');
    if (joined.get(name) !== searchParams.get('serverId')) return res.writeHead(204).end();
    res.end(JSON.stringify({ id: ID[name], name, properties: [] }));
  });
  await new Promise((r) => mojang.listen(0, '127.0.0.1', r));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'friends-'));
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const php = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', path.join(__dirname, '../server')], {
    stdio: 'ignore', env: { ...process.env, DAYCLIENT_FRIENDS_DATA: data, DAYCLIENT_SESSION_SERVER: `http://127.0.0.1:${mojang.address().port}` },
  });
  t.after(async () => {
    php.kill();
    mojang.close();
    await new Promise((r) => php.once('exit', r));
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5 });
  });
  const url = `http://127.0.0.1:${port}/friends.php`;
  for (let i = 0; i < 100; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const post = async (body) => (await fetch(url, { method: 'POST', body: JSON.stringify(body) })).json();
  const login = async (name) => {
    const { nonce } = (await post({ action: 'challenge' })).data;
    joined.set(name, crypto.createHash('sha1').update(`dayclient-friends:${nonce}`).digest('hex'));
    const { token } = (await post({ action: 'login', name, nonce })).data;
    const call = async (action, input = {}) => {
      const { data: out, error } = await post({ token, action, ...input });
      if (error) throw new Error(error);
      return out;
    };
    return Object.assign(call, { sync: () => call('sync') });
  };
  return { post, login, data };
}

test('serwer znajomych', { skip }, async (t) => {
  const { post, login, data } = await start(t);

  await t.test('nie wpuszcza bez potwierdzenia z Mojang', async () => {
    const { nonce } = (await post({ action: 'challenge' })).data;
    assert.deepEqual(await post({ action: 'login', name: 'Ala', nonce }), { error: 'login' });
    assert.deepEqual(await post({ action: 'sync', token: 'x' }), { error: 'session' });
    assert.deepEqual(await post({ action: 'sync', token: ['x'] }), { error: 'text' });
  });

  const ala = await login('Ala');
  const bartek = await login('Bartek');
  const celina = await login('Celina');
  for (const user of [ala, bartek, celina]) await user.sync();

  await t.test('zaproszenie, przyjęcie i dane do połączenia', async () => {
    await assert.rejects(ala('invite', { name: 'Nikt' }), /no_player/);
    await assert.rejects(ala('invite', { name: 'ala' }), /self/);
    await assert.rejects(ala('signal', { to: ID.Bartek, data: 'x' }), /not_friend/);
    await ala('invite', { name: 'bartek' });
    await assert.rejects(ala('invite', { name: 'Bartek' }), /already_invited/);
    await assert.rejects(ala('accept', { id: ID.Bartek }), /no_invite/);
    await assert.rejects(ala('signal', { to: ID.Bartek, data: 'x' }), /not_friend/);
    assert.deepEqual((await bartek.sync()).incoming.map((u) => u.name), ['Ala']);
    await bartek('accept', { id: ID.Ala });
    const [friend] = (await ala.sync()).friends;
    assert.deepEqual([friend.name, friend.status], ['Bartek', 'launcher']);
    assert.equal((await bartek.sync()).friends[0].chat, friend.chat);
    const data = JSON.stringify({ sdp: 'v=0\r\no=- 1\r\n' });
    await ala('signal', { to: ID.Bartek, data });
    assert.deepEqual((await celina.sync()).signals, []);
    assert.deepEqual((await bartek.sync()).signals, [{ from: ID.Ala, data }]);
    assert.deepEqual((await bartek.sync()).signals, []);
    for (const bad of ['', 'a'.repeat(16_001), null, ['x']]) await assert.rejects(ala('signal', { to: ID.Bartek, data: bad }), /text/);
  });

  await t.test('grupy', async () => {
    await assert.rejects(ala('groupCreate', { name: 'Ekipa', ids: [ID.Celina] }), /not_friend/);
    assert.equal((await ala.sync()).groups.length, 0);
    const { chat } = await ala('groupCreate', { name: 'Ekipa', ids: [ID.Bartek] });
    await celina('invite', { name: 'Ala' });
    await ala('invite', { name: 'Celina' }); // obie strony zaprosiły, więc to od razu znajomość
    await assert.rejects(bartek('groupAdd', { chat, id: ID.Celina }), /not_owner/);
    await assert.rejects(bartek('signal', { to: ID.Celina, data: 'x' }), /not_friend/);
    await ala('groupAdd', { chat, id: ID.Celina });
    await bartek('signal', { to: ID.Celina, data: 'hej' });
    assert.deepEqual((await celina.sync()).signals, [{ from: ID.Bartek, data: 'hej' }]);
    assert.deepEqual((await celina.sync()).groups[0].members.map((m) => [m.name, m.status]), [['Ala', 'launcher'], ['Bartek', 'launcher'], ['Celina', 'launcher']]);
    await assert.rejects(bartek('groupRemove', { chat, id: ID.Celina }), /not_owner/);
    await ala('groupRemove', { chat, id: ID.Ala });
    assert.equal((await ala.sync()).groups.length, 0);
    assert.equal((await bartek.sync()).groups[0].owner, ID.Bartek);
  });

  await t.test('usunięcie, blokada i wylogowanie', async () => {
    await ala('signal', { to: ID.Bartek, data: 'przed blokadą' });
    await bartek('block', { id: ID.Ala });
    assert.deepEqual((await bartek.sync()).signals, []);
    assert.equal((await ala.sync()).friends.some((f) => f.id === ID.Bartek), false);
    await assert.rejects(ala('signal', { to: ID.Bartek, data: 'halo' }), /not_friend/);
    await assert.rejects(ala('invite', { name: 'Bartek' }), /unavailable/);
    assert.deepEqual((await bartek.sync()).blocked.map((u) => u.name), ['Ala']);
    await bartek('unblock', { id: ID.Ala });
    await ala('invite', { name: 'Bartek' });
    await celina('logout');
    await assert.rejects(celina.sync(), /session/);
    assert.equal((await ala.sync()).friends.find((f) => f.name === 'Celina').status, 'offline');
  });

  await t.test('baza ma losową nazwę i zakaz dostępu', () => {
    const names = fs.readdirSync(data);
    assert.equal(names.filter((n) => /^[0-9a-f]{32}\.sqlite$/.test(n)).length, 1);
    assert.ok(names.includes('.htaccess'));
  });
});
