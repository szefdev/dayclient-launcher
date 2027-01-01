'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createPlaceTracker, readPlace, parseNetstat, parseLsof, remotePorts } = require('../src/main/place');
const { lineReader } = require('../src/main/runner');

const CONNECT = '[19:42:30] [Render thread/INFO]: Connecting to play.serwer.pl, 25565';

test('czyta miejsce gracza z logu', () => {
  assert.deepEqual(readPlace(`${CONNECT}\r`), { kind: 'server', host: 'play.serwer.pl', port: 25565 });
  assert.deepEqual(readPlace("[19:40:20] [Server Connector #1/ERROR]: Couldn't connect to server"), { kind: 'menu' });
  assert.deepEqual(readPlace('[19:40:20] [Render thread/WARN]: Client disconnected with reason: Kick'), { kind: 'menu' });
  assert.deepEqual(readPlace('[19:40:20] [Server thread/INFO]: Starting integrated minecraft server version 1.21.11'), { kind: 'world' });
  assert.deepEqual(readPlace('[19:40:20] [Server thread/INFO]: Stopping server'), { kind: 'menu' });
});

test('wiadomość na czacie nie zmienia miejsca', () => {
  for (const line of [
    '[19:40:20] [Render thread/INFO]: [CHAT] Connecting to zly.pl, 25565',
    '[19:40:20] [Render thread/INFO]: [System] [CHAT] [19:40:20] [Render thread/INFO]: Connecting to zly.pl, 25565',
    '[19:40:20] [Server thread/INFO]: <Gracz> Stopping server',
    'Connecting to zly.pl, 25565',
  ]) assert.equal(readPlace(line), null, line);
});

function tracker(t, ports) {
  const places = [];
  let wake = () => {};
  const it = createPlaceTracker({
    onPlace: (p) => { places.push(p.kind); wake(); }, ports, resolvePorts: async () => [25565, 25600], everyMs: 5, connectMs: 40,
  });
  it.start(7);
  t.after(it.stop);
  const until = async (count) => { while (places.length < count) await new Promise((done) => { wake = done; }); };
  return { ...it, places, until };
}

test('zauważa, że gracz sam wyszedł z serwera', async (t) => {
  const open = [[], [25600], [443, 25600], [443]];
  const it = tracker(t, async () => new Set(open.length > 1 ? open.shift() : open[0]));
  it.line(CONNECT);
  await it.until(2);
  assert.deepEqual(it.places, ['server', 'menu']);
  assert.equal(open.length, 1);
});

test('anulowane łączenie wraca do menu', async (t) => {
  const it = tracker(t, async () => new Set());
  it.line(CONNECT);
  await it.until(2);
  assert.deepEqual(it.places, ['server', 'menu']);
});

test('gdy nie da się sprawdzić połączenia, zostaje na serwerze', async (t) => {
  const it = tracker(t, async () => { throw new Error('brak netstat'); });
  it.line(CONNECT);
  await new Promise((done) => setTimeout(done, 80));
  assert.deepEqual(it.places, ['server']);
});

test('spóźnione sprawdzenie nie wyrzuca z nowego miejsca', async (t) => {
  let answer;
  const it = tracker(t, () => new Promise((done) => { answer = done; }));
  it.line(CONNECT);
  while (!answer) await new Promise((done) => setTimeout(done, 2));
  it.line('[19:43:00] [Server thread/INFO]: Starting integrated minecraft server version 1.21.11');
  answer(new Set());
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(it.places, ['server', 'world']);
});

test('czyta polski wynik netstat', () => {
  const text = [
    '  Protokół  Adres lokalny          Obcy adres             Stan            PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              NASŁUCHIWANIE   7',
    '  TCP    192.168.0.2:50000      83.1.2.3:25565         USTANOWIONO     7',
    '  TCP    [::1]:50001            [2001:db8::1]:25600    USTANOWIONO     7',
    '  TCP    192.168.0.2:50002      83.1.2.3:25570         CZAS_OCZEKIWANIA 0',
    '  UDP    0.0.0.0:5353           *:*                                    7',
  ].join('\r\n');
  assert.deepEqual([...parseNetstat(text, 7)], [25565, 25600]);
});

test('czyta porty z lsof', () => {
  assert.deepEqual([...parseLsof('p7\nf12\nn192.168.0.2:50000->83.1.2.3:25565\nf13\nn[::1]:50001->[2001:db8::1]:25600\nn*:80\n')], [25565, 25600]);
});

test('widzi prawdziwe połączenie procesu', async (t) => {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => { socket.destroy(); server.close(); });
  await once(socket, 'connect');
  assert.equal((await remotePorts(process.pid)).has(port), true);
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  t.after(() => other.kill());
  await once(other, 'spawn');
  assert.equal((await remotePorts(other.pid)).has(port), false);
});

test('podaje tylko nowe i pełne linie logu', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dayclient-'));
  t.after(() => fsp.rm(dir, { recursive: true }));
  const file = path.join(dir, 'latest.log');
  const read = lineReader(file);
  assert.deepEqual(await read(), []);
  await fsp.writeFile(file, 'pierwsza\ndru');
  assert.deepEqual(await read(), ['pierwsza']);
  assert.deepEqual(await read(), []);
  await fsp.appendFile(file, 'ga żółta\n\ntrzecia\n');
  assert.deepEqual(await read(), ['druga żółta', '', 'trzecia']);
});
