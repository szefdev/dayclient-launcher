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

function startGame({ command, args, cwd }, logFile, { onReady = () => {}, onExit = () => {} } = {}) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'w');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  child.unref();

  let ready = false;
  const poll = setInterval(async () => {
    const text = await fsp.readFile(logFile, 'utf8').catch(() => '');
    if (!ready && WINDOW_READY.test(text)) {
      ready = true;
      clearInterval(poll);
      onReady();
    }
  }, 500);

  let finished = false;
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

module.exports = { startGame, logPath };
