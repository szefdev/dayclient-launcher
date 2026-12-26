'use strict';
const { t } = require('../renderer/i18n');
/** Zapamiętane konta. Gra uruchamia się na aktywnym. */
class Accounts {
  constructor(saved) {
    // Do wersji 1.2 plik zawierał jedno konto, bez listy.
    const list = Array.isArray(saved?.list) ? saved.list : [saved];
    this.list = list.filter((a) => a?.id && a.name);
    this.activeId = saved?.activeId;
    this.#fixActive();
  }

  get active() {
    return this.list.find((a) => a.id === this.activeId) ?? null;
  }

  /** Dodaje konto albo podmienia zapisane, gdy gracz loguje się na nie drugi raz. */
  add(account) {
    if (!this.#replace(account)) this.list.push(account);
    this.activeId = account.id;
  }

  /** Zapisuje odświeżone dane, chyba że konto w międzyczasie zniknęło albo się zmieniło. */
  update(before, after) {
    return this.list.includes(before) && this.#replace(after);
  }

  select(id) {
    if (!this.list.some((a) => a.id === id)) throw new Error(t('Tego konta już nie ma w launcherze.'));
    this.activeId = id;
  }

  remove(id) {
    this.list = this.list.filter((a) => a.id !== id);
    this.#fixActive();
  }

  /** Dane dla okna launchera, bez tokenów. */
  toPublic() {
    return {
      activeId: this.activeId,
      list: this.list.map(({ id, name, skin, expired }) => ({ id, name, skin: skin || null, expired: Boolean(expired) })),
    };
  }

  toJSON() {
    return { activeId: this.activeId, list: this.list };
  }

  #replace(account) {
    const index = this.list.findIndex((a) => a.id === account.id);
    if (index < 0) return false;
    this.list[index] = account;
    return true;
  }

  #fixActive() {
    if (!this.active) this.activeId = this.list[0]?.id ?? null;
  }
}

module.exports = { Accounts };
