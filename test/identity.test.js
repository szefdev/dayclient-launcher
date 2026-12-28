'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Identity } = require('../src/main/identity');

const account = { id: 'a'.repeat(32), name: 'Ala', accessToken: 'tajny' };
const proof = 'f'.repeat(40);

function setup(reply) {
  const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url, body: options.body && JSON.parse(options.body) });
    return reply();
  };
  return { calls, identity: new Identity({ request, getAccount: async () => account, mojang: 'mojang' }) };
}

test('zgłasza kod połączenia w Mojang tylko dla wybranego konta', async () => {
  const { calls, identity } = setup(() => new Response(null, { status: 204 }));
  assert.equal(await identity.prove(account.id, proof), 'Ala');
  assert.deepEqual(calls, [{ url: 'mojang/join', body: { accessToken: 'tajny', selectedProfile: account.id, serverId: proof } }]);
  await assert.rejects(identity.prove('b'.repeat(32), proof));
  await assert.rejects(identity.prove(account.id, 'inny'));
  assert.equal(calls.length, 1);
  await assert.rejects(setup(() => new Response(null, { status: 403 })).identity.prove(account.id, proof), /nie potwierdził/);
});

test('sprawdza nick drugiej osoby', async () => {
  const profile = (url) => new Response(JSON.stringify({
    id: 'b'.repeat(32), name: 'Basia', properties: [{ name: 'textures', value: Buffer.from(JSON.stringify({ textures: { SKIN: { url } } })).toString('base64') }],
  }));
  const good = setup(() => profile('http://textures.minecraft.net/texture/abc'));
  assert.deepEqual(await good.identity.verify('Basia', proof), { id: 'b'.repeat(32), name: 'Basia', skin: 'https://textures.minecraft.net/texture/abc' });
  assert.equal(good.calls[0].url, `mojang/hasJoined?username=Basia&serverId=${proof}`);
  assert.equal((await setup(() => profile('http://example.com/x')).identity.verify('Basia', proof)).skin, null);
  assert.equal(await setup(() => new Response(null, { status: 204 })).identity.verify('Basia', proof), null);
  assert.equal(await good.identity.verify('Basia&x=1', proof), null);
  assert.equal(good.calls.length, 1);
});

test('nie pobiera skina z dowolnego adresu', async () => {
  const { calls, identity } = setup(() => new Response('x'));
  assert.equal(await identity.skin('https://example.com/x.png'), null);
  assert.equal(await identity.skin('https://textures.minecraft.net/texture/../x'), null);
  assert.equal(calls.length, 0);
});
