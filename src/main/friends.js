'use strict';
/**
 * Lista znajomych i grup. Rozmawia z server/friends.php wgranym na dayclient.eu.
 * Same wiadomości idą bezpośrednio między launcherami, patrz src/renderer/direct.js.
 * Konto potwierdza Mojang, tak jak przy wejściu na serwer Minecrafta, więc token gracza nie trafia na dayclient.eu.
 */
const crypto = require('node:crypto');
const { t } = require('../renderer/i18n');

const API = 'https://dayclient.eu/api/friends.php';
const MOJANG = 'https://sessionserver.mojang.com/session/minecraft/join';
const SKINS = /^https:\/\/textures\.minecraft\.net\/texture\/[0-9a-f]+$/;
const TIMEOUT_MS = 15_000;
/** Polecenia, które może wysłać okno launchera. */
const ACTIONS = new Set(['signal', 'invite', 'accept', 'unfriend', 'block', 'unblock', 'groupCreate', 'groupRename', 'groupAdd', 'groupRemove']);

const PROBLEMS = {
  login: 'Nie udało się potwierdzić konta dla listy znajomych. Spróbuj za chwilę.',
  slow: 'Za szybko. Odczekaj chwilę.',
  text: 'Ten tekst jest pusty albo za długi.',
  no_player: 'Nie ma takiego gracza. Musi najpierw otworzyć launcher i się zalogować.',
  self: 'To Twój własny nick.',
  unavailable: 'Nie można zaprosić tego gracza.',
  already_friend: 'Ten gracz jest już Twoim znajomym.',
  already_invited: 'Zaproszenie do tego gracza już czeka.',
  too_many: 'Osiągnięto limit znajomych, zaproszeń, grup albo osób w grupie.',
  no_invite: 'Tego zaproszenia już nie ma.',
  not_friend: 'Ta osoba nie jest już na liście znajomych.',
  no_chat: 'Tej rozmowy już nie ma.',
  not_owner: 'Może to zrobić tylko właściciel grupy.',
};

class FriendsError extends Error {
  constructor(code) {
    super(t(PROBLEMS[code]) ?? t('Serwer znajomych nie odpowiada. Spróbuj ponownie później.'));
    this.code = code;
  }
}

class Friends {
  /** getAccount zwraca aktywne konto z ważnym tokenem. */
  constructor({ request, getAccount, api = API, mojang = MOJANG }) {
    Object.assign(this, { request, getAccount, api, mojang });
    this.sessions = new Map(); // id konta → obietnica tokenu serwera znajomych
    this.skins = new Map();
  }

  async sync(status, pose) {
    return this.#call('sync', { status, pose });
  }

  async run(action, input) {
    if (!ACTIONS.has(action)) throw new FriendsError('action');
    return this.#call(action, input);
  }

  /** Od razu pokazuje znajomym, że konto wyszło z launchera. */
  async forget(id) {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    if (session) await session.then((token) => this.#post({ action: 'logout', token })).catch(() => {});
  }

  /** Skin jako data:, bo WebGL nie przyjmuje obrazów z obcych stron. */
  skin(url) {
    if (!SKINS.test(url)) return Promise.resolve(null);
    if (!this.skins.has(url)) {
      const loading = this.request(url, { signal: AbortSignal.timeout(TIMEOUT_MS) }).then(async (res) => {
        if (!res.ok) throw new Error(`Skin: ${res.status}`);
        return `data:image/png;base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
      });
      loading.catch(() => this.skins.delete(url));
      this.skins.set(url, loading);
    }
    return this.skins.get(url);
  }

  async #call(action, input) {
    const account = await this.getAccount();
    for (let attempt = 1; ; attempt++) {
      if (!this.sessions.has(account.id)) {
        const login = this.#login(account);
        this.sessions.set(account.id, login);
        login.catch(() => this.sessions.delete(account.id));
      }
      const token = await this.sessions.get(account.id);
      try {
        return await this.#post({ ...input, action, token });
      } catch (e) {
        if (e.code !== 'session' || attempt > 1) throw e;
        this.sessions.delete(account.id);
      }
    }
  }

  async #login(account) {
    const { nonce } = await this.#post({ action: 'challenge' });
    // Przedrostek sprawia, że tym kodem nie da się wejść na żaden serwer gry.
    const serverId = crypto.createHash('sha1').update(`dayclient-friends:${nonce}`).digest('hex');
    const joined = await this.request(this.mojang, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: account.accessToken, selectedProfile: account.id, serverId }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!joined.ok) throw new FriendsError('login');
    return (await this.#post({ action: 'login', name: account.name, nonce })).token;
  }

  async #post(body) {
    const res = await this.request(this.api, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const reply = await res.json().catch(() => null);
    if (res.ok && reply?.data) return reply.data;
    throw new FriendsError(typeof reply?.error === 'string' ? reply.error : 'server');
  }
}

module.exports = { Friends, FriendsError };
