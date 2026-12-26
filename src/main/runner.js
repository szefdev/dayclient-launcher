'use strict';
/** Uruchamia grę jako osobny proces i śledzi jej log. */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Minecraft wypisuje tę linię, gdy okno gry i grafika już działają.
const WINDOW_READY = /Backend library: /;

async function tail(file, bytes = 12_000) {
  const handle = await fsp.open(file).catch(() => null);
  if (!handle) return '';
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

/** Czyta plik na bieżąco. Zwraca funkcję, która podaje nowe, pełne linie. */
function lineReader(file) {
  let position = 0;
  let rest = Buffer.alloc(0);
  return async () => {
    const handle = await fsp.open(file).catch(() => null);
    if (!handle) return [];
    try {
      const chunk = Buffer.alloc(64 * 1024);
      const parts = [rest];
      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        parts.push(Buffer.from(chunk.subarray(0, bytesRead)));
      }
      const data = Buffer.concat(parts);
      const end = data.lastIndexOf(10) + 1;
      rest = data.subarray(end);
      return end ? data.toString('utf8', 0, end - 1).split('\n') : [];
    } finally {
      await handle.close();
    }
  };
}

function startGame({ command, args, cwd }, logFile, { onReady = () => {}, onLine = () => {}, onExit = () => {} } = {}) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'w');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  child.unref();

  let ready = false;
  let finished = false;
  let reading = false;
  const readLines = lineReader(logFile);
  const poll = setInterval(async () => {
    if (reading) return;
    reading = true;
    const lines = await readLines().catch(() => []);
    reading = false;
    for (const line of lines) {
      if (finished) return;
      if (!ready && WINDOW_READY.test(line)) {
        ready = true;
        onReady();
      }
      onLine(line);
    }
  }, 500);

  const finish = async (result) => {
    if (finished) return;
    finished = true;
    clearInterval(poll);
    onExit({ ...result, ready, log: await tail(logFile) });
  };
  child.once('exit', (code, signal) => finish({ code, signal }));
  child.once('error', (error) => finish({ code: null, error }));
  return child;
}

const logPath = (dirs) => path.join(dirs.logs, 'latest.log');

module.exports = { startGame, logPath, lineReader };
