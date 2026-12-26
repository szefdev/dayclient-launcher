'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const download = require('../src/main/download');
const { GitHub, checkPassword } = require('../src/main/github');
const { News, normalize } = require('../src/main/news');
const { Banners, normalizeIp } = require('../src/main/banners');

const TOKEN = 'github_pat_0123456789abcdef';

/** Udaje API plików GitHuba razem z kontrolą sha. */
function fakeGitHub(t) {
  const files = new Map();
  const hub = { files, conflicts: 0, tokens: new Set() };
  const sha = (content) => crypto.createHash('sha1').update(content).digest('hex');
  const reply = (status, data = {}) => new Response(JSON.stringify(data), { status });
  download.configure({
    fetch: async (url, { method = 'GET', headers = {}, body } = {}) => {
      const { host, pathname } = new URL(url);
      const name = pathname.split(/\/(?:news|banners)\//)[1];
      if (host === 'raw.githubusercontent.com') {
        assert.equal(headers.Authorization, undefined);
        return files.has(name) ? new Response(Buffer.from(files.get(name), 'base64')) : reply(404);
      }
      assert.equal(host, 'api.github.com');
      if (headers.Authorization !== `Bearer ${TOKEN}`) return reply(401);
      if (!name) return reply(200);
      const current = files.get(name);
      if (method === 'GET') return current ? reply(200, { content: current, sha: sha(current) }) : reply(404);
      const input = JSON.parse(body);
      if (name.endsWith('.json') && hub.conflicts-- > 0) return reply(409);
      if (current && input.sha !== sha(current)) return reply(input.sha ? 409 : 422);
      if (method === 'DELETE') files.delete(name);
      else files.set(name, input.content);
      return reply(200);
    },
  });
  t.after(() => download.configure({ fetch: (...args) => globalThis.fetch(...args) }));
  return hub;
}

async function connected() {
  const github = new GitHub();
  await github.connect(` ${TOKEN}\n`);
  return new News(github);
}

test('hasło otwiera panel tylko, gdy się zgadza', () => {
  const salt = crypto.randomBytes(16);
  const hash = `${salt.toString('hex')}:${crypto.scryptSync('tajne', salt, 32).toString('hex')}`;
  assert.equal(checkPassword('tajne', hash), true);
  assert.equal(checkPassword('Tajne', hash), false);
  assert.equal(checkPassword('', undefined), false);
});

test('opublikowany wpis widzą inni gracze', async (t) => {
  fakeGitHub(t);
  const admin = await connected();
  await admin.save({ title: ' Zażółć ', text: 'Pierwsza\nDruga' });
  await admin.save({ title: 'Nowsza', text: 'x' });
  const items = await new News(new GitHub()).list();
  assert.deepEqual(items.map((n) => n.title).sort(), ['Nowsza', 'Zażółć']);
  assert.equal(items.find((n) => n.title === 'Zażółć').text, 'Pierwsza\nDruga');
});

test('edycja zachowuje datę i zdjęcie, a nowe zdjęcie zastępuje stare', async (t) => {
  const { files } = fakeGitHub(t);
  const admin = await connected();
  const [first] = await admin.save({ title: 'A', text: 'a', image: Buffer.from('jeden') });
  const [edited] = await admin.save({ id: first.id, title: 'B', text: 'b' });
  assert.deepEqual(edited, { ...first, title: 'B', text: 'b' });
  const [swapped] = await admin.save({ id: first.id, title: 'B', text: 'b', image: Buffer.from('dwa') });
  assert.notEqual(swapped.image, first.image);
  assert.equal(files.size, 2);
  await admin.remove(first.id);
  assert.deepEqual([...files.keys()], ['news.json']);
  assert.deepEqual(await new News(new GitHub()).list(), []);
});

test('zapis kogoś innego w tym samym czasie nie ginie', async (t) => {
  const hub = fakeGitHub(t);
  const admin = await connected();
  await admin.save({ title: 'A', text: 'a' });
  hub.conflicts = 1;
  assert.equal((await admin.save({ title: 'B', text: 'b' })).length, 2);
});

test('bez dobrego tokenu nie da się publikować', async (t) => {
  const { files } = fakeGitHub(t);
  const github = new GitHub();
  const news = new News(github);
  await assert.rejects(news.save({ title: 'A', text: 'a' }), /połącz/);
  await assert.rejects(github.connect('github_pat_zly_token_00000'), /nie przyjął/);
  assert.equal(github.token, null);
  assert.equal(files.size, 0);
});

test('zepsute wpisy i obce zdjęcia odpadają', () => {
  const date = '2026-12-26T12:00:00Z';
  assert.deepEqual(normalize({}), []);
  assert.deepEqual(normalize([null, { id: 'a' }, { id: 'b', title: 'T', text: 't', date, image: '../../x.jpg' }]),
    [{ id: 'b', title: 'T', text: 't', date, image: null }]);
});

test('serwer ma jeden baner, niezależnie od zapisu adresu', async (t) => {
  const { files } = fakeGitHub(t);
  const github = new GitHub();
  await github.connect(TOKEN);
  const banners = new Banners(github);
  await banners.save('Play.Serwer.pl:25565', Buffer.from('jeden'));
  await banners.save('1.2.3.4:25570', Buffer.from('dwa'));
  await banners.save(' play.serwer.pl ', Buffer.from('trzy'));
  const items = await new Banners(new GitHub()).list();
  assert.deepEqual(items.map((b) => b.ip), ['play.serwer.pl', '1.2.3.4:25570']);
  assert.match(items[0].image, /\/banners\/[\w-]+\.png$/);
  assert.equal(files.size, 3);
  await banners.remove('play.serwer.pl');
  assert.equal(files.size, 2);
  await assert.rejects(banners.save('to nie adres', Buffer.from('x')), /adres serwera/);
  assert.equal(files.size, 2);
});

test('adres serwera bez domyślnego portu', () => {
  assert.equal(normalizeIp(' MC.Test.pl.:25565'), 'mc.test.pl');
  assert.equal(normalizeIp('mc.test.pl:255651'), 'mc.test.pl:255651');
});
