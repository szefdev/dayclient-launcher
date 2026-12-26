'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Accounts } = require('../src/main/accounts');

const ala = { id: 'a', name: 'Ala', accessToken: 'tajne', refreshToken: 'tajne' };
const olek = { id: 'o', name: 'Olek', accessToken: 'tajne', refreshToken: 'tajne' };

test('konto zapisane przez starszy launcher zostaje', () => {
  assert.equal(new Accounts(ala).active, ala);
  assert.equal(new Accounts(undefined).active, null);
});

test('lista i aktywne konto przetrwają zapis', () => {
  const accounts = new Accounts();
  accounts.add(ala);
  accounts.add(olek);
  accounts.select('a');
  const loaded = new Accounts(JSON.parse(JSON.stringify(accounts)));
  assert.deepEqual(loaded.list, [ala, olek]);
  assert.equal(loaded.active.name, 'Ala');
});

test('ponowne logowanie nie dubluje konta', () => {
  const accounts = new Accounts({ activeId: 'o', list: [{ ...ala, expired: true }, olek] });
  accounts.add(ala);
  assert.deepEqual(accounts.list, [ala, olek]);
  assert.equal(accounts.active, ala);
});

test('po wylogowaniu aktywnego konta zostaje następne', () => {
  const accounts = new Accounts({ activeId: 'a', list: [ala, olek] });
  accounts.remove('a');
  assert.equal(accounts.active, olek);
  accounts.remove('o');
  assert.equal(accounts.active, null);
  assert.throws(() => accounts.select('a'), /nie ma/);
});

test('spóźnione odświeżenie nie przywraca wylogowanego konta', () => {
  const accounts = new Accounts({ activeId: 'a', list: [ala, olek] });
  accounts.remove('a');
  assert.equal(accounts.update(ala, { ...ala, name: 'Nowa' }), false);
  assert.deepEqual(accounts.list, [olek]);
});

test('okno launchera nie dostaje tokenów', () => {
  const accounts = new Accounts({ activeId: 'a', list: [ala, olek] });
  assert.ok(!JSON.stringify(accounts.toPublic()).includes('tajne'));
});
