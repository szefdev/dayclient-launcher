'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { t } = require('../renderer/i18n');

const STALL_MS = 30_000;
let fetchImpl = (...args) => globalThis.fetch(...args);
let userAgent = 'DayClient-Launcher';

function configure(options) {
  if (options.fetch) fetchImpl = options.fetch;
  if (options.userAgent) userAgent = options.userAgent;
}

class HttpError extends Error {
  constructor(status, url, body) {
    super(t('Serwer {host} odpowiedział błędem {status}', { host: new URL(url).host, status }));
    this.status = status;
    this.body = body;
  }
}

async function request(url, options = {}) {
  const headers = { 'User-Agent': userAgent, ...options.headers };
  return fetchImpl(url, { ...options, headers });
}

const isRetryable = (e) => !(e instanceof HttpError) || e.status === 429 || e.status >= 500;

async function withRetry(fn, attempts = 4) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts || !isRetryable(e)) throw e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** (i - 1)));
    }
  }
}

function json(url, options = {}) {
  return withRetry(async () => {
    const res = await request(url, { signal: AbortSignal.timeout(STALL_MS), ...options });
    const text = await res.text();
    if (!res.ok) throw new HttpError(res.status, url, text);
    return JSON.parse(text);
  });
}

async function hashFile(file, algorithm) {
  const hash = crypto.createHash(algorithm);
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Czy plik jest już na dysku. Bez `deep` porównuje tylko rozmiar, żeby start był szybki. */
async function isValid(file, { size, sha1, sha512 }, deep) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return false;
  }
  if (!stat.isFile() || (size != null && stat.size !== size)) return false;
  if (!deep && size != null) return true;
  if (sha512) return (await hashFile(file, 'sha512')) === sha512;
  if (sha1) return (await hashFile(file, 'sha1')) === sha1;
  return stat.size > 0;
}

/** Pobiera do pliku tymczasowego, sprawdza sumę kontrolną i dopiero wtedy podmienia plik. */
function downloadFile(url, dest, { sha1, sha512, executable, onBytes = () => {} } = {}) {
  return withRetry(async () => {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${crypto.randomBytes(4).toString('hex')}.part`;
    const controller = new AbortController();
    let timer;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error(t('Pobieranie stanęło: {url}', { url }))), STALL_MS);
    };
    let received = 0;
    try {
      arm();
      const res = await request(url, { signal: controller.signal });
      if (!res.ok) throw new HttpError(res.status, url);
      const algorithm = sha512 ? 'sha512' : 'sha1';
      const hash = crypto.createHash(algorithm);
      const out = fs.createWriteStream(tmp);
      const failed = once(out, 'error').then(([e]) => { throw e; });
      failed.catch(() => {});
      if (res.body) {
        for await (const chunk of res.body) {
          arm();
          const buf = Buffer.from(chunk);
          hash.update(buf);
          received += buf.length;
          onBytes(buf.length);
          if (!out.write(buf)) await Promise.race([once(out, 'drain'), failed]);
        }
      }
      await Promise.race([new Promise((r) => out.end(r)), failed]);
      const expected = sha512 || sha1;
      if (expected && hash.digest('hex') !== expected) throw new Error(`Uszkodzony plik: ${path.basename(dest)}`);
      if (executable) await fsp.chmod(tmp, 0o755);
      await fsp.rename(tmp, dest);
    } catch (e) {
      onBytes(-received);
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    } finally {
      clearTimeout(timer);
    }
  });
}

async function pool(items, limit, worker) {
  const queue = [...items];
  let failure = null;
  const run = async () => {
    while (queue.length && !failure) {
      try {
        await worker(queue.shift());
      } catch (e) {
        failure ??= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  if (failure) throw failure;
}

/** Pobiera brakujące pliki. Każdy wpis: { url, path, size?, sha1?, sha512?, executable? } */
async function downloadAll(entries, { label, onProgress = () => {}, deep = false, concurrency = 24 }) {
  const unique = [...new Map(entries.map((e) => [e.path, e])).values()];
  const missing = [];
  onProgress({ label: t('Sprawdzam: {name}', { name: label }), percent: null });
  await pool(unique, 32, async (e) => {
    if (!(await isValid(e.path, e, deep))) missing.push(e);
  });
  if (!missing.length) return 0;

  const totalBytes = missing.reduce((sum, e) => sum + (e.size || 0), 0);
  let bytes = 0;
  let files = 0;
  let last = 0;
  const report = (force) => {
    const now = Date.now();
    if (!force && now - last < 100) return;
    last = now;
    const ratio = totalBytes ? bytes / totalBytes : files / missing.length;
    onProgress({ label: t('Pobieram: {name}', { name: label }), percent: Math.max(0, Math.min(100, ratio * 100)), files, total: missing.length });
  };
  report(true);
  await pool(missing, concurrency, async (e) => {
    await downloadFile(e.url, e.path, { ...e, onBytes: (n) => { bytes += n; report(); } });
    files++;
    report();
  });
  report(true);
  return missing.length;
}

module.exports = { configure, request, json, downloadFile, downloadAll, isValid, hashFile, HttpError };
