'use strict';
/**
 * Treści z panelu admina, trzymane jako pliki na gałęzi main repozytorium launchera.
 *
 * Kod launchera jest publiczny, więc hasło tylko otwiera panel admina. O tym, kto naprawdę może
 * publikować, decyduje token GitHuba, który admin wkleja raz na swoim komputerze.
 */
const crypto = require('node:crypto');
const { request, json } = require('./download');
const { t } = require('../renderer/i18n');

const REPO = 'szefdev/dayclient-launcher';
const BRANCH = 'main';
const API = `https://api.github.com/repos/${REPO}`;
const TOKEN_PAGE = 'https://github.com/settings/personal-access-tokens/new?name=DayClient+Aktualnosci&expires_in=365&contents=write';
const PASSWORD_HASH = '4f96e8954ab7e3f14f7bda4cc839f780:06f0ffb34ceac9a292f17633bf6004b422a95080b615f2683e300ee22296cb91';
// Tyle GitHub trzyma starą wersję pliku po publikacji.
const RAW_CACHE_MS = 6 * 60_000;

const rawFolder = (folder) => `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${folder}/`;

function checkPassword(password, hash = PASSWORD_HASH) {
  const [salt, expected] = hash.split(':').map((part) => Buffer.from(part, 'hex'));
  return crypto.timingSafeEqual(crypto.scryptSync(String(password), salt, expected.length), expected);
}

class GitHub {
  token = null;

  async connect(token) {
    const clean = String(token).trim();
    if (!/^[\w-]{20,255}$/.test(clean)) throw new Error(t('To nie wygląda na token GitHuba.'));
    await this.api('', { token: clean });
    this.token = clean;
  }

  async api(route, { method = 'GET', body, missing, token = this.token } = {}) {
    if (!token) throw new Error(t('Najpierw połącz panel z GitHubem.'));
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
        401: t('GitHub nie przyjął tokenu. Mógł wygasnąć, więc wklej nowy.'),
        403: t('Ten token nie może publikować. Wybierz w nim repozytorium dayclient-launcher i uprawnienie Contents: Read and write.'),
        404: t('Ten token nie widzi repozytorium dayclient-launcher.'),
      }[res.status] ?? t('GitHub odpowiedział błędem {status}. Spróbuj ponownie za chwilę.', { status: res.status });
      throw Object.assign(new Error(message), { status: res.status });
    }
    return res.json();
  }
}

/** Lista wpisów w pliku <folder>/<folder>.json i obrazy obok niego. */
class Collection {
  /** normalize odrzuca wpisy, których launcher nie umie bezpiecznie pokazać. */
  constructor(github, folder, normalize, { now = Date.now } = {}) {
    Object.assign(this, { github, folder, normalize, now });
    this.published = null; // własna publikacja, zanim GitHub odświeży plik
  }

  async list() {
    if (this.published && this.now() < this.published.until) return this.published.items;
    return this.#withUrls(this.normalize(await json(`${rawFolder(this.folder)}${this.folder}.json`, { cache: 'no-cache' })));
  }

  /** Czyta aktualny plik, zmienia go i zapisuje. Gdy ktoś zapisał w międzyczasie, próbuje od nowa. */
  async change(message, edit) {
    const route = `/contents/${this.folder}/${this.folder}.json`;
    for (let attempt = 1; ; attempt++) {
      const file = await this.github.api(`${route}?ref=${BRANCH}`, { missing: null });
      const items = this.normalize(edit(file ? this.normalize(JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))) : []));
      try {
        await this.github.api(route, {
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

  /** Zwraca nazwę wysłanego pliku. */
  async addImage(data, extension, message) {
    const name = `${crypto.randomUUID()}.${extension}`;
    await this.github.api(`/contents/${this.folder}/${name}`, {
      method: 'PUT', body: { message, content: data.toString('base64'), branch: BRANCH },
    });
    return name;
  }

  /** Obraz bez wpisu nikomu nie przeszkadza, więc błąd nie psuje publikacji. */
  async removeImage(name) {
    const route = `/contents/${this.folder}/${name}`;
    try {
      const file = await this.github.api(`${route}?ref=${BRANCH}`);
      await this.github.api(route, { method: 'DELETE', body: { message: 'Usunięte zdjęcie', sha: file.sha, branch: BRANCH } });
    } catch (e) {
      console.error('[zdjęcie]', e);
    }
  }

  #withUrls(items) {
    return items.map((n) => ({ ...n, image: n.image && rawFolder(this.folder) + n.image }));
  }
}

module.exports = { GitHub, Collection, checkPassword, TOKEN_PAGE };
