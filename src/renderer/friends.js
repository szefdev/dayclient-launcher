'use strict';
/**
 * Znajomi, czat i grupy oraz znajomi stojący w lobby. Korzysta z funkcji z app.js.
 * Wiadomości idą bezpośrednio (direct.js), a historia i niedostarczone wiadomości leżą na komputerze gracza.
 */
const NOBODY = { friends: [], groups: [], incoming: [], outgoing: [], blocked: [] };
const POLL = { open: 3000, quiet: 12_000, game: 30_000, broken: 60_000 };
const KEEP = 500; // tyle ostatnich wiadomości zostaje w każdej rozmowie
const SHOW = 100;
const MAX_TEXT = 500;
const MESSAGES_PER_MINUTE = 600;

let social = NOBODY;
let socialProblem = ''; // dlaczego lista się nie wczytuje
let socialLoaded = false;
let pollTimer;
let pollId = 0;
let signals = []; // odebrane dane do połączeń, jeszcze nieużyte
let talk = null; // otwarta rozmowa: { chat, shown }
let store = null; // historia wybranego konta: { account, chats, joined }
const received = new Map(); // id gracza → licznik wiadomości z ostatniej minuty
let lobbyNodes = [];
let drawn = {}; // co jest już narysowane, żeby odświeżanie nie zabierało zaznaczenia

function changed(what, ...values) {
  const key = JSON.stringify(values);
  if (drawn[what] === key) return false;
  drawn[what] = key;
  return true;
}

const canTalk = () => Boolean(active()) && !active().expired;
const talks = () => [...social.friends, ...social.groups];
const statusText = (status) => ({ offline: t('Niedostępny'), launcher: t('W launcherze'), game: t('W grze') })[status];
const people = (item) => item.members ?? [item];
const others = (item) => people(item).filter((p) => p.id !== social.me && !social.blocked.some((b) => b.id === p.id));

// --- Historia ---
const talkLog = (chat) => store?.chats[chat] ?? { messages: [], unread: 0 };
const isJoined = (group) => group.owner === social.me || Boolean(store?.joined[group.chat]);

async function openStore(account) {
  if (store?.account === account) return;
  const saved = await api.historyLoad(account);
  if (store?.account !== account) store = { account, chats: saved?.chats ?? {}, joined: saved?.joined ?? {} };
}

/** Zapisy idą po kolei, a zmiany z czasu trwania zapisu trafiają do następnego. */
function saveStore(target = store) {
  target.next ??= (target.saving ?? Promise.resolve()).then(() => {
    target.next = null;
    target.saving = api.historySave(target.account, { chats: target.chats, joined: target.joined });
    return target.saving;
  }, () => {
    target.next = null;
    target.saving = null;
    return saveStore(target);
  });
  return target.next;
}

function addMessage(chat, message) {
  const entry = (store.chats[chat] ??= { messages: [], unread: 0 });
  entry.messages = [...entry.messages, message].sort((a, b) => a.created - b.created).slice(-KEEP);
  return entry;
}

// --- Odświeżanie ---
function schedulePoll() {
  clearTimeout(pollTimer);
  const open = (document.body.dataset.page === 'friends' && !document.hidden) || Direct.busy();
  const wait = socialProblem ? POLL.broken : state.phase === 'running' && !Direct.busy() ? POLL.game : open ? POLL.open : POLL.quiet;
  pollTimer = setTimeout(syncFriends, wait);
}

async function syncFriends() {
  const id = ++pollId;
  clearTimeout(pollTimer);
  const account = accounts.activeId;
  if (!canTalk()) {
    social = NOBODY;
    socialProblem = '';
    socialLoaded = false;
    Voice.reset();
    Direct.update(null, []);
    renderFriends();
    return;
  }
  try {
    await openStore(account);
    const next = await api.friendsSync();
    if (next.me !== accounts.activeId) return;
    // Serwer oddaje te dane tylko raz, więc liczą się także z odpowiedzi, którą wyprzedziła nowsza.
    signals.push(...next.signals);
    if (id !== pollId) return;
    if (socialLoaded) announce(next);
    social = next;
    socialProblem = '';
    socialLoaded = true;
  } catch (e) {
    if (id !== pollId) return;
    socialProblem = e.message;
  }
  if (socialLoaded) {
    connect();
    for (const { from, data } of signals.splice(0)) Direct.signal(from, data).catch((e) => console.error(e));
  }
  if (talk && socialLoaded && !talks().some((x) => x.chat === talk.chat)) closeTalk();
  renderFriends();
  schedulePoll();
}

