'use strict';
/**
 * Aktualności z pliku news/news.json na gałęzi main repozytorium launchera.
 *
 * Kod launchera jest publiczny, więc hasło tylko otwiera panel admina. O tym, kto naprawdę może
 * publikować, decyduje token GitHuba, który admin wkleja raz na swoim komputerze.
 */
const crypto = require('node:crypto');
const { request, json } = require('./download');

const REPO = 'szefdev/dayclient-launcher';
const BRANCH = 'main';
const RAW = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/news/`;
const API = `https://api.github.com/repos/${REPO}`;
const TOKEN_PAGE = 'https://github.com/settings/personal-access-tokens/new?name=DayClient+Aktualnosci&expires_in=365&contents=write';
const PASSWORD_HASH = '4f96e8954ab7e3f14f7bda4cc839f780:06f0ffb34ceac9a292f17633bf6004b422a95080b615f2683e300ee22296cb91';
// Tyle GitHub trzyma starą wersję pliku po publikacji.
const RAW_CACHE_MS = 6 * 60_000;
const MAX_TITLE = 100;
const MAX_TEXT = 5000;

function checkPassword(password, hash = PASSWORD_HASH) {
  const [salt, expected] = hash.split(':').map((part) => Buffer.from(part, 'hex'));
  return crypto.timingSafeEqual(crypto.scryptSync(String(password), salt, expected.length), expected);
}

/** Odrzuca wpisy, których launcher nie umie bezpiecznie pokazać. */
function normalize(data) {
  if (!Array.isArray(data)) return [];
  return data
    .filter((n) => n && /^[\w-]{1,64}$/.test(n.id) && typeof n.title === 'string' && typeof n.text === 'string' && !Number.isNaN(Date.parse(n.date)))
    .map(({ id, title, text, date, image }) => ({ id, title, text, date, image: /^[\w-]+\.jpg$/.test(image) ? image : null }))
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}

class News {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.token = null;
    this.published = null; // własna publikacja, zanim GitHub odświeży plik
  }

  async list() {
    if (this.published && this.now() < this.published.until) return this.published.items;
    return this.#withUrls(normalize(await json(`${RAW}news.json`, { cache: 'no-cache' })));
  }

  async connect(token) {
    const clean = String(token).trim();
    if (!/^[\w-]{20,255}$/.test(clean)) throw new Error('To nie wygląda na token GitHuba.');
    await this.#api('', { token: clean });
    this.token = clean;
  }

  /** image: Buffer z nowym zdjęciem JPG, null usuwa zdjęcie, undefined zostawia obecne. */
  async save({ id, title, text, image }) {
    const clean = { title: String(title ?? '').trim(), text: String(text ?? '').trim() };
    if (!clean.title || !clean.text) throw new Error('Wpisz tytuł i treść.');
    if (clean.title.length > MAX_TITLE || clean.text.length > MAX_TEXT) throw new Error('Tytuł lub treść są za długie.');
    let file = image;
    if (image) {
      file = `${crypto.randomUUID()}.jpg`;
      await this.#api(`/contents/news/${file}`, {
        method: 'PUT', body: { message: `Zdjęcie: ${clean.title}`, content: image.toString('base64'), branch: BRANCH },
      });
    }
    let old;
    const items = await this.#change(`Aktualność: ${clean.title}`, (list) => {
      const previous = id && list.find((n) => n.id === id);
      if (id && !previous) throw new Error('Tej aktualności już nie ma.');
      old = previous?.image;
      const next = {
        id: previous?.id ?? crypto.randomUUID(), ...clean,
        date: previous?.date ?? new Date(this.now()).toISOString(),
        image: file === undefined ? previous?.image ?? null : file,
      };
      return [next, ...list.filter((n) => n !== previous)];
    });
    if (old && file !== undefined) await this.#removeImage(old);
    return items;
  }

  async remove(id) {
    let image;
    const items = await this.#change('Usunięta aktualność', (list) => {
      image = list.find((n) => n.id === id)?.image;
      return list.filter((n) => n.id !== id);
    });
    if (image) await this.#removeImage(image);
    return items;
  }

  /** Czyta aktualny plik, zmienia go i zapisuje. Gdy ktoś zapisał w międzyczasie, próbuje od nowa. */
  async #change(message, edit) {
    for (let attempt = 1; ; attempt++) {
      const file = await this.#api(`/contents/news/news.json?ref=${BRANCH}`, { missing: null });
      const items = normalize(edit(file ? normalize(JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))) : []));
      try {
        await this.#api('/contents/news/news.json', {
          method: 'PUT',
          body: {
            message, branch: BRANCH, sha: file?.sha, content: Buffer.from(`${JSON.stringify(items, null, 2)}\n`).toString('base64'),
          },
        });
      } catch (e) {
        if (e.status === 409 && attempt < 3) continue;
        throw e;
      }
      this.published = { items: this.#withUrls(items), until: this.now() + RAW_CACHE_MS };
      return this.published.items;
    }
  }

  /** Zdjęcie bez wpisu nikomu nie przeszkadza, więc błąd nie psuje publikacji. */
  async #removeImage(name) {
    try {
      const file = await this.#api(`/contents/news/${name}?ref=${BRANCH}`);
      await this.#api(`/contents/news/${name}`, { method: 'DELETE', body: { message: 'Usunięte zdjęcie', sha: file.sha, branch: BRANCH } });
    } catch (e) {
      console.error('[zdjęcie]', e);
    }
  }

  async #api(route, { method = 'GET', body, missing, token = this.token } = {}) {
    if (!token) throw new Error('Najpierw połącz panel z GitHubem.');
    const res = await request(`${API}${route}`, {
      method, cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status === 404 && missing !== undefined) return missing;
    if (!res.ok) {
      const message = {
        401: 'GitHub nie przyjął tokenu. Mógł wygasnąć, więc wklej nowy.',
        403: 'Ten token nie może publikować. Wybierz w nim repozytorium dayclient-launcher i uprawnienie Contents: Read and write.',
        404: 'Ten token nie widzi repozytorium dayclient-launcher.',
      }[res.status] ?? `GitHub odpowiedział błędem ${res.status}. Spróbuj ponownie za chwilę.`;
      throw Object.assign(new Error(message), { status: res.status });
    }
    return res.json();
  }

  #withUrls(items) {
    return items.map((n) => ({ ...n, image: n.image && RAW + n.image }));
  }
}

module.exports = { News, checkPassword, normalize, TOKEN_PAGE };
