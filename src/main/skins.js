'use strict';
/** Skiny kont jako data:, bo WebGL nie przyjmuje obrazów z obcych stron. */
const SKIN = /^https:\/\/textures\.minecraft\.net\/texture\/[0-9a-f]+$/;
const TIMEOUT_MS = 15_000;

class Skins {
  constructor(request) {
    this.request = request;
    this.loaded = new Map();
  }

  async get(url) {
    if (!SKIN.test(url)) return null;
    if (!this.loaded.has(url)) {
      const loading = this.#load(url);
      loading.catch(() => this.loaded.delete(url));
      this.loaded.set(url, loading);
    }
    return this.loaded.get(url);
  }

  async #load(url) {
    const res = await this.request(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Skin: ${res.status}`);
    return `data:image/png;base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
  }
}

module.exports = { Skins };