/** Łączy się ze znajomymi i z osobami z grup, do których gracz sam dołączył. */
function connect() {
  const reach = new Map(social.friends.map((f) => [f.id, f]));
  for (const group of social.groups.filter(isJoined)) for (const member of others(group)) reach.set(member.id, member);
  Direct.update(social.me, [...reach.values()].map((p) => ({ id: p.id, online: p.status !== 'offline' })));
  forgetGone();
  Voice.refresh();
  for (const { id } of reach.values()) deliver(id);
}

/** Powiadamia o nowych zaproszeniach i grupach. */
function announce(next) {
  const invite = next.incoming.find((user) => !social.incoming.some((old) => old.id === user.id));
  const group = next.groups.find((g) => g.owner !== next.me && !social.groups.some((old) => old.chat === g.chat));
  if (invite) toast(t('{name} zaprasza Cię do znajomych', { name: invite.name }));
  else if (group) toast(t('Nowa grupa: {name}', { name: group.name }));
}

// --- Dostarczanie ---
/** Wysyła wszystko, co czeka na tę osobę. Wiadomość czeka, aż druga strona potwierdzi, że ją zapisała. */
function deliver(id) {
  if (!store || !Direct.connected(id)) return;
  for (const item of talks()) {
    if (!others(item).some((p) => p.id === id)) continue;
    for (const { id: message, text, created, wait } of talkLog(item.chat).messages) {
      if (wait?.includes(id)) Direct.send(id, { type: 'message', chat: item.chat, id: message, text, created });
    }
  }
}

/** Nie czeka już na osoby, które wyszły z grupy albo są zablokowane. */
function forgetGone() {
  let gone = false;
  for (const item of talks()) {
    const here = new Set(others(item).map((p) => p.id));
    for (const message of talkLog(item.chat).messages) {
      if (!message.wait?.some((id) => !here.has(id))) continue;
      message.wait = message.wait.filter((id) => here.has(id));
      gone = true;
    }
  }
  if (gone) saveStore();
}

function tooMany(from) {
  const minute = Math.floor(Date.now() / 60_000);
  const count = received.get(from)?.minute === minute ? received.get(from).count + 1 : 1;
  received.set(from, { minute, count });
  return count > MESSAGES_PER_MINUTE;
}

async function receive(from, message) {
  const target = store;
  if (!target || tooMany(from)) return;
  if (message.type === 'voice' || message.type === 'voice-no') {
    Voice.message(from, message);
    return;
  }
  const item = talks().find((x) => x.chat === message.chat);
  const author = item && others(item).find((p) => p.id === from);
  if (message.type === 'got') {
    const sent = item && talkLog(item.chat).messages.find((m) => m.id === message.id && m.user === target.account);
    if (!sent?.wait?.includes(from)) return;
    sent.wait = sent.wait.filter((id) => id !== from);
    saveStore(target);
    if (talk?.chat === item.chat) renderMessages();
    return;
  }
  // Rozmowy spoza listy nie potwierdzamy. Wiadomość wróci, gdy lista się odświeży.
  if (message.type !== 'message' || !author || typeof message.text !== 'string' || !/^[0-9a-f-]{36}$/.test(message.id)) return;
  const text = message.text.replace(/[^\P{C}\n\u200d]/gu, '').trim().slice(0, MAX_TEXT);
  if (text && !talkLog(item.chat).messages.some((m) => m.id === message.id && m.user === from)) {
    const created = Math.min(Date.now(), Number(message.created) || Date.now());
    const entry = addMessage(item.chat, { id: message.id, user: from, name: author.name, text, created });
    if (!isReading(item.chat)) {
      entry.unread++;
      toast(t('Nowa wiadomość: {name}', { name: item.name }));
    }
    renderFriends();
    if (talk?.chat === item.chat) renderMessages();
  }
  await saveStore(target);
  Direct.send(from, { type: 'got', chat: item.chat, id: message.id });
}

const isReading = (chat) => talk?.chat === chat && document.body.dataset.page === 'friends' && document.hasFocus();

function accountChanged() {
  if (social.me === accounts.activeId) return;
  Voice.reset();
  Direct.update(null, []);
  signals = [];
  social = NOBODY;
  socialProblem = '';
  socialLoaded = false;
  closeTalk();
  syncFriends();
}

/** Polecenie do serwera, a po nim świeża lista. */
async function run(action, input) {
  const result = await api.friendsRun(action, input);
  await syncFriends();
  return result;
}

