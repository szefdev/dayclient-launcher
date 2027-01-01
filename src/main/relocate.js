'use strict';
/**
 * Zmiana folderu z plikami gry. W środku są światy gracza, więc stare pliki znikają
 * dopiero wtedy, gdy nowe są na miejscu i zapisane w ustawieniach.
 */
const fsp = require('node:fs/promises');
const path = require('node:path');
const { t } = require('../renderer/i18n');

const ITEMS = ['instance', 'mods.json', 'instances', 'instances.json', 'versions', 'libraries', 'assets', 'java', 'natives'];
const FOLDER_NAME = 'DayClient';

const exists = (p) => fsp.access(p).then(() => true, () => false);
const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** Folder, którego naprawdę użyje launcher: wybrany, jeśli jest pusty lub nasz, inaczej podfolder. */
async function resolveTarget(chosen) {
  const names = await fsp.readdir(chosen);
  const ours = names.includes('instance') && (names.includes('versions') || names.includes('mods.json'));
  if (!names.length || ours || path.basename(chosen) === FOLDER_NAME) return chosen;
  return path.join(chosen, FOLDER_NAME);
}

/** Sprawdza folder i mówi, czy są w nim już pliki gry. */
async function inspect(target, { current, forbidden = [] }) {
  if (path.relative(current, target) === '') throw new Error(t('Gra już jest w tym folderze.'));
  if (/[!;]/.test(target)) throw new Error(t('Ścieżka nie może zawierać znaków ! ani ;, bo Minecraft się z niej nie uruchomi.'));
  if (forbidden.some((f) => inside(target, f))) throw new Error(t('Nie wybieraj folderu launchera, bo aktualizacja usunęłaby z niego grę.'));
  if (ITEMS.some((i) => inside(target, path.join(current, i)))) throw new Error(t('Wybierz folder poza obecnymi plikami gry.'));
  if (ITEMS.some((i) => inside(current, path.join(target, i)))) throw new Error(t('Wybierz inny folder, bo ten zawiera obecne pliki gry.'));
  return { hasGame: (await Promise.all(ITEMS.map((i) => exists(path.join(target, i))))).some(Boolean) };
}

async function assertWritable(dir) {
  await fsp.mkdir(dir, { recursive: true });
  const probe = path.join(dir, `.dayclient-${process.pid}`);
  try {
    await fsp.writeFile(probe, '');
    await fsp.rm(probe);
  } catch {
    throw new Error(t('Launcher nie może zapisywać w tym folderze. Wybierz inny.'));
  }
}

async function walk(root, rel = '', out = []) {
  for (const entry of await fsp.readdir(path.join(root, rel), { withFileTypes: true })) {
    const child = path.join(rel, entry.name);
    if (entry.isDirectory()) {
      out.push({ type: 'dir', rel: child });
      await walk(root, child, out);
    } else if (entry.isSymbolicLink()) {
      out.push({ type: 'link', rel: child });
    } else if (entry.isFile()) {
      const { size, mode } = await fsp.stat(path.join(root, child));
      out.push({ type: 'file', rel: child, size, mode });
    }
  }
  return out;
}

async function copyItems(from, to, items, onProgress) {
  const entries = [];
  for (const item of items) {
    const stat = await fsp.stat(path.join(from, item));
    if (stat.isDirectory()) {
      entries.push({ type: 'dir', rel: item });
      await walk(from, item, entries);
    } else {
      entries.push({ type: 'file', rel: item, size: stat.size, mode: stat.mode });
    }
  }
  const files = entries.filter((e) => e.type === 'file');
  const total = files.reduce((sum, f) => sum + f.size, 0);
  const disk = await fsp.statfs(to).catch(() => null);
  if (disk && disk.bavail * disk.bsize < total * 1.05) {
    throw new Error(`Na wybranym dysku brakuje miejsca. Potrzeba ${(total / 1024 ** 3).toFixed(1)} GB.`);
  }
  for (const e of entries) {
    const dest = path.join(to, e.rel);
    if (e.type === 'dir') await fsp.mkdir(dest, { recursive: true });
    if (e.type === 'link') await fsp.symlink(await fsp.readlink(path.join(from, e.rel)), dest);
  }
  let done = 0;
  const queue = [...files];
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const dest = path.join(to, f.rel);
      await fsp.copyFile(path.join(from, f.rel), dest);
      if ((await fsp.stat(dest)).size !== f.size) throw new Error(t('Nie udało się skopiować pliku {file}', { file: f.rel }));
      done += f.size;
      onProgress(total ? (done / total) * 100 : 100);
    }
  };
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => worker().catch((e) => { queue.length = 0; throw e; })));
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

const removeItems = async (root, items) => {
  for (const item of items) await fsp.rm(path.join(root, item), { recursive: true, force: true, maxRetries: 3 });
};

const writeJournal = (file, data) => fsp.writeFile(file, JSON.stringify(data), { flush: true });

/**
 * Przenosi pliki gry i woła commit(), które zapisuje nowy folder w ustawieniach.
 * Dziennik pozwala posprzątać, jeśli komputer wyłączy się w trakcie.
 */
async function moveGame({ from, to, journal, commit, onProgress = () => {}, rename = fsp.rename }) {
  const items = [];
  for (const item of ITEMS) if (await exists(path.join(from, item))) items.push(item);
  await fsp.mkdir(to, { recursive: true });

  let copied = false;
  const moved = [];
  try {
    await writeJournal(journal, { mode: 'rename', from, to, items });
    for (const item of items) {
      await rename(path.join(from, item), path.join(to, item));
      moved.push(item);
    }
  } catch (e) {
    for (const item of moved.reverse()) await rename(path.join(to, item), path.join(from, item));
    if (e.code !== 'EXDEV') {
      await fsp.rm(journal, { force: true });
      throw e;
    }
    // Inny dysk: trzeba skopiować.
    copied = true;
    await writeJournal(journal, { mode: 'copy', from, to, items });
    try {
      await copyItems(from, to, items, onProgress);
    } catch (copyError) {
      await removeItems(to, items);
      await fsp.rm(journal, { force: true });
      throw copyError;
    }
  }
  await commit();
  await fsp.rm(journal, { force: true });
  // Nowe pliki już działają. Resztki starych to najwyżej zajęte miejsce, nie błąd.
  if (copied) await removeItems(from, items).catch((e) => console.error('[przenoszenie]', e.message));
}

/** Po przerwanym przenoszeniu przywraca stan sprzed niego. */
async function recover({ journal, current }) {
  let entry;
  try {
    entry = JSON.parse(await fsp.readFile(journal, 'utf8'));
  } catch {
    return;
  }
  const { mode, from, to, items } = entry;
  if (path.relative(current, to) !== '') {
    for (const item of items.filter((i) => ITEMS.includes(i))) {
      const [source, target] = [path.join(from, item), path.join(to, item)];
      if (mode === 'copy') await fsp.rm(target, { recursive: true, force: true });
      else if (!(await exists(source)) && (await exists(target))) await fsp.rename(target, source);
    }
  }
  await fsp.rm(journal, { force: true });
}

module.exports = { resolveTarget, inspect, assertWritable, moveGame, recover };
