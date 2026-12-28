'use strict';
/**
 * Bezpośrednie połączenia między launcherami (WebRTC): czat i głos. Szyfruje je sam WebRTC.
 * Serwer znajomych tylko przekazuje dane potrzebne do połączenia i potwierdza, od kogo są.
 */
const Direct = (() => {
  const SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  const GATHER_MS = 3000;
  const ANSWER_MS = 45_000; // druga strona odbiera dane przy swoim następnym odświeżeniu
  const RETRY_MS = [5000, 20_000, 60_000, 300_000];

  const peers = new Map(); // id gracza → { pc, channel, call, voice, speaker, failures, retryAt, timer, online }
  let me = null;
  let handlers = { send() {}, open() {}, message() {}, change() {} };

  function drop(id, failed) {
    const peer = peers.get(id);
    if (!peer?.pc) return;
    const { pc } = peer;
    clearTimeout(peer.timer);
    if (peer.speaker) peer.speaker.srcObject = null;
    Object.assign(peer, { pc: null, channel: null, call: null, voice: null, speaker: null });
    pc.close();
    if (failed) {
      peer.retryAt = Date.now() + RETRY_MS[Math.min(peer.failures, RETRY_MS.length - 1)];
      peer.failures++;
    }
    handlers.change();
  }

  function create(id, call) {
    drop(id, false);
    const peer = peers.get(id);
    const pc = new RTCPeerConnection({ iceServers: SERVERS });
    Object.assign(peer, { pc, call, timer: setTimeout(() => drop(id, true), ANSWER_MS) });
    pc.onconnectionstatechange = () => { if (peer.pc === pc && ['failed', 'closed'].includes(pc.connectionState)) drop(id, true); };
    return peer;
  }

  /** Miejsce na głos jest w połączeniu od początku, więc rozmowa nie wymaga ponownego łączenia. */
  function useVoice(peer, voice) {
    peer.voice = voice;
    peer.speaker = new Audio();
    peer.speaker.muted = true;
    peer.speaker.autoplay = true;
    peer.speaker.srcObject = new MediaStream([voice.receiver.track]);
  }

  function useChannel(id, peer, channel) {
    const { pc } = peer;
    channel.onopen = () => {
      if (peer.pc !== pc) return;
      clearTimeout(peer.timer);
      Object.assign(peer, { channel, failures: 0, retryAt: 0 });
      handlers.change();
      handlers.open(id);
    };
    channel.onclose = () => { if (peer.pc === pc) drop(id, true); };
    channel.onmessage = ({ data }) => {
      if (peer.pc !== pc || typeof data !== 'string' || data.length > 10_000) return;
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (message && typeof message === 'object') handlers.message(id, message);
    };
  }

  /** Czeka na adresy, żeby wysłać wszystko w jednej wiadomości. */
  async function describe(pc, description) {
    await pc.setLocalDescription(description);
    if (pc.iceGatheringState !== 'complete') {
      await new Promise((resolve) => {
        setTimeout(resolve, GATHER_MS);
        pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') resolve(); });
      });
    }
    return pc.localDescription.sdp;
  }

  async function call(id) {
    const peer = create(id, crypto.randomUUID());
    const { pc } = peer;
    try {
      useChannel(id, peer, pc.createDataChannel('dayclient'));
      useVoice(peer, pc.addTransceiver('audio', { direction: 'sendrecv' }));
      const sdp = await describe(pc, await pc.createOffer());
      if (peer.pc === pc) await handlers.send(id, { type: 'offer', call: peer.call, sdp });
    } catch (e) {
      if (peer.pc === pc) drop(id, true);
    }
  }

  async function answer(id, offer) {
    const peer = create(id, offer.call);
    const { pc } = peer;
    try {
      pc.ondatachannel = ({ channel }) => useChannel(id, peer, channel);
      await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
      const voice = pc.getTransceivers().find((x) => x.receiver.track.kind === 'audio');
      if (voice) {
        voice.direction = 'sendrecv';
        useVoice(peer, voice);
      }
      const sdp = await describe(pc, await pc.createAnswer());
      if (peer.pc === pc) await handlers.send(id, { type: 'answer', call: peer.call, sdp });
    } catch (e) {
      if (peer.pc === pc) drop(id, true);
    }
  }

  return {
    setHandlers(next) { handlers = next; },

    /** Kto może się łączyć: [{ id, online }]. Reszta połączeń się zamyka. Dzwoni zawsze osoba z mniejszym id. */
    update(account, people) {
      if (account !== me) for (const id of [...peers.keys()]) { drop(id, false); peers.delete(id); }
      me = account;
      const allowed = new Map(people.map((p) => [p.id, p.online]));
      for (const id of [...peers.keys()]) if (!allowed.has(id)) { drop(id, false); peers.delete(id); }
      for (const [id, online] of allowed) {
        const peer = peers.get(id) ?? { failures: 0, retryAt: 0 };
        peers.set(id, peer);
        if (online && !peer.online) {
          Object.assign(peer, { failures: 0, retryAt: 0 });
          // Druga strona mogła próbować wcześniej i czekać teraz z kolejną próbą.
          if (me > id && !peer.channel) handlers.send(id, { type: 'hello' }).catch(() => {});
        }
        peer.online = online;
        if (online && !peer.pc && me < id && Date.now() >= peer.retryAt) call(id);
      }
    },

    /** Dane od drugiej strony, przekazane przez serwer. */
    async signal(from, data) {
      let message;
      try { message = JSON.parse(data); } catch { return; }
      const peer = peers.get(from);
      if (!peer) return;
      if (message?.type === 'hello' && me < from) {
        peer.failures = 0;
        await call(from);
        return;
      }
      if (typeof message?.sdp !== 'string') return;
      if (message.type === 'offer' && from < me) {
        await answer(from, message);
      } else if (message.type === 'answer' && peer.pc && peer.call === message.call && peer.pc.signalingState === 'have-local-offer') {
        await peer.pc.setRemoteDescription({ type: 'answer', sdp: message.sdp }).catch(() => drop(from, true));
      }
    },

    send(id, message) {
      const channel = peers.get(id)?.channel;
      if (channel?.readyState !== 'open') return false;
      channel.send(JSON.stringify(message));
      return true;
    },

    /** Wysyła mikrofon do osób z `listeners` i tylko je słychać. */
    audio(listeners, microphone) {
      for (const [id, { voice, speaker }] of peers) {
        if (!voice) continue;
        const track = listeners.has(id) ? microphone : null;
        if (voice.sender.track !== track) voice.sender.replaceTrack(track).catch((e) => console.error(e));
        speaker.muted = !listeners.has(id);
        if (!speaker.muted) speaker.play().catch((e) => console.error(e));
      }
    },

    /** Głośność tego, co teraz słychać od gracza, od 0 do 1. */
    loudness(id) {
      const source = peers.get(id)?.voice?.receiver.getSynchronizationSources()[0];
      return source && performance.timeOrigin + performance.now() - source.timestamp < 500 ? source.audioLevel ?? 0 : 0;
    },

    connected: (id) => peers.get(id)?.channel?.readyState === 'open',
    /** Kilka nieudanych prób z rzędu. Zwykle przez sieć, która nie przepuszcza takich połączeń. */
    blocked: (id) => (peers.get(id)?.failures ?? 0) >= 2,
    /** Trwa łączenie, więc warto częściej pytać serwer o odpowiedź. */
    busy: () => [...peers.values()].some((p) => p.online && !p.channel && p.failures < 2),
  };
})();
