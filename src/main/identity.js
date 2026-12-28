'use strict';
/**
 * Potwierdzanie, kto jest po drugiej stronie połączenia. Działa jak wejście na serwer Minecrafta:
 * gracz zgłasza kod połączenia w Mojang, a druga osoba pyta Mojang, czy ten nick naprawdę go zgłosił.
 * Kod powstaje z kluczy obu stron, więc nie da się go użyć w innym połączeniu. Token konta trafia tylko do Mojang.
 */
const { t } = require('../renderer/i18n');

const MOJANG = 'https://sessionserver.mojang.com/session/minecraft';
const SKIN = /^https:\/\/textures\.minecraft\.net\/texture\/[0-9a-f]+$/;
const PROOF = /^[0-9a-f]{40}$/;
const TIMEOUT_MS = 15_000;

class Identity {
  /** getAccount zwraca aktywne konto z ważnym tokenem. */
  constructor({ request, getAccount, mojang = MOJANG }) {
    Object.assign(this, { request, getAccount, mojang });
    this.skins = new Map();
  }

  /** Zgłasza kod w Mojang i zwraca nick, który to zrobił. */
  async prove(id, proof) {
    if (!PROOF.test(proof)) throw new Error('Nieprawidłowy kod');
    const account = await this.getAccount();
    if (account.id !== id) throw new Error('Nieprawidłowe konto');
    const res = await this.request(`${this.mojang}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: account.accessToken, selectedProfile: account.id, serverId: proof }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(t('Mojang nie potwierdził Twojego konta. Spróbuj za chwilę.'));
    return account.name;
  }

  /** Zwraca { id, name, skin } gracza, który zgłosił ten kod, albo null. */
  async verify(name, proof) {
    if (!/^\w{1,16}$/.test(name) || !PROOF.test(proof)) return null;
    const res = await this.request(`${this.mojang}/hasJoined?username=${name}&serverId=${proof}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status !== 200) return null;
    const profile = await res.json();
    return { id: profile.id, name: profile.name, skin: skinOf(profile) };
  }

  /** Skin jako data:, bo WebGL nie przyjmuje obrazów z obcych stron. */
  skin(url) {
    if (!SKIN.test(url)) return Promise.resolve(null);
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
}

function skinOf(profile) {
  try {
    const { value } = profile.properties.find((p) => p.name === 'textures');
    const url = JSON.parse(Buffer.from(value, 'base64')).textures.SKIN.url.replace(/^http:/, 'https:');
    return SKIN.test(url) ? url : null;
  } catch {
    return null; // gracz bez własnego skina
  }
}

module.exports = { Identity };
