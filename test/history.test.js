'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { History } = require('../src/main/history');

test('historia czatu: zapis, uszkodzony plik i brak szyfrowania', async (t) => {
  const folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(folder, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  let encryption = true;
  const cipher = {
    isEncryptionAvailable: () => encryption,
    encryptString: (text) => Buffer.from(text).reverse(),
    decryptString: (data) => Buffer.from(data).reverse().toString(),
  };
  const history = new History({ folder, cipher, write: fsp.writeFile });
  const id = 'a'.repeat(32);

  assert.equal(await history.load(id), null);
  await history.save(id, { chats: { 1: { unread: 2 } } });
  assert.deepEqual(await history.load(id), { chats: { 1: { unread: 2 } } });

  await fsp.writeFile(path.join(folder, `${id}.bin`), 'zepsute');
  assert.equal(await history.load(id), null);
  assert.deepEqual(await fsp.readdir(folder), [`${id}.bin.stary`]);

  encryption = false;
  await history.save(id, { chats: {} });
  assert.equal(await history.load(id), null);
  await assert.rejects(history.load('../account'), /Nieprawidłowe konto/);
});
