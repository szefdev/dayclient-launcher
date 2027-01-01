'use strict';
/** Szafa: skiny zapisane na komputerze i zakładanie ich na konto Minecrafta. */
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { t } = require('../renderer/i18n');

const MAX_BYTES = 1024 * 1024;
const MAX_NAME = 40;
const LOOKUP = 'https://api.mojang.com/users/profiles/minecraft';
const PROFILE = 'https://sessionserver.mojang.com/session/minecraft/profile';
const SKIN = /^https:\/\/textures\.minecraft\.net\/texture\/[0-9a-f]+$/;
const TIMEOUT_MS = 15_000;

/** Wymiary z nagłówka PNG albo null, gdy to inny plik. */
function pngSize(data) {
  const isPng = data.length > 24 && data.readUInt32BE(0) === 0x89504e47 && data.toString('latin1', 12, 16) === 'IHDR';
  return isPng ? { width: data.readUInt32BE(16), height: data.readUInt32BE(20) } : null;
}

function assertSkin(data) {
  const size = data.length <= MAX_BYTES && pngSize(data);
  if (!size || size.width !== 64 || ![32, 64].includes(size.height)) {
    throw new Error(t('To nie jest skin. Wybierz plik PNG o rozmiarze 64×64 albo 64×32.'));
  }
}

class Wardrobe {
  /** isSlim(png) mówi, czy skin ma wąskie ręce. */
  constructor({ dir, request, isSlim }) {
    Object.assign(this, { dir, request, isSlim });
    this.indexFile = path.join(dir, 'skins.json');
    this.queue = Promise.resolve();
  }

  locked(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async read() {
    const saved = await fsp.readFile(this.indexFile, 'utf8').then(JSON.parse).catch(() => []);
    return Array.isArray(saved) ? saved.filter((s) => /^[0-9a-f]{40}$/.test(s?.id)) : [];
  }

  async write(list) {
    await fsp.mkdir(this.dir, { recursive: true });
    await fsp.writeFile(`${this.indexFile}.tmp`, JSON.stringify(list, null, 2));
    await fsp.rename(`${this.indexFile}.tmp`, this.indexFile);
  }

  file(id) {
    return path.join(this.dir, `${id}.png`);
  }

  /** url i wornSlim mówią, jak skin był założony ostatnio. Po zmianie rąk trzeba założyć go od nowa. */
  async list() {
    const items = await Promise.all((await this.read()).map(async (skin) => {
      const data = await fsp.readFile(this.file(skin.id)).catch(() => null);
      return data && { ...skin, image: `data:image/png;base64,${data.toString('base64')}` };
    }));
    return items.filter(Boolean);
  }

  async add(data, { name, slim = this.isSlim(data), url = null }) {
    assertSkin(data);
    return this.locked(async () => {
      const id = crypto.createHash('sha1').update(data).digest('hex');
      const list = await this.read();
      const known = list.find((s) => s.id === id);
      await fsp.mkdir(this.dir, { recursive: true });
      await fsp.writeFile(this.file(id), data);
      if (known && url) Object.assign(known, { url, wornSlim: known.slim });
      if (!known) list.unshift({ id, name: String(name).trim().slice(0, MAX_NAME) || 'Skin', slim: Boolean(slim), url, wornSlim: Boolean(slim) });
      await this.write(list);
      return id;
    });
  }

  async addFile(file) {
    if ((await fsp.stat(file)).size > MAX_BYTES) throw new Error(t('To nie jest skin. Wybierz plik PNG o rozmiarze 64×64 albo 64×32.'));
    return this.add(await fsp.readFile(file), { name: path.basename(file).replace(/\.png$/i, '') });
  }

  /** Skin innego gracza, po nicku. */
  async addPlayer(input) {
    const nick = String(input).trim();
    if (!/^\w{2,16}$/.test(nick)) throw new Error(t('To nie jest poprawny nick.'));
    const player = await this.json(`${LOOKUP}/${nick}`);
    if (!player?.id) throw new Error(t('Nie ma gracza o nicku {name}.', { name: nick }));
    const profile = await this.json(`${PROFILE}/${encodeURIComponent(player.id)}`);
    const property = profile?.properties?.find((p) => p.name === 'textures');
    const skin = property && JSON.parse(Buffer.from(property.value, 'base64').toString('utf8')).textures?.SKIN;
    if (!skin?.url) throw new Error(t('{name} nie ma własnego skina.', { name: player.name }));
    return this.add(await this.download(skin.url), { name: player.name, slim: skin.metadata?.model === 'slim' });
  }

  /** Zapisuje skin, który gracz ma teraz na koncie, żeby zmiana go nie skasowała. */
  async keep({ name, skin }) {
    if (!skin || (await this.read()).some((s) => s.url === skin)) return;
    await this.add(await this.download(skin), { name, url: skin });
  }

  async json(url) {
    const res = await this.request(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 404 || res.status === 204) return null;
    if (res.status === 429) throw new Error(t('Za dużo prób. Odczekaj minutę i spróbuj ponownie.'));
    if (!res.ok) throw new Error(t('Serwer {host} odpowiedział błędem {status}', { host: new URL(url).host, status: res.status }));
    return res.json();
  }

  async download(raw) {
    const url = String(raw).replace(/^http:/, 'https:');
    if (!SKIN.test(url)) throw new Error(t('Nieprawidłowy adres skina'));
    const res = await this.request(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(t('Serwer {host} odpowiedział błędem {status}', { host: new URL(url).host, status: res.status }));
    return Buffer.from(await res.arrayBuffer());
  }

  change(id, edit) {
    return this.locked(async () => {
      const list = await this.read();
      const skin = list.find((s) => s.id === id);
      if (!skin) throw new Error(t('Nie ma już tego skina.'));
      await this.write(edit(skin, list) ?? list);
    });
  }

  setSlim(id, slim) {
    return this.change(id, (skin) => { skin.slim = Boolean(slim); });
  }

  async remove(id) {
    await this.change(id, (skin, list) => list.filter((s) => s !== skin));
    await fsp.rm(this.file(id), { force: true });
  }

  /** upload(png, slim) wysyła skin i zwraca jego nowy adres. */
  async wear(id, upload) {
    const skin = (await this.read()).find((s) => s.id === id);
    const data = skin && await fsp.readFile(this.file(id)).catch(() => null);
    if (!data) throw new Error(t('Nie ma już tego skina.'));
    const url = await upload(data, skin.slim);
    await this.change(id, (s, list) => {
      for (const other of list) if (other.url === url) other.url = null;
      Object.assign(s, { url, wornSlim: skin.slim });
    });
  }
}

module.exports = { Wardrobe, pngSize };
