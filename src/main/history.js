'use strict';
/** Historia czatu każdego konta, zaszyfrowana na komputerze gracza. Na serwerze jej nie ma. */
const fsp = require('node:fs/promises');
const path = require('node:path');

const ID = /^[0-9a-f]{32}$/;

class History {
  /** cipher to safeStorage z Electrona. Bez systemowego szyfrowania historia żyje tylko do zamknięcia launchera. */
  constructor({ folder, cipher, write }) {
    Object.assign(this, { folder, cipher, write });
  }

  async load(id) {
    let data;
    try {
      data = await fsp.readFile(this.#file(id));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    try {
      return JSON.parse(this.cipher.decryptString(data));
    } catch (e) {
      // Np. nowy Windows. Stary plik zostaje obok, zamiast zostać nadpisany.
      console.error('[czat]', e);
      await fsp.rename(this.#file(id), `${this.#file(id)}.stary`);
      return null;
    }
  }

  async save(id, data) {
    const file = this.#file(id);
    if (this.cipher.isEncryptionAvailable()) await this.write(file, this.cipher.encryptString(JSON.stringify(data)));
  }

  #file(id) {
    if (!ID.test(id)) throw new Error('Nieprawidłowe konto');
    return path.join(this.folder, `${id}.bin`);
  }
}

module.exports = { History };