// --- Lobby ---
/** Obok gracza stoją dwaj dostępni znajomi, a wolne miejsca zapraszają kolejnych. */
function renderLobby() {
  const beside = social.friends.filter((f) => f.status !== 'offline').slice(0, 2);
  if (!changed('lobby', active()?.skin, checked('pose'), beside)) return;
  Stage.setPeople([{ skin: active()?.skin, pose: checked('pose') }, ...beside]);
  lobbyNodes = [0, 1].map((i) => {
    const friend = beside[i];
    const node = friend
      ? el('button', { className: 'friend' }, el('strong', { textContent: friend.name }), el('small', { textContent: statusText(friend.status) }))
      : el('button', { className: 'free icon', title: t('Dodaj znajomego'), ariaLabel: t('Dodaj znajomego') }, icon('plus'));
    node.onclick = () => {
      showPage('friends');
      if (friend) act(null, () => openTalk(friend.chat));
      else $('friend-name').focus();
    };
    return node;
  });
  $('lobby-friends').replaceChildren(...lobbyNodes);
}

function placeLobbyNames(spots) {
  lobbyNodes.forEach((node, i) => {
    const { head, feet } = spots[i + 1];
    const y = node.classList.contains('free') ? (head.y + feet.y) / 2 : head.y;
    node.style.translate = `calc(${head.x.toFixed(1)}px - 50%) calc(${y.toFixed(1)}px - ${node.classList.contains('free') ? 50 : 100}%)`;
  });
}

// --- Lista ---
function person(user, { detail, badge, current, onclick, actions = [] }) {
  const main = el(onclick ? 'button' : 'div', { className: 'person' },
    user.members ? icon('users') : playerHead(user.skin),
    el('span', {}, el('strong', { textContent: user.name }), detail && el('small', { textContent: detail })),
    badge ? el('b', { className: 'badge', textContent: badge > 99 ? '99+' : badge }) : null);
  if (user.status) main.dataset.status = user.status;
  if (onclick) main.onclick = onclick;
  if (current) main.setAttribute('aria-current', 'true');
  return el('li', {}, main, ...actions.map(([name, title, fn]) => {
    const button = el('button', { className: 'icon', title, ariaLabel: `${title}: ${user.name}` }, icon(name));
    button.onclick = () => act(button, fn);
    return button;
  }));
}

function renderFriends() {
  renderLobby();
  const unread = talks().reduce((sum, x) => sum + talkLog(x.chat).unread, 0);
  document.querySelector('nav [data-page=friends]').classList.toggle('unread', unread + social.incoming.length > 0);
  $('friend-add').hidden = !socialLoaded;
  if (!changed('friends', { ...social, signals: null }, talk?.chat, talks().map((x) => [talkLog(x.chat).unread, linkText(x), x.members && isJoined(x)]), socialProblem, socialLoaded, canTalk())) return;

  const open = (item, detail) => person(item, {
    detail, badge: talkLog(item.chat).unread, current: talk?.chat === item.chat, onclick: () => act(null, () => openTalk(item.chat)),
  });
  const order = { game: 0, launcher: 0, offline: 1 };
  const newGroup = el('button', { className: 'icon', title: t('Nowa grupa'), ariaLabel: t('Nowa grupa') }, icon('plus'));
  newGroup.onclick = () => editGroup(null);
  const sections = [
    [t('Zaproszenia'), social.incoming.map((user) => person(user, { actions: [
      ['check', t('Przyjmij'), () => run('accept', { id: user.id })],
      ['x', t('Odrzuć'), () => run('unfriend', { id: user.id })],
      ['ban', t('Zablokuj'), () => blockUser(user)],
    ] }))],
    [t('Grupy'), social.groups.map((group) => open(group, isJoined(group) ? t('Osoby: {count}', { count: group.members.length }) : t('Zaproszenie do grupy'))), newGroup],
    [t('Znajomi'), [...social.friends].sort((a, b) => order[a.status] - order[b.status]).map((f) => open(f, statusText(f.status)))],
    [t('Wysłane zaproszenia'), social.outgoing.map((user) => person(user, { actions: [['x', t('Cofnij'), () => run('unfriend', { id: user.id })]] }))],
    [t('Zablokowani'), social.blocked.map((user) => person(user, { actions: [['rotate-ccw', t('Odblokuj'), () => run('unblock', { id: user.id })]] }))],
  ];
  const scroll = $('friends-list').scrollTop;
  $('friends-list').replaceChildren(...(socialLoaded ? sections : []).filter(([, rows, extra]) => rows.length || extra)
    .map(([title, rows, extra]) => el('section', {}, el('header', {}, el('h3', { textContent: title }), extra), el('ul', {}, ...rows))));
  $('friends-list').scrollTop = scroll;

  $('talk').hidden = !talk;
  $('talk-empty').hidden = Boolean(talk);
  $('talk-empty').textContent = !canTalk() ? t('Zaloguj się w lobby, żeby zobaczyć znajomych.')
    : socialProblem || (!socialLoaded ? t('Wczytuję…')
      : social.friends.length ? t('Wybierz znajomego albo grupę, żeby napisać.')
        : t('Dodaj pierwszego znajomego po nicku. Musi mieć DayClient Launcher.'));
  if (talk) renderTalkHeader();
}

