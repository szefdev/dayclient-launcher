'use strict';
/** Odczyt fabric.mod.json z pliku moda i porównywanie wersji tak, jak robi to Fabric Loader. */
const fsp = require('node:fs/promises');
const zlib = require('node:zlib');
const { t } = require('../renderer/i18n');

const MAX_ENTRY = 256 * 1024 * 1024;

function zipEntries(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error(t('To nie jest archiwum zip'));
  const entries = new Map();
  let pos = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error(t('Uszkodzone archiwum'));
    const nameLength = buf.readUInt16LE(pos + 28);
    entries.set(buf.toString('utf8', pos + 46, pos + 46 + nameLength), {
      method: buf.readUInt16LE(pos + 10), size: buf.readUInt32LE(pos + 20), offset: buf.readUInt32LE(pos + 42),
    });
    pos += 46 + nameLength + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
  }
  return entries;
}

function readEntry(buf, { method, size, offset }) {
  const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
  const data = buf.subarray(start, start + size);
  return method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY });
}

function parseLoose(text) {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.replace(/[\u0000-\u001f]/g, ' ')); // część modów ma entery w środku napisów
  }
}

function metaFromBuffer(buf, depth = 0) {
  const entries = zipEntries(buf);
  const entry = entries.get('fabric.mod.json');
  if (!entry) return null;
  const json = parseLoose(readEntry(buf, entry).toString('utf8'));
  const provided = new Map([[json.id, json.version]]);
  for (const id of json.provides || []) provided.set(id, json.version);
  if (depth < 3) {
    for (const { file } of json.jars || []) {
      if (!entries.has(file)) continue;
      const nested = metaFromBuffer(readEntry(buf, entries.get(file)), depth + 1);
      for (const [id, version] of nested?.provided || []) if (!provided.has(id)) provided.set(id, version);
    }
  }
  return {
    id: json.id, version: String(json.version), name: json.name || json.id,
    depends: json.depends || {}, breaks: json.breaks || {}, provided,
  };
}

/** Dane moda albo null, gdy plik nie jest modem Fabric. */
async function readMeta(file) {
  try {
    return metaFromBuffer(await fsp.readFile(file));
  } catch (e) {
    if (e.code) throw e.code.startsWith('E') ? e : new Error(t('Uszkodzony plik moda'));
    return null;
  }
}

function parseVersion(text) {
  const m = /^(\d+(?:\.(?:\d+|[xX*]))*)(?:-([^+]*))?(?:\+.*)?$/.exec(String(text).trim());
  if (!m) return null;
  const parts = m[1].split('.');
  const wild = parts.findIndex((p) => /^[xX*]$/.test(p));
  return { nums: (wild < 0 ? parts : parts.slice(0, wild)).map(Number), pre: m[2] ?? null, wild: wild >= 0 };
}

function comparePre(a, b) {
  if (a === b) return 0;
  if (a === null) return 1; // wydanie jest nowsze niż jego wersje testowe
  if (b === null) return -1;
  if (a === '') return -1;
  if (b === '') return 1;
  const [x, y] = [a.split('.'), b.split('.')];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1;
    if (y[i] === undefined) return 1;
    if (x[i] === y[i]) continue;
    const [nx, ny] = [/^\d+$/.test(x[i]), /^\d+$/.test(y[i])];
    if (nx && ny) return Number(x[i]) - Number(y[i]);
    if (nx !== ny) return nx ? -1 : 1;
    return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

function compare(a, b) {
  for (let i = 0; i < Math.max(a.nums.length, b.nums.length); i++) {
    const diff = (a.nums[i] || 0) - (b.nums[i] || 0);
    if (diff) return diff;
  }
  return comparePre(a.pre, b.pre);
}

/** Pierwsza wersja powyżej zakresu, np. (1.21.11, 1) -> 1.22- */
const nextAfter = (nums, index) => {
  const next = Array.from({ length: index + 1 }, (_, i) => nums[i] || 0);
  next[index]++;
  return { nums: next, pre: '' };
};

function termMatches(version, term) {
  if (term === '*') return true;
  const [, op = '', raw] = /^(>=|<=|>|<|=|~|\^)?(.*)$/.exec(term);
  const have = parseVersion(version);
  const want = parseVersion(raw);
  if (!have || !want) return op === '' || op === '=' ? String(version) === raw : true;
  if (want.wild) {
    const low = { nums: want.nums, pre: '' };
    return compare(have, low) >= 0 && compare(have, nextAfter(want.nums, want.nums.length - 1)) < 0;
  }
  const c = compare(have, want);
  switch (op) {
    case '>=': return c >= 0;
    case '<=': return c <= 0;
    case '>': return c > 0;
    case '<': return c < 0;
    case '~': return c >= 0 && compare(have, nextAfter(want.nums, 1)) < 0;
    case '^': return c >= 0 && compare(have, nextAfter(want.nums, 0)) < 0;
    default: return c === 0;
  }
}

/** Zakres z fabric.mod.json: napis (spacja = i) albo lista (dowolny pasuje). */
function versionMatches(version, range) {
  return [].concat(range).some((r) => String(r).trim().split(/\s+/).filter(Boolean).every((term) => termMatches(version, term)));
}

module.exports = { zipEntries, readEntry, readMeta, versionMatches };
