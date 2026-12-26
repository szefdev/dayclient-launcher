'use strict';
/** Status na Discordzie. Rozmawia z aplikacją Discord na tym samym komputerze, bez internetu i bez logowania. */
const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { t } = require('../renderer/i18n');

// Publiczny numer aplikacji z https://discord.com/developers/applications. Jej nazwę widać na profilu gracza.
const CLIENT_ID = '1586315539477831799';
const LOGO = 'https://raw.githubusercontent.com/szefdev/dayclient-launcher/main/src/renderer/icon.png';

const HANDSHAKE = 0;
const FRAME = 1;
const CLOSE = 2;
const PING = 3;
const PONG = 4;
const MAX_FRAME = 1024 * 1024;

function encode(op, data) {
  const body = Buffer.from(JSON.stringify(data));
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** Składa ramki z kawałków, w jakich przychodzą dane. */
function decoder(onFrame) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 8) {
      const length = buffer.readInt32LE(4);
      if (length < 0 || length > MAX_FRAME) throw new Error('Nieprawidłowa ramka');
      if (buffer.length < 8 + length) return;
      const op = buffer.readInt32LE(0);
      const data = JSON.parse(buffer.toString('utf8', 8, 8 + length));
      buffer = buffer.subarray(8 + length);
      onFrame(op, data);
    }
  };
}

function socketPaths() {
  const base = process.platform === 'win32'
    ? '\\\\?\\pipe\\'
    : `${process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || '/tmp'}${path.sep}`;
  return Array.from({ length: 10 }, (_, i) => `${base}discord-ipc-${i}`);
}

function connectFirst(paths) {
  const [first, ...rest] = paths;
  if (!first) return Promise.resolve(null);
  return new Promise((resolve) => {
    const socket = net.connect(first);
    const failed = () => { socket.destroy(); resolve(connectFirst(rest)); };
    socket.once('error', failed);
    socket.once('connect', () => { socket.off('error', failed); resolve(socket); });
  });
}

/** Discord może być wyłączony albo włączyć się później, więc launcher próbuje ponownie i nigdy nie zgłasza błędu. */
function createDiscord({ clientId = CLIENT_ID, paths = socketPaths(), retryMs = 20_000, gapMs = 4000 } = {}) {
  let wanted = null; // null: status wyłączony
  let shown = null; // ostatnio wysłany status, jako tekst
  let socket = null;
  let ready = false;
  let connecting = false;
  let retry = null;
  let pending = null;
  let sentAt = 0;

  function later() {
    clearTimeout(retry);
    if (wanted) retry = setTimeout(connect, retryMs);
    retry?.unref?.();
  }

  async function connect() {
    if (connecting || socket || !wanted || !clientId) return;
    clearTimeout(retry);
    connecting = true;
    const opened = await connectFirst(paths);
    connecting = false;
    if (!opened) return later();
    if (!wanted) return opened.destroy();
    socket = opened;
    socket.on('error', () => {});
    socket.on('close', () => {
      if (socket !== opened) return;
      socket = null;
      ready = false;
      shown = null;
      later();
    });
    const read = decoder((op, data) => {
      if (op === PING) opened.write(encode(PONG, data));
      else if (op === CLOSE) opened.destroy();
      else if (op === FRAME && data.evt === 'READY') { ready = true; flush(); }
    });
    socket.on('data', (chunk) => {
      try { read(chunk); } catch { opened.destroy(); }
    });
    socket.write(encode(HANDSHAKE, { v: 1, client_id: clientId }));
  }

  /** Discord przyjmuje najwyżej 5 zmian na 20 sekund, więc szybkie zmiany łączą się w jedną. */
  function flush() {
    if (!ready || !wanted || pending) return;
    const text = JSON.stringify(wanted);
    if (text === shown) return;
    const wait = sentAt + gapMs - Date.now();
    if (wait > 0) {
      pending = setTimeout(() => { pending = null; flush(); }, wait);
      pending.unref?.();
      return;
    }
    sentAt = Date.now();
    shown = text;
    socket.write(encode(FRAME, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: wanted }, nonce: randomUUID() }));
  }

  return {
    show(activity) {
      wanted = activity;
      if (socket) flush();
      else connect();
    },
    /** Po rozłączeniu Discord sam usuwa status. */
    hide() {
      wanted = null;
      clearTimeout(retry);
      clearTimeout(pending);
      pending = null;
      socket?.destroy();
    },
  };
}

/** Adres IP często należy do domowego serwera, więc na profilu widać tylko domeny. */
function publicHost(host) {
  const name = String(host).toLowerCase().replace(/\.$/, '');
  if (name.length > 100 || net.isIP(name) || /\.(local|lan|home|internal|localhost|arpa)$/.test(name)) return null;
  return /^([a-z0-9_-]+\.)+(?!\d+$)[a-z0-9-]{2,}$/.test(name) ? name : null;
}

/** phase: stan launchera, place: miejsce w grze z place.js, since: od kiedy, w milisekundach */
function activity({ phase, place, since, mcVersion }) {
  const base = { timestamps: { start: since }, assets: { large_image: LOGO, large_text: 'DayClient' }, instance: false };
  if (phase !== 'running') {
    return { ...base, details: t('W launcherze'), ...(phase === 'starting' && { state: t('Uruchamia grę') }) };
  }
  const host = place.kind === 'server' && publicHost(place.host);
  const state = { menu: t('W menu gry'), world: t('We własnym świecie'), server: host ? t('Na serwerze {host}', { host }) : t('Na serwerze') }[place.kind];
  return { ...base, details: t('Gra w Minecraft {version}', { version: mcVersion }), state };
}

module.exports = { createDiscord, activity, publicHost, encode, decoder, enabled: Boolean(CLIENT_ID) };
