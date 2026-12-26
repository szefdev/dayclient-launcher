'use strict';
/** Banery serwerów. W grze rysuje je mod z folderu banners-mod, za wpisem na liście serwerów. */
const { Collection } = require('./github');

/** Ten sam adres bez wielkich liter, domyślnego portu i kropki na końcu. Tak samo robi mod. */
const normalizeIp = (ip) => String(ip ?? '').trim().toLowerCase().replace(/:25565$/, '').replace(/\.$/, '');
const isIp = (ip) => /^[\p{L}\d_-]+(\.[\p{L}\d_-]+)*(:\d{1,5})?$/u.test(ip) && ip.length <= 260;

function normalize(data) {
  if (!Array.isArray(data)) return [];
  return data
    .filter((b) => b && isIp(b.ip) && /^[\w-]+\.png$/.test(b.image))
    .map(({ ip, image }) => ({ ip, image }));
}

class Banners {
  constructor(github, options) {
    this.items = new Collection(github, 'banners', normalize, options);
  }

  list() {
    return this.items.list();
  }

  /** Jeden serwer ma jeden baner, więc nowy zastępuje poprzedni. */
  async save(input, png) {
    const ip = normalizeIp(input);
    if (!isIp(ip)) throw new Error('Wpisz adres serwera, np. play.serwer.pl.');
    const image = await this.items.addImage(png, 'png', `Obraz banera: ${ip}`);
    return this.#replace(`Baner: ${ip}`, ip, [{ ip, image }]);
  }

  remove(ip) {
    return this.#replace(`Usunięty baner: ${ip}`, ip, []);
  }

  async #replace(message, ip, next) {
    let old;
    const items = await this.items.change(message, (list) => {
      old = list.find((b) => b.ip === ip)?.image;
      return [...next, ...list.filter((b) => b.ip !== ip)];
    });
    if (old) await this.items.removeImage(old);
    return items;
  }
}

module.exports = { Banners, normalizeIp };