async function blockUser(user) {
  if (!await confirmRemove(t('Zablokować tego gracza? Nie będzie mógł do Ciebie pisać ani Cię zapraszać.'), user.name, t('Zablokuj'))) return;
  await run('block', { id: user.id });
}

async function removeFriend(user) {
  if (await confirmRemove(t('Usunąć ze znajomych?'), user.name)) await run('unfriend', { id: user.id });
}

// --- Rozmowa ---
function closeTalk() {
  talk = null;
  if ($('group').open) $('group').close();
}

async function openTalk(chat) {
  if (talk?.chat !== chat) {
    talk = { chat, shown: SHOW };
    $('talk-text').value = '';
    $('talk-messages').replaceChildren();
  }
  renderFriends();
  renderMessages(true);
  $('talk-text').focus();
  markRead();
}

function markRead() {
  const entry = talk && store?.chats[talk.chat];
  if (!entry?.unread || !isReading(talk.chat)) return;
  entry.unread = 0;
  saveStore();
  renderFriends();
}

/** Czy da się teraz pisać bezpośrednio do tej osoby. */
function linkText(friend) {
  if (friend.members || friend.status === 'offline' || Direct.connected(friend.id)) return '';
  return Direct.blocked(friend.id) ? t('brak bezpośredniego połączenia') : t('łączę…');
}

function renderTalkHeader() {
  const item = talks().find((x) => x.chat === talk.chat);
  if (!item) return;
  $('talk-name').textContent = item.name;
  $('talk-detail').textContent = item.members ? item.members.map((m) => m.name).join(', ') : [statusText(item.status), linkText(item)].filter(Boolean).join(', ');
  const joined = !item.members || isJoined(item);
  $('talk-join').hidden = joined;
  $('talk-form').hidden = !joined;
  const button = (name, title, fn) => {
    const node = el('button', { className: 'icon', title, ariaLabel: title }, icon(name));
    node.onclick = () => act(node, fn);
    return node;
  };
  const reachable = others(item).some((p) => Direct.connected(p.id));
  if (!changed('talk', item.chat, item.owner, joined, reachable, Voice.current())) return;
  const current = () => talks().find((x) => x.chat === item.chat);
  const phone = button('phone', reachable ? t('Zadzwoń') : t('Nikt nie jest teraz połączony'), () => Voice.join(item.chat));
  phone.disabled = !reachable || Voice.current() === item.chat;
  $('talk-actions').replaceChildren(...(joined ? [phone] : []), ...(item.members
    ? [item.owner === social.me && button('user-plus', t('Osoby w grupie'), async () => editGroup(current())), button('log-out', t('Wyjdź z grupy'), () => leaveGroup(current()))].filter(Boolean)
    : [button('user-minus', t('Usuń ze znajomych'), () => removeFriend(item)), button('ban', t('Zablokuj'), () => blockUser(item))]));
}

