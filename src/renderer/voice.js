'use strict';
/**
 * Rozmowy głosowe. Dźwięk idzie bezpośrednio między graczami, tym samym połączeniem co czat (direct.js).
 * Każda rozmowa z listy ma swój kanał głosowy: kto do niego wejdzie, ten dzwoni do pozostałych.
 */
const Voice = (() => {
  const RING_MS = 45_000;
  const LOUD = 0.02;

  let mine = null; // { chat, mic, muted, timer }, gdy gracz rozmawia albo dzwoni
  let starting = false;
  let ring = null; // { chat, from }, gdy ktoś dzwoni
  let bell = null;
  const present = new Map(); // id gracza → { chat, muted }, kto jest na którym kanale
  const declined = new Set(); // odrzucone rozmowy, dopóki dzwoniący się nie rozłączy

  const itemOf = (chat) => talks().find((x) => x.chat === chat);
  const inCall = (chat) => { // osoby na kanale, z którymi jest połączenie
    const item = itemOf(chat);
    return item ? others(item).filter((p) => present.get(p.id)?.chat === chat && Direct.connected(p.id)) : [];
  };
  const tell = (id) => Direct.send(id, { type: 'voice', chat: mine?.chat ?? null, muted: Boolean(mine?.muted) });

  /** Mikrofon dostają tylko osoby z tego samego kanału i tylko ich słychać. */
  function route() {
    const here = new Set(mine ? inCall(mine.chat).map((p) => p.id) : []);
    Direct.audio(here, mine?.mic.getAudioTracks()[0] ?? null);
    if (mine && here.size) {
      clearTimeout(mine.timer);
      mine.timer = null;
    }
  }

  async function join(chat) {
    if (starting || mine?.chat === chat) return;
    starting = true;
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
        .catch(() => { throw new Error(t('Nie udało się włączyć mikrofonu. Sprawdź, czy jest podłączony i czy Windows pozwala aplikacjom go używać.')); });
      const item = itemOf(chat);
      if (!item) {
        for (const track of mic.getTracks()) track.stop();
        return;
      }
      if (mine) leave();
      mine = { chat, mic, muted: false, timer: setTimeout(() => { leave(); toast(t('Nikt nie odebrał')); }, RING_MS) };
      if (ring?.chat === chat) stopRing();
      for (const person of others(item)) tell(person.id);
      route();
      api.voiceActive(true);
      render();
    } finally {
      starting = false;
    }
  }

  function leave() {
    if (!mine) return;
    const { chat, mic, timer } = mine;
    clearTimeout(timer);
    for (const track of mic.getTracks()) track.stop();
    mine = null;
    for (const person of others(itemOf(chat) ?? { members: [] })) tell(person.id);
    route();
    api.voiceActive(false);
    render();
  }

  function toggleMute() {
    mine.muted = !mine.muted;
    for (const track of mine.mic.getAudioTracks()) track.enabled = !mine.muted;
    for (const person of others(itemOf(mine.chat))) tell(person.id);
    render();
  }

  // --- Dzwonek ---
  function beep() {
    const audio = bell.context;
    for (const [at, pitch] of [[0, 660], [0.18, 880]]) {
      const tone = audio.createOscillator();
      const volume = audio.createGain();
      tone.frequency.value = pitch;
      volume.gain.setValueAtTime(0.12, audio.currentTime + at);
      volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + at + 0.4);
      tone.connect(volume).connect(audio.destination);
      tone.start(audio.currentTime + at);
      tone.stop(audio.currentTime + at + 0.4);
    }
  }

  function startRing(item, person) {
    ring = { chat: item.chat, from: person.id };
    bell = { context: new AudioContext(), timer: setInterval(beep, 2000) };
    beep();
    api.voiceRing(item.members ? t('{name} dzwoni w grupie {group}', { name: person.name, group: item.name }) : t('{name} dzwoni', { name: person.name }));
  }

  function stopRing() {
    if (!ring) return;
    clearInterval(bell.timer);
    bell.context.close();
    ring = null;
    bell = null;
  }

  function decline() {
    declined.add(ring.chat);
    Direct.send(ring.from, { type: 'voice-no', chat: ring.chat });
    stopRing();
    render();
  }

  // --- Wiadomości od innych ---
  function message(from, data) {
    const item = talks().find((x) => x.chat === data.chat && others(x).some((p) => p.id === from));
    if (data.type === 'voice-no') {
      if (item && !item.members && mine?.chat === item.chat && !inCall(item.chat).length) {
        leave();
        toast(t('{name} nie może teraz rozmawiać', { name: item.name }));
      }
      return;
    }
    const before = present.get(from)?.chat;
    if (item) present.set(from, { chat: item.chat, muted: data.muted === true });
    else present.delete(from);
    const ended = before && before !== item?.chat ? before : null;
    if (ended && !inCall(ended).length) declined.delete(ended);
    // W rozmowie we dwoje rozłączenie jednej osoby kończy ją dla obu.
    if (ended && mine?.chat === ended && !inCall(ended).length && !itemOf(ended)?.members) leave();
    // Do grupy, do której gracz nie dołączył, nikt się nie dodzwoni.
    if (item && before !== item.chat && mine?.chat !== item.chat && !ring && !declined.has(item.chat) && (!item.members || isJoined(item))) {
      const person = others(item).find((p) => p.id === from);
      if (mine) toast(t('{name} dzwoni', { name: person.name }));
      else startRing(item, person);
    }
    refresh();
  }

  /** Po zmianie połączeń albo listy znajomych. */
  function refresh() {
    for (const id of [...present.keys()]) if (!Direct.connected(id)) present.delete(id);
    if (ring && !inCall(ring.chat).length) stopRing();
    if (mine && !itemOf(mine.chat)) leave();
    if (mine && !inCall(mine.chat).length && !mine.timer) {
      if (itemOf(mine.chat).members) mine.timer = setTimeout(leave, RING_MS);
      else leave();
    }
    route();
    render();
  }

  // --- Okno rozmowy ---
  function render() {
    const show = mine || ring;
    const item = show && itemOf(show.chat);
    $('voice').hidden = !item;
    if (!item) return;
    const here = inCall(show.chat);
    if (!changed('voice', Boolean(mine), mine?.muted, item.chat, item.name, here.map((p) => [p.id, p.name, p.skin, present.get(p.id).muted]))) return;
    const button = (name, title, className, fn) => {
      const node = el('button', { className: `icon ${className}`, title, ariaLabel: title }, icon(name));
      node.onclick = () => act(node, async () => fn());
      return node;
    };
    const heads = mine ? [{ ...active(), id: social.me }, ...here] : here;
    $('voice').replaceChildren(
      el('div', { className: 'heads' }, ...heads.map((p) => {
        const quiet = p.id === social.me ? mine.muted : present.get(p.id).muted;
        const head = el('span', { className: quiet ? 'quiet' : '', title: p.name }, playerHead(p.skin), quiet && icon('mic-off'));
        head.dataset.id = p.id;
        return head;
      })),
      el('div', { className: 'info' }, el('strong', { textContent: item.name }), el('small', {
        textContent: ring && !mine ? t('Dzwoni') : here.length ? t('Rozmowa trwa') : t('Dzwonię…'),
      })),
      ...(mine
        ? [button(mine.muted ? 'mic-off' : 'mic', mine.muted ? t('Włącz mikrofon') : t('Wycisz mikrofon'), '', toggleMute), button('phone-off', t('Rozłącz'), 'hang-up', leave)]
        : [button('phone', t('Odbierz'), 'primary', () => join(ring.chat)), button('phone-off', t('Odrzuć'), 'hang-up', decline)]));
  }

  setInterval(() => {
    if (!mine) return;
    for (const head of $('voice').querySelectorAll('[data-id]')) head.classList.toggle('talks', Direct.loudness(head.dataset.id) > LOUD);
  }, 200);

  return {
    join, leave, message, refresh, inCall,
    current: () => mine?.chat ?? null,
    /** Nowe połączenie nie wie jeszcze, że gracz jest na kanale. */
    greet: (id) => { if (mine) tell(id); },
    reset: () => { stopRing(); leave(); present.clear(); declined.clear(); render(); },
  };
})();
