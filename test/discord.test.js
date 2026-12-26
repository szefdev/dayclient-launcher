'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createDiscord, activity, publicHost, encode, decoder } = require('../src/main/discord');

/** Udaje aplikację Discord. */
async function fakeDiscord(t, file) {
  const frames = [];
  const waiting = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', decoder((op, data) => {
      if (op === 0) socket.write(encode(1, { cmd: 'DISPATCH', evt: 'READY' }));
      frames.push([op, data]);
      waiting.shift()?.();
    }));
  });
  server.listen(file);
  await once(server, 'listening');
  const close = () => { for (const s of sockets) s.destroy(); return new Promise((done) => server.close(done)); };
  t.after(close);
  const next = async () => {
    if (!frames.length) await new Promise((done) => waiting.push(done));
    return frames.shift();
  };
  return { frames, sockets, next, close };
}

async function pipe(t) {
  if (process.platform === 'win32') return `\\\\?\\pipe\\dayclient-test-${randomUUID()}`;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(dir, { recursive: true }));
  return path.join(dir, 'ipc');
}

test('wysyła status, pomija powtórki i łączy szybkie zmiany', async (t) => {
  const file = await pipe(t);
  const discord = await fakeDiscord(t, file);
  const client = createDiscord({ clientId: '123', paths: [`${file}-brak`, file], gapMs: 150 });
  t.after(client.hide);
  client.show({ state: 'a' });
  assert.deepEqual(await discord.next(), [0, { v: 1, client_id: '123' }]);
  const [op, first] = await discord.next();
  assert.equal(op, 1);
  assert.equal(first.cmd, 'SET_ACTIVITY');
  assert.deepEqual(first.args, { pid: process.pid, activity: { state: 'a' } });
  for (const state of ['a', 'b', 'c']) client.show({ state });
  assert.equal((await discord.next())[1].args.activity.state, 'c');
  assert.equal(discord.frames.length, 0);
});

test('łączy się, gdy Discord włączy się później albo uruchomi ponownie', async (t) => {
  const file = await pipe(t);
  const client = createDiscord({ clientId: '123', paths: [file], retryMs: 30, gapMs: 0 });
  t.after(client.hide);
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  client.show({ state: 'a' });
  await new Promise((done) => setTimeout(done, 80));
  for (let i = 0; i < 2; i++) {
    const discord = await fakeDiscord(t, file);
    assert.equal((await discord.next())[0], 0);
    assert.equal((await discord.next())[1].args.activity.state, 'a');
    await discord.close();
  }
});

test('po wyłączeniu w ustawieniach zamyka połączenie', async (t) => {
  const file = await pipe(t);
  const discord = await fakeDiscord(t, file);
  const client = createDiscord({ clientId: '123', paths: [file], retryMs: 10 });
  client.show({ state: 'a' });
  await discord.next();
  await discord.next();
  const [socket] = discord.sockets;
  client.hide();
  if (!socket.closed) await once(socket, 'close');
  await new Promise((done) => setTimeout(done, 60));
  assert.equal(discord.sockets.size, 1);
});

test('bez numeru aplikacji nie łączy się z Discordem', async (t) => {
  const file = await pipe(t);
  const discord = await fakeDiscord(t, file);
  createDiscord({ clientId: '', paths: [file] }).show({ state: 'a' });
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(discord.sockets.size, 0);
});

test('składa ramki z kawałków', () => {
  const got = [];
  const read = decoder((op, data) => got.push([op, data]));
  const bytes = Buffer.concat([encode(1, { a: 'ż' }), encode(3, { b: 2 })]);
  for (const byte of bytes) read(Buffer.from([byte]));
  assert.deepEqual(got, [[1, { a: 'ż' }], [3, { b: 2 }]]);
});

test('opis miejsca gracza', () => {
  const describe = (phase, place) => { const { details, state } = activity({ phase, place, since: 1, mcVersion: '1.21.11' }); return [details, state]; };
  assert.deepEqual(describe('idle', { kind: 'menu' }), ['W launcherze', undefined]);
  assert.deepEqual(describe('running', { kind: 'menu' }), ['Gra w Minecraft 1.21.11', 'W menu gry']);
  assert.deepEqual(describe('running', { kind: 'world' }), ['Gra w Minecraft 1.21.11', 'We własnym świecie']);
  assert.deepEqual(describe('running', { kind: 'server', host: 'Play.Serwer.pl.' }), ['Gra w Minecraft 1.21.11', 'Na serwerze play.serwer.pl']);
  assert.deepEqual(describe('running', { kind: 'server', host: '83.1.2.3' }), ['Gra w Minecraft 1.21.11', 'Na serwerze']);
});

test('ukrywa adresy IP i nazwy z sieci domowej', () => {
  for (const host of ['83.1.2.3', '::1', '[2001:db8::1]', 'localhost', 'komputer', 'nas.local', '1.2.3', 'a b.pl', '']) assert.equal(publicHost(host), null, host);
  assert.equal(publicHost('mc.hypixel.net'), 'mc.hypixel.net');
});