function renderMessages(toEnd = false) {
  const box = $('talk-messages');
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const item = talks().find((x) => x.chat === talk.chat);
  const known = new Map([...people(item), { ...active(), id: social.me }].map((p) => [p.id, p]));
  const time = (m) => new Date(m.created).toLocaleString(LOCALE, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const { messages } = talkLog(talk.chat);
  const visible = messages.slice(-talk.shown);
  const rows = visible.map((m, i) => {
    const before = visible[i - 1];
    const same = before?.user === m.user && m.created - before.created < 300_000;
    const waiting = (m.wait ?? []).map((id) => known.get(id)?.name).filter(Boolean);
    return el('div', { className: `message${m.user === social.me ? ' mine' : ''}${same ? ' same' : ''}` },
      !same && el('div', { className: 'by' }, playerHead(known.get(m.user)?.skin), el('strong', { textContent: known.get(m.user)?.name ?? m.name }), el('time', { textContent: time(m) })),
      el('p', { textContent: m.text, title: time(m) }),
      waiting.length > 0 && el('small', { className: 'wait', textContent: t('Czeka na: {names}', { names: waiting.join(', ') }) }));
  });
  if (messages.length > visible.length) {
    const older = el('button', { textContent: t('Starsze wiadomości') });
    older.onclick = () => {
      const fromEnd = box.scrollHeight - box.scrollTop;
      talk.shown += SHOW;
      renderMessages();
      box.scrollTop = box.scrollHeight - fromEnd;
    };
    rows.unshift(older);
  }
  if (!messages.length) rows.push(el('p', { className: 'empty', textContent: t('Nie ma jeszcze wiadomości. Napisz pierwszą.') }));
  const { scrollTop } = box;
  box.replaceChildren(...rows);
  box.scrollTop = toEnd || atEnd ? box.scrollHeight : scrollTop;
}

async function sendMessage(text) {
  const item = talks().find((x) => x.chat === talk?.chat);
  if (!item || !store) return;
  const to = others(item).map((p) => p.id);
  addMessage(item.chat, { id: crypto.randomUUID(), user: social.me, name: active().name, text, created: Date.now(), wait: to });
  renderMessages(true);
  await saveStore();
  to.forEach(deliver);
}

// --- Grupy ---
let editedGroup = null;

/** Bez grupy zakłada nową. Z grupą zmienia nazwę i osoby. */
function editGroup(group) {
  editedGroup = group;
  $('group-title').textContent = group ? t('Osoby w grupie') : t('Nowa grupa');
  $('group-name').value = group?.name ?? '';
  $('group-save').textContent = group ? t('Zapisz') : t('Utwórz');
  const inside = new Set(group?.members.map((m) => m.id));
  const others = (group?.members ?? []).filter((m) => m.id !== social.me && !social.friends.some((f) => f.id === m.id));
  const people = [...others, ...social.friends];
  $('group-people').replaceChildren(...people.map((user) => el('li', {}, el('label', {},
    el('input', { type: 'checkbox', value: user.id, checked: inside.has(user.id) }), playerHead(user.skin), el('span', { textContent: user.name })))));
  if (!people.length) $('group-people').append(el('li', { textContent: t('Najpierw dodaj znajomych.') }));
  if (!$('group').open) $('group').showModal();
}

async function leaveGroup(group) {
  if (await confirmRemove(t('Wyjść z tej grupy?'), group.name, t('Wyjdź'))) await run('groupRemove', { chat: group.chat, id: social.me });
}

// --- Start ---
function openFriends() {
  renderFriends();
  markRead();
  syncFriends();
}

function startFriends() {
  $('friend-add').onsubmit = (e) => {
    e.preventDefault();
    act(e.submitter, async () => {
      const name = $('friend-name').value.trim();
      const { accepted } = await run('invite', { name });
      $('friend-add').reset();
      toast(accepted ? t('{name} jest już Twoim znajomym', { name }) : t('Wysłano zaproszenie do: {name}', { name }));
    });
  };

  $('talk-form').onsubmit = (e) => {
    e.preventDefault();
    const text = $('talk-text').value.trim();
    if (!text) return;
    $('talk-text').value = '';
    act(null, () => sendMessage(text));
  };

  $('talk-join-go').onclick = () => act($('talk-join-go'), async () => {
    store.joined[talk.chat] = true;
    await saveStore();
    connect();
    renderFriends();
    $('talk-text').focus();
  });

  $('group-cancel').onclick = () => $('group').close();
  $('group-form').onsubmit = (e) => {
    e.preventDefault();
    act(e.submitter, async () => {
      const group = editedGroup;
      const name = $('group-name').value.trim();
      const ids = [...$('group-people').querySelectorAll('input:checked')].map((input) => input.value);
      if (!group) {
        const { chat } = await run('groupCreate', { name, ids });
        $('group').close();
        await openTalk(chat);
        return;
      }
      const inside = group.members.map((m) => m.id).filter((id) => id !== social.me);
      try {
        if (name !== group.name) await api.friendsRun('groupRename', { chat: group.chat, name });
        for (const id of inside.filter((x) => !ids.includes(x))) await api.friendsRun('groupRemove', { chat: group.chat, id });
        for (const id of ids.filter((x) => !inside.includes(x))) await api.friendsRun('groupAdd', { chat: group.chat, id });
        $('group').close();
      } finally {
        await syncFriends();
      }
    });
  };

  Stage.onLayout(placeLobbyNames);
  Direct.setHandlers({
    send: (to, data) => api.friendsRun('signal', { to, data: JSON.stringify(data) }),
    open: (id) => { deliver(id); Voice.greet(id); },
    message: (from, message) => { receive(from, message).catch((e) => console.error(e)); },
    change: () => { Voice.refresh(); renderFriends(); },
  });
  addEventListener('focus', () => { markRead(); syncFriends(); });
  syncFriends();
}
