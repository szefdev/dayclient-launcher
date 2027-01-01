'use strict';
/** Rozpoznaje, gdzie jest gracz: w menu gry, we własnym świecie czy na serwerze. */
const fsp = require('node:fs/promises');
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

const run = (command, args) => new Promise((resolve, reject) => {
  execFile(command, args, { windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (error, out) => {
    // lsof kończy się kodem 1, gdy proces nie ma żadnych połączeń.
    if (error && !(command.endsWith('lsof') && error.code === 1)) reject(error);
    else resolve(out);
  });
});

/** Porty, z którymi łączy się proces. */
async function remotePorts(pid) {
  if (process.platform === 'win32') return parseNetstat(await run('netstat', ['-ano']), pid);
  if (process.platform === 'darwin') return parseLsof(await run('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:ESTABLISHED', '-Fn']));
  return linuxPorts(pid);
}

/** Linie z adresami wyglądają tak: n192.168.0.2:50000->83.1.2.3:25565 */
const parseLsof = (text) => new Set([...text.matchAll(/^n.*->.*:(\d+)$/gm)].map((m) => Number(m[1])));

/** /proc/<pid>/fd mówi, które gniazda ma proces, a /proc/<pid>/net/tcp, z czym są połączone. */
async function linuxPorts(pid) {
  const links = await Promise.all((await fsp.readdir(`/proc/${pid}/fd`)).map((fd) => fsp.readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')));
  const own = new Set(links.map((link) => /^socket:\[(\d+)\]$/.exec(link)?.[1]).filter(Boolean));
  const ports = new Set();
  for (const table of ['tcp', 'tcp6']) {
    const text = await fsp.readFile(`/proc/${pid}/net/${table}`, 'utf8').catch(() => '');
    for (const line of text.split('\n').slice(1)) {
      const [, , remote, state, , , , , , inode] = line.trim().split(/\s+/);
      if (state === '01' && own.has(inode)) ports.add(parseInt(remote.split(':').pop(), 16));
    }
  }
  return ports;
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

module.exports = { createPlaceTracker, readPlace, parseNetstat, parseLsof, remotePorts };
