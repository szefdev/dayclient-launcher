'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EN, setLanguage, t } = require('../src/renderer/i18n');

const SRC = path.join(__dirname, '../src');
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8');
const scripts = [...fs.readdirSync(path.join(SRC, 'main')).map((f) => `main/${f}`), 'renderer/app.js', 'renderer/friends.js', 'renderer/direct.js', 'renderer/voice.js', 'renderer/stage.js', 'renderer/scene.js'];
const POLISH = /[ąćęłńóśźż]/i;
const STRING = /'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\\n]|\\.)*)`/g;

// Tego gracz nie widzi: opisy zmian w repozytorium i błędy obsługiwane w kodzie.
const HIDDEN = ['Zdjęcie: ${clean.title}', 'Aktualność: ${clean.title}', 'Usunięte zdjęcie', 'Usunięta aktualność', 'Nieprawidłowa ramka', 'Nieprawidłowe konto', 'Nieprawidłowy kod', 'Nieobsługiwany system'];

/** Napisy z kodu, bez komentarzy i bez logów w konsoli. */
function strings(file) {
  const code = read(file).split('\n').filter((line) => !/^\s*(\/\/|\/?\*)|console\./.test(line)).map((line) => line.replace(/ \/\/ .*| \/\*.*\*\/|^\/\*\*.*/, '')).join('\n');
  return [...code.matchAll(STRING)].map((m) => m[1] ?? m[2]);
}

test('każdy polski napis w kodzie ma tłumaczenie', () => {
  const missing = scripts.flatMap((file) => strings(file)
    .filter((s) => POLISH.test(s.replace(/\$\{t\(.*\)\}/, '')) && !HIDDEN.includes(s) && !Object.hasOwn(EN, s)).map((s) => `${file}: ${s}`));
  assert.deepEqual(missing, []);
});

test('każde t() w kodzie ma tłumaczenie', () => {
  const missing = scripts.flatMap((file) => [...read(file).matchAll(/\bt\('([^']*)'/g)].map((m) => m[1]).filter((s) => !Object.hasOwn(EN, s)));
  assert.deepEqual(missing, []);
});

test('każdy napis w HTML ma tłumaczenie', () => {
  const same = new Set(['DayClient', 'DayClient Launcher', 'dayclient-launcher', 'Contents: Read and write', 'Menu', 'Język / Language', 'Polski', 'English', 'github_pat_…', '.']);
  const html = read('renderer/index.html').replace(/<!--.*?-->|<symbol.*?<\/symbol>/gs, '');
  const texts = [...html.matchAll(/>([^<]+)</g), ...html.matchAll(/ (?:title|placeholder|aria-label|alt)="([^"]+)"/g)].map((m) => m[1].trim());
  assert.deepEqual(texts.filter((s) => s && !same.has(s) && !Object.hasOwn(EN, s)), []);
});

test('w słowniku nie ma niepotrzebnych wpisów ani innych {nazw}', () => {
  const all = [...scripts, 'renderer/index.html'].map(read).join('\n');
  assert.deepEqual(Object.keys(EN).filter((key) => !all.includes(key)), []);
  const names = (s) => (s.match(/\{\w+\}/g) || []).sort();
  for (const [key, value] of Object.entries(EN)) {
    assert.deepEqual(names(value), names(key), key);
    assert.doesNotMatch(value, POLISH);
  }
});

test('wstawia wartości w wybranym języku', (tc) => {
  tc.after(() => setLanguage('pl'));
  assert.equal(t('Usunięto: {name}', { name: '$& {x}' }), 'Usunięto: $& {x}');
  setLanguage('en');
  assert.equal(t('Usunięto: {name}', { name: 'Sodium' }), 'Removed: Sodium');
  assert.equal(t('nieznany tekst'), 'nieznany tekst');
  assert.equal(t(undefined), undefined);
  setLanguage('xx');
  assert.equal(t('Usuń'), 'Usuń');
});
