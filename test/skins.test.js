'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Skins } = require('../src/main/skins');

const URL_OK = 'https://textures.minecraft.net/texture/abc';

test('pobiera skin raz i tylko z serwera Mojang', async () => {
  const calls = [];
  const skins = new Skins(async (url) => { calls.push(url); return new Response('x'); });
  assert.equal(await skins.get(URL_OK), 'data:image/png;base64,eA==');
  await skins.get(URL_OK);
  assert.equal(await skins.get('https://example.com/x.png'), null);
  assert.equal(await skins.get('https://textures.minecraft.net/texture/../x'), null);
  assert.deepEqual(calls, [URL_OK]);
});

test('po nieudanym pobraniu próbuje ponownie', async () => {
  let status = 500;
  const skins = new Skins(async () => new Response('x', { status }));
  await assert.rejects(skins.get(URL_OK));
  status = 200;
  assert.ok(await skins.get(URL_OK));
});
