'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Friends } = require('../src/main/friends');

const account = { id: 'a'.repeat(32), name: 'Ala', accessToken: 'tajny' };
const json = (status, body) => new Response(JSON.stringify(body), { status });

/** Udawany serwer: `reply` odpowiada na polecenia po zalogowaniu. */
function setup(reply, { joinStatus = 204 } = {}) {
  const calls = [];
  let tokens = 0;
  const request = async (url, options = {}) => {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, body });
    if (url === 'join') return new Response(null, { status: joinStatus });
    if (body.action === 'challenge') return json(200, { data: { nonce: 'kod' } });
    if (body.action === 'login') return json(200, { data: { token: `t${++tokens}` } });
    return reply(body);
  };
  return { calls, friends: new Friends({ request, getAccount: async () => account, api: 'api', mojang: 'join' }) };
}

test('loguje się raz, a token konta trafia tylko do Mojang', async () => {
  const { calls, friends } = setup(() => json(200, { data: { friends: [] } }));
  await Promise.all([friends.sync('launcher', 'stand'), friends.sync('launcher', 'stand')]);
  assert.equal(calls.filter((c) => c.body.action === 'login').length, 1);
  const join = calls.find((c) => c.url === 'join').body;
  assert.equal(join.serverId, crypto.createHash('sha1').update('dayclient-friends:kod').digest('hex'));
  assert.ok(!JSON.stringify(calls.filter((c) => c.url === 'api')).includes('tajny'));
});

test('odnawia wygasłą sesję tylko raz', async () => {
  const { calls, friends } = setup(({ token }) => (token === 't1' ? json(401, { error: 'session' }) : json(200, { data: { ok: 1 } })));
  assert.deepEqual(await friends.run('send', { chat: 1, text: 'hej', token: 'cudzy' }), { ok: 1 });
  assert.equal(calls.at(-1).body.token, 't2');
  const broken = setup(() => json(401, { error: 'session' }));
  await assert.rejects(broken.friends.sync());
  assert.equal(broken.calls.filter((c) => c.body.action === 'login').length, 2);
});

test('błędy są zrozumiałe dla gracza', async () => {
  await assert.rejects(setup(() => json(429, { error: 'slow' })).friends.sync(), /Za szybko/);
  await assert.rejects(setup(() => new Response('<html>404</html>', { status: 404 })).friends.sync(), /Serwer znajomych nie odpowiada/);
  await assert.rejects(setup(() => new Response('<html>ok</html>')).friends.sync(), /Serwer znajomych nie odpowiada/);
  await assert.rejects(setup(null, { joinStatus: 403 }).friends.sync(), /potwierdzić konta/);
});

test('okno nie wyśle dowolnego polecenia ani nie pobierze dowolnego adresu', async () => {
  const { calls, friends } = setup(() => json(200, { data: {} }));
  await assert.rejects(friends.run('login', {}));
  await assert.rejects(friends.run('logout', {}));
  assert.equal(await friends.skin('https://example.com/x.png'), null);
  assert.equal(await friends.skin('https://textures.minecraft.net/texture/../x'), null);
  assert.equal(calls.length, 0);
});
