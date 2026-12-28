'use strict';
/**
 * Bezpośrednie połączenia między launcherami (WebRTC): czat i głos. Szyfruje je sam WebRTC.
 * Nie ma tu żadnego serwera DayClient. Dane do połączenia gracze przekazują sobie sami jako kody,
 * a w grupie przekazuje je założyciel. Kto jest po drugiej stronie, potwierdza Mojang (main/identity.js).
 */
const Direct = (() => {
  const SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  const CODE = /DC1-([A-Za-z0-9.-]+)/;
  const GATHER_MS = 3000;
  const CONNECT_MS = 40_000; // od chwili, gdy obie strony mają swoje kody
  const ANSWER_MS = 15 * 60_000; // tyle znajomy ma na wklejenie kodu odpowiedzi
  const PROVE_MS = 90_000;
  const MAX_INVITES = 10;

  let me = null;
  let handlers = { open() {}, close() {}, message() {}, change() {}, failed() {} };
  const links = new Set(); // wszystkie próby i połączenia
  const peers = new Map(); // id gracza → potwierdzone połączenie
  let proving = Promise.resolve(); // Mojang pamięta tylko ostatni zgłoszony kod, więc zgłoszenia idą po kolei

  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

  // --- Kody ---
  const through = async (stream, data) => new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(stream)).arrayBuffer());

  /** Bez znaków, które komunikatory zamieniają na formatowanie. */
  async function encode(value) {
    const bytes = await through(new CompressionStream('deflate-raw'), JSON.stringify(value));
    return `DC1-${btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '.').replaceAll('=', '')}`;
  }

  async function decode(text) {
    try {
      const code = CODE.exec(text)[1];
      if (code.length > 8000) return null;
      const bytes = Uint8Array.from(atob(code.replaceAll('-', '+').replaceAll('.', '/')), (c) => c.charCodeAt(0));
      const value = JSON.parse(new TextDecoder().decode(await through(new DecompressionStream('deflate-raw'), bytes)));
      return ['offer', 'answer'].includes(value.type) && typeof value.call === 'string' && typeof value.sdp === 'string' ? value : null;
    } catch {
      return null;
    }
  }

  // --- Połączenie ---
  function drop(link, problem) {
    if (!links.delete(link)) return;
    clearTimeout(link.timer);
    clearInterval(link.knock);
    if (link.speaker) link.speaker.srcObject = null;
    link.pc.close();
    const id = link.person?.id;
    const wasOpen = peers.get(id) === link;
    if (wasOpen) peers.delete(id);
    if (wasOpen) handlers.close(id);
    else if (problem) handlers.failed(problem, link.expected);
    handlers.change();
  }

  function expire(link, ms, problem) {
    clearTimeout(link.timer);
    link.timer = setTimeout(() => drop(link, problem), ms);
  }

  /** expected to id gracza, gdy dane przekazuje założyciel grupy. Przy kodach okaże się po połączeniu. */
  function create(call, expected) {
    const pc = new RTCPeerConnection({ iceServers: SERVERS });
    const link = { pc, call, expected, channel: null, voice: null, speaker: null, person: null, trusted: false };
    links.add(link);
    // Przed połączeniem stan „failed” nic nie znaczy: druga osoba mogła jeszcze nie wkleić kodu.
    pc.onconnectionstatechange = () => { if (link.channel && pc.connectionState === 'failed') drop(link, t('Połączenie zostało przerwane.')); };
    return link;
  }

  /** Miejsce na głos jest w połączeniu od początku, więc rozmowa nie wymaga ponownego łączenia. */
  function useVoice(link, voice) {
    link.voice = voice;
    voice.setCodecPreferences(RTCRtpReceiver.getCapabilities('audio').codecs.filter((c) => c.mimeType === 'audio/opus')); // krótszy kod
    link.speaker = new Audio();
    link.speaker.muted = true;
    link.speaker.autoplay = true;
    link.speaker.srcObject = new MediaStream([voice.receiver.track]);
  }

  function useChannel(link, channel) {
    channel.onopen = () => {
      link.channel = channel;
      clearInterval(link.knock);
      expire(link, PROVE_MS, t('Nie udało się potwierdzić nicku drugiej osoby.'));
      prove(link).catch((e) => drop(link, e.message));
    };
    channel.onclose = () => drop(link, t('Połączenie zostało przerwane.'));
    channel.onmessage = ({ data }) => {
      if (!links.has(link) || typeof data !== 'string' || data.length > 10_000) return;
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (!message || typeof message !== 'object') return;
      if (peers.get(link.person?.id) === link) handlers.message(link.person.id, message);
      else if (message.type === 'hello') meet(link, message.name).catch((e) => drop(link, e.message));
      else if (message.type === 'ok') { link.trusted = true; finish(link); }
    };
  }

  /** Czeka na adresy, żeby wszystko zmieściło się w jednym kodzie. */
  async function describe(link, type, description) {
    const { pc } = link;
    await pc.setLocalDescription(description);
    if (pc.iceGatheringState !== 'complete') {
      await new Promise((resolve) => {
        setTimeout(resolve, GATHER_MS);
        pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') resolve(); });
      });
    }
    const sdp = pc.localDescription.sdp.split('\r\n').filter((line) => !/^a=candidate:\S+ \d+ tcp/i.test(line)).join('\r\n');
    return encode({ type, call: link.call, sdp });
  }

  async function offer(expected) {
    const link = create(crypto.randomUUID(), expected);
    useChannel(link, link.pc.createDataChannel('dayclient'));
    useVoice(link, link.pc.addTransceiver('audio', { direction: 'sendrecv' }));
    return { link, code: await describe(link, 'offer', await link.pc.createOffer()) };
  }

  async function answer({ call, sdp }, expected) {
    const link = create(call, expected);
    const { pc } = link;
    try {
      pc.ondatachannel = ({ channel }) => { if (!link.channel) useChannel(link, channel); };
      await pc.setRemoteDescription({ type: 'offer', sdp });
      const voice = pc.getTransceivers().find((x) => x.receiver.track.kind === 'audio');
      voice.direction = 'sendrecv';
      useVoice(link, voice);
      const code = await describe(link, 'answer', await pc.createAnswer());
      // Druga osoba wklei odpowiedź dopiero za chwilę. Ponawianie prób trzyma do tego czasu otwarte przejście w routerze.
      const candidates = sdp.split('\r\n').filter((line) => line.startsWith('a=candidate:')).map((line) => line.slice(2));
      link.knock = setInterval(() => {
        for (const candidate of candidates) pc.addIceCandidate({ candidate, sdpMLineIndex: 0 }).catch(() => {});
      }, 5000);
      expire(link, expected ? CONNECT_MS : ANSWER_MS, t('Znajomy nie wkleił kodu odpowiedzi. Zacznijcie od nowa.'));
      return code;
    } catch (e) {
      drop(link);
      throw e;
    }
  }

  async function connect(link, { sdp }) {
    await link.pc.setRemoteDescription({ type: 'answer', sdp });
    expire(link, CONNECT_MS, t('Nie udało się połączyć. Zacznijcie od nowych kodów. Jeśli to nie pomoże, któraś sieć nie przepuszcza takich połączeń.'));
  }

  const waiting = (call, expected) => [...links].find((l) => l.call === call && l.expected === expected && l.pc.signalingState === 'have-local-offer');

  // --- Kto jest po drugiej stronie ---
  async function proofOf({ pc }) {
    const prints = [pc.localDescription, pc.remoteDescription].map(({ sdp }) => /^a=fingerprint:(.+)$/m.exec(sdp)[1].trim().toUpperCase()).sort();
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dayclient:${prints.join('|')}`));
    return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
  }

  function prove(link) {
    const account = me;
    const turn = proving.then(async () => {
      if (!links.has(link)) return;
      const proof = await proofOf(link);
      const name = await api.prove(account, proof).catch(() => wait(5000).then(() => api.prove(account, proof)));
      if (!links.has(link)) return;
      link.channel.send(JSON.stringify({ type: 'hello', name }));
      for (let i = 0; i < 100 && links.has(link) && !link.trusted; i++) await wait(100);
    });
    proving = turn.catch(() => {});
    return turn;
  }

  async function meet(link, name) {
    if (link.meeting) return;
    link.meeting = true;
    const proof = await proofOf(link);
    const person = await api.verify(String(name), proof);
    if (!links.has(link)) return;
    if (!person || (link.expected && person.id !== link.expected)) throw new Error(t('Nie udało się potwierdzić nicku drugiej osoby.'));
    if (person.id === me) throw new Error(t('To Twój własny kod. Wyślij go znajomemu.'));
    link.person = person;
    link.channel.send(JSON.stringify({ type: 'ok' }));
    finish(link);
  }

  function finish(link) {
    const { person } = link;
    if (!person || !link.trusted || peers.get(person.id) === link) return;
    clearTimeout(link.timer);
    const old = peers.get(person.id);
    peers.set(person.id, link);
    if (old) drop(old);
    handlers.open(person, !link.expected);
    handlers.change();
  }

  return {
    setHandlers(next) { handlers = next; },

    /** Zmiana konta zamyka wszystkie połączenia. */
    start(account) {
      me = account;
      peers.clear();
      for (const link of [...links]) drop(link);
    },

    /** Kod dla znajomego. Działa do zamknięcia launchera. */
    async invite() {
      const old = [...links].filter((l) => !l.expected && l.pc.signalingState === 'have-local-offer');
      for (const link of old.slice(0, Math.max(0, old.length - MAX_INVITES + 1))) drop(link);
      return (await offer(null)).code;
    },

    /** Kod od znajomego. Na zaproszenie zwraca kod, który trzeba mu odesłać. */
    async accept(text) {
      const data = await decode(text);
      if (!data) throw new Error(t('To nie jest kod DayClient. Skopiuj go w całości.'));
      if (data.type === 'offer') {
        if ([...links].some((l) => l.call === data.call)) throw new Error(t('To Twój własny kod. Wyślij go znajomemu.'));
        return answer(data, null);
      }
      const link = waiting(data.call, null);
      if (!link) throw new Error(t('Ten kod jest już nieaktualny. Zacznijcie od nowa.'));
      await connect(link, data);
      return null;
    },

    /** Łączy z osobą z grupy. send przekazuje kod przez założyciela. */
    async call(id, send) {
      if (peers.has(id) || [...links].some((l) => l.expected === id)) return;
      const { link, code } = await offer(id);
      expire(link, CONNECT_MS, t('Połączenie zostało przerwane.'));
      send(code);
    },

    async relayed(from, code, send) {
      const data = await decode(code);
      if (data?.type === 'offer') {
        for (const link of [...links]) if (link.expected === from && peers.get(from) !== link) drop(link);
        send(await answer(data, from));
      } else if (data) {
        const link = waiting(data.call, from);
        if (link) await connect(link, data);
      }
    },

    /** Wysyła mikrofon do osób z `listeners` i tylko je słychać. */
    audio(listeners, microphone) {
      for (const [id, { voice, speaker }] of peers) {
        const track = listeners.has(id) ? microphone : null;
        if (voice.sender.track !== track) voice.sender.replaceTrack(track).catch((e) => console.error(e));
        speaker.muted = !listeners.has(id);
        if (!speaker.muted) speaker.play().catch((e) => console.error(e));
      }
    },

    /** Głośność tego, co teraz słychać od gracza, od 0 do 1. */
    loudness(id) {
      const source = peers.get(id)?.voice.receiver.getSynchronizationSources()[0];
      return source && performance.timeOrigin + performance.now() - source.timestamp < 500 ? source.audioLevel ?? 0 : 0;
    },

    send(id, message) {
      const channel = peers.get(id)?.channel;
      if (channel?.readyState !== 'open') return false;
      channel.send(JSON.stringify(message));
      return true;
    },

    close(id) { if (peers.has(id)) drop(peers.get(id)); },
    connected: (id) => peers.get(id)?.channel.readyState === 'open',
    people: () => [...peers.values()].map((l) => l.person),
    person: (id) => peers.get(id)?.person,
  };
})();
