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

  await t.test('zaproszenie, przyjęcie i rozmowa', async () => {
    await assert.rejects(ala('invite', { name: 'Nikt' }), /no_player/);
    await assert.rejects(ala('invite', { name: 'ala' }), /self/);
    await ala('invite', { name: 'bartek' });
    await assert.rejects(ala('invite', { name: 'Bartek' }), /already_invited/);
    await assert.rejects(ala('accept', { id: ID.Bartek }), /no_invite/);
    assert.deepEqual((await bartek.sync()).incoming.map((u) => u.name), ['Ala']);
    await bartek('accept', { id: ID.Ala });
    const [friend] = (await ala.sync()).friends;
    assert.equal(friend.name, 'Bartek');
    assert.equal(friend.status, 'launcher');
    await ala('send', { chat: friend.chat, text: '  cześć 👋\u0000  ' });
    const seen = (await bartek.sync()).friends[0];
    assert.equal(seen.unread, 1);
    const { messages, more } = await bartek('messages', { chat: seen.chat });
    assert.deepEqual([messages[0].text, messages[0].name, more], ['cześć 👋', 'Ala', false]);
    await bartek('read', { chat: seen.chat, last: messages[0].id });
    assert.equal((await bartek.sync()).friends[0].unread, 0);
    assert.equal((await ala.sync()).friends[0].unread, 0);
    for (const text of ['', '   ', 'a'.repeat(501), null, ['x']]) await assert.rejects(ala('send', { chat: friend.chat, text }), /text/);
    await ala('send', { chat: friend.chat, text: 'ż'.repeat(500) });
  });

  await t.test('obcy nie widzi cudzej rozmowy', async () => {
    const { chat } = (await ala.sync()).friends[0];
    await assert.rejects(celina('messages', { chat }), /no_chat/);
    await assert.rejects(celina('send', { chat, text: 'hej' }), /no_chat/);
  });

  await t.test('grupy', async () => {
    await assert.rejects(ala('groupCreate', { name: 'Ekipa', ids: [ID.Celina] }), /not_friend/);
    assert.equal((await ala.sync()).groups.length, 0);
    const { chat } = await ala('groupCreate', { name: 'Ekipa', ids: [ID.Bartek] });
    await ala('send', { chat, text: 'przed Celiną' });
    await celina('invite', { name: 'Ala' });
    await ala('invite', { name: 'Celina' }); // obie strony zaprosiły, więc to od razu znajomość
    await assert.rejects(bartek('groupAdd', { chat, id: ID.Celina }), /not_owner/);
    await ala('groupAdd', { chat, id: ID.Celina });
    await bartek('send', { chat, text: 'hej Celina' });
    assert.deepEqual((await celina('messages', { chat })).messages.map((m) => m.text), ['hej Celina']);
    assert.equal((await celina.sync()).groups[0].unread, 1);
    await assert.rejects(bartek('groupRemove', { chat, id: ID.Celina }), /not_owner/);
    await ala('groupRemove', { chat, id: ID.Ala });
    assert.equal((await ala.sync()).groups.length, 0);
    assert.equal((await bartek.sync()).groups[0].owner, ID.Bartek);
    await assert.rejects(ala('messages', { chat }), /no_chat/);
  });

  await t.test('usunięcie i blokada', async () => {
    const { chat } = (await bartek.sync()).friends[0];
    await bartek('block', { id: ID.Ala });
    assert.equal((await ala.sync()).friends.some((f) => f.id === ID.Bartek), false);
    await assert.rejects(ala('send', { chat, text: 'halo' }), /not_friend/);
    await assert.rejects(ala('invite', { name: 'Bartek' }), /unavailable/);
    assert.deepEqual((await bartek.sync()).blocked.map((u) => u.name), ['Ala']);
    await bartek('unblock', { id: ID.Ala });
    await ala('invite', { name: 'Bartek' });
  });

  await t.test('stronicowanie, limit wiadomości i wylogowanie', async () => {
    const { chat } = (await celina.sync()).friends[0];
    for (let i = 0; i < 10; i++) await celina('send', { chat, text: `nr ${i}` }).catch((e) => assert.match(e.message, /slow/));
    await assert.rejects(celina('send', { chat, text: 'za dużo' }), /slow/);
    const { messages } = await celina('messages', { chat });
    assert.deepEqual((await celina('messages', { chat, after: messages[2].id })).messages, messages.slice(3));
    assert.deepEqual((await celina('messages', { chat, before: messages[2].id })).messages, messages.slice(0, 2));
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
