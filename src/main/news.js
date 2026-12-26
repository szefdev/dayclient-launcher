'use strict';
const crypto = require('node:crypto');
const { Collection } = require('./github');
const { t } = require('../renderer/i18n');

const MAX_TITLE = 100;
const MAX_TEXT = 5000;

function normalize(data) {
  if (!Array.isArray(data)) return [];
  return data
    .filter((n) => n && /^[\w-]{1,64}$/.test(n.id) && typeof n.title === 'string' && typeof n.text === 'string' && !Number.isNaN(Date.parse(n.date)))
    .map(({ id, title, text, date, image }) => ({ id, title, text, date, image: /^[\w-]+\.jpg$/.test(image) ? image : null }))
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}

class News {
  constructor(github, options) {
    this.posts = new Collection(github, 'news', normalize, options);
  }

  list() {
    return this.posts.list();
  }

  /** image: Buffer z nowym zdjęciem JPG, null usuwa zdjęcie, undefined zostawia obecne. */
  async save({ id, title, text, image }) {
    const clean = { title: String(title ?? '').trim(), text: String(text ?? '').trim() };
    if (!clean.title || !clean.text) throw new Error(t('Wpisz tytuł i treść.'));
    if (clean.title.length > MAX_TITLE || clean.text.length > MAX_TEXT) throw new Error(t('Tytuł lub treść są za długie.'));
    let file = image;
    if (image) file = await this.posts.addImage(image, 'jpg', `Zdjęcie: ${clean.title}`);
    let old;
    const items = await this.posts.change(`Aktualność: ${clean.title}`, (list) => {
      const previous = id && list.find((n) => n.id === id);
      if (id && !previous) throw new Error(t('Tej aktualności już nie ma.'));
      old = previous?.image;
      const next = {
        id: previous?.id ?? crypto.randomUUID(), ...clean,
        date: previous?.date ?? new Date(this.posts.now()).toISOString(),
        image: file === undefined ? previous?.image ?? null : file,
      };
      return [next, ...list.filter((n) => n !== previous)];
    });
    if (old && file !== undefined) await this.posts.removeImage(old);
    return items;
  }

  async remove(id) {
    let image;
    const items = await this.posts.change('Usunięta aktualność', (list) => {
      image = list.find((n) => n.id === id)?.image;
      return list.filter((n) => n.id !== id);
    });
    if (image) await this.posts.removeImage(image);
    return items;
  }
}

module.exports = { News, normalize };
