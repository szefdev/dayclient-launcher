'use strict';
/** Rozpoznaje, gdzie jest gracz: w menu gry, we własnym świecie czy na serwerze. */
const dns = require('node:dns/promises');
const { execFile } = require('node:child_process');

// Wzorce zaczynają się od nazwy wątku, żeby wiadomość na czacie nie mogła udawać takiej linii.
const LINE = /^\[[\d:.]+\] \[([^\]]+)\/[A-Z]+\]: (.*)$/;
const RULES = [
  ['Render thread', /^Connecting to (\S+), (\d{1,5})$/, ([, host, port]) => ({ kind: 'server', host, port: Number(port) })],
  ['Render thread', /^Client disconnected with reason: /, () => ({ kind: 'menu' })],
  ['Server Connector', /^Couldn't connect to server/, () => ({ kind: 'menu' })],
  ['Server thread', /^Starting integrated minecraft server version /, () => ({ kind: 'world' })],
  ['Server thread', /^Stopping server$/, () => ({ kind: 'menu' })],
];

/** Zwraca nowe miejsce gracza albo null, gdy linia logu nic o nim nie mówi. */
function readPlace(line) {
  const [, thread, message] = LINE.exec(line.trimEnd()) || [];
  if (!thread) return null;
  for (const [name, pattern, place] of RULES) {
    const match = thread.replace(/ #\d+$/, '') === name && pattern.exec(message);
    if (match) return place(match);
  }
  return null;
}

/** Porty, z którymi łączy się proces. Tylko Windows, bo tylko tam działa launcher graczy. */
function remotePorts(pid) {
  if (process.platform !== 'win32') return Promise.reject(new Error('Nieobsługiwany system'));
  return new Promise((resolve, reject) => {
    execFile('netstat', ['-ano'], { windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (error, out) => {
      if (error) reject(error);
      else resolve(parseNetstat(out, pid));
    });
  });
}

/** Nazwy stanów zależą od języka Windowsa, więc liczą się tylko adres i numer procesu. */
function parseNetstat(text, pid) {
  const ports = new Set();
  for (const line of text.split('\n')) {
    const [protocol, , remote, ...rest] = line.trim().split(/\s+/);
    const port = Number(remote?.split(':').pop());
    if (protocol === 'TCP' && port && Number(rest.at(-1)) === pid) ports.add(port);
  }
  return ports;
}

/** Domena może w rekordzie SRV wskazywać inny port, tak jak w samej grze. */
async function serverPorts({ host, port }) {
  if (port !== 25565) return [port];
  try {
    const records = await dns.resolveSrv(`_minecraft._tcp.${host}`);
    return [port, ...records.map((r) => r.port)];
  } catch (e) {
    if (['ENOTFOUND', 'ENODATA', 'EBADNAME'].includes(e.code)) return [port];
    throw e;
  }
}

/**
 * Minecraft nie zapisuje w logu, że gracz sam wyszedł z serwera. Dlatego co kilka sekund sprawdzamy,
 * czy gra nadal ma połączenie z serwerem. Gdy nie da się tego sprawdzić, zostaje ostatnie znane miejsce.
 */
function createPlaceTracker({ onPlace, ports = remotePorts, resolvePorts = serverPorts, everyMs = 8000, connectMs = 30_000 }) {
  let place = { kind: 'menu' };
  let pid = null;
  let timer = null;

  function go(next) {
    clearTimeout(timer);
    const same = next.kind === place.kind && next.host === place.host && next.port === place.port;
    place = same ? place : next;
    if (!same) onPlace(place);
    if (place.kind === 'server' && pid) watch(next);
  }

  async function watch(server) {
    const started = Date.now();
    let connected = false;
    let expected = null;
    let current = null;
    const check = async () => {
      try {
        expected ||= await resolvePorts(server);
        const open = await ports(pid);
        if (timer !== current) return; // w międzyczasie gracz zmienił miejsce
        if (expected.some((port) => open.has(port))) connected = true;
        else if (connected || Date.now() - started > connectMs) { go({ kind: 'menu' }); return; }
      } catch {
        return;
      }
      schedule();
    };
    const schedule = () => { current = timer = setTimeout(check, everyMs); };
    schedule();
  }

  return {
    start: (gamePid) => { pid = gamePid; },
    line: (text) => { const next = readPlace(text); if (next) go(next); },
    stop: () => { clearTimeout(timer); timer = null; pid = null; },
  };
}

module.exports = { createPlaceTracker, readPlace, parseNetstat, remotePorts };
