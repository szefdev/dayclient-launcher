'use strict';
/**
 * Znajomi, czat i grupy oraz znajomi stojący w lobby. Korzysta z funkcji z app.js.
 * Wszystko leży na komputerach graczy: lista znajomych, grupy, historia i niedostarczone wiadomości.
 * Launchery łączą się bezpośrednio (direct.js). Grupą zarządza launcher założyciela i on łączy ze sobą jej członków.
 */
const NOBODY = { me: null, friends: [], groups: [] };
const KEEP = 500; // tyle ostatnich wiadomości zostaje w każdej rozmowie
const SHOW = 100;
const MAX_TEXT = 500;
const MESSAGES_PER_MINUTE = 600;
const MAX_MEMBERS = 16;
const MAX_GROUPS = 30; // od jednego założyciela
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PLAYER = /^[0-9a-f]{32}$/;
const SKIN = /^https:\/\/textures\.minecraft\.net\/texture\/[0-9a-f]+$/;

let social = NOBODY;
let talk = null; // otwarta rozmowa: { chat, shown }
let store = null; // zapis wybranego konta: { account, friends, groups, joined, left, chats }
const received = new Map(); // id gracza → licznik wiadomości z ostatniej minuty
const presence = new Map(); // id połączonego gracza → { status, pose }
const inside = new Map(); // moja grupa → osoby, które do niej dołączyły i są połączone
const attempts = new Map(); // id osoby z grupy → ile razy z rzędu nie udało się z nią połączyć
let started; // konto, dla którego działają połączenia
let shared = ''; // stan, który znają już połączeni znajomi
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
const statusText = (status) => ({ offline: t('Niepołączony'), launcher: t('W launcherze'), game: t('W grze') })[status];
const find = (chat) => talks().find((x) => x.chat === chat);
const people = (item) => item.members ?? [item];
const others = (item) => people(item).filter((p) => p.id !== social.me);

// --- Historia ---
const talkLog = (chat) => store?.chats[chat] ?? { messages: [], unread: 0 };
const isJoined = (group) => group.owner === social.me || Boolean(store?.joined[group.chat]);

/** Zapisy idą po kolei, a zmiany z czasu trwania zapisu trafiają do następnego. */
function saveStore(target = store) {
  target.next ??= (target.saving ?? Promise.resolve()).then(() => {
    target.next = null;
    const { friends, groups, joined, left, chats } = target;
    target.saving = api.historySave(target.account, { friends, groups, joined, left, chats });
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

/** Lista z zapisu uzupełniona o to, kto jest teraz połączony. */
function refreshSocial() {
  if (!store) {
    social = NOBODY;
    return;
  }
  const live = (p) => ({
    ...p, ...Direct.person(p.id), status: Direct.connected(p.id) ? presence.get(p.id)?.status ?? 'launcher' : 'offline', pose: presence.get(p.id)?.pose ?? 'stand',
  });
  social = {
    me: store.account,
    friends: store.friends.map((f) => ({ ...live(f), chat: [store.account, f.id].sort().join('-') })),
    groups: store.groups.map((g) => ({ ...g, members: g.members.map(live) })),
  };
}

function changedStore() {
  refreshSocial();
  if (talk && !find(talk.chat)) closeTalk();
  Voice.refresh();
  renderFriends();
  return saveStore();
}

/** Mówi połączonym osobom, w jakiej pozie stoi gracz i czy jest w grze. */
function shareMe(only) {
  const status = { type: 'me', status: state.phase === 'running' ? 'game' : 'launcher', pose: checked('pose') };
  if (!only && shared === JSON.stringify(status)) return;
  shared = JSON.stringify(status);
  for (const { id } of only ? [{ id: only }] : Direct.people()) Direct.send(id, status);
}

function opened(person, byCode) {
  attempts.delete(person.id);
  const { id, name, skin } = person;
  const friend = store.friends.find((f) => f.id === id);
  if (friend) Object.assign(friend, { name, skin });
  else if (byCode) store.friends.push({ id, name, skin });
  refreshSocial();
  shareMe(id);
  sendGroups(id);
  deliver(id);
  Voice.greet(id);
  changedStore();
  if (!byCode) return;
  if ($('link').open) $('link').close();
  toast(t('Połączono: {name}', { name }));
  if (document.body.dataset.page === 'friends') openTalk(social.friends.find((f) => f.id === id).chat);
}

function closed(id) {
  presence.delete(id);
  for (const ids of inside.values()) ids.delete(id);
  retry(id);
}

// --- Łączenie grup ---
/** Osoba dostaje pełną listę moich grup, w których jest. Czego na niej nie ma, to znika. */
function sendGroups(id) {
  const list = store.groups.filter((g) => g.owner === store.account && g.members.some((m) => m.id === id));
  Direct.send(id, { type: 'groups', list: list.map(({ chat, name, members }) => ({ chat, name, members })) });
}

const cleanText = (text, max) => String(text ?? '').replace(/[^\P{C}\n\u200d]/gu, '').trim().slice(0, max);

function receiveGroups(from, list) {
  if (!Array.isArray(list)) return;
  const mine = store.account;
  const valid = list.slice(0, MAX_GROUPS).filter((g) => UUID.test(g?.chat) && Array.isArray(g.members) && g.members.length <= MAX_MEMBERS
    && g.members.every((m) => PLAYER.test(m?.id) && /^\w{1,16}$/.test(m.name)) && [mine, from].every((id) => g.members.some((m) => m.id === id))
    && !store.groups.some((old) => old.chat === g.chat && old.owner !== from))
    .map((g) => ({
      chat: g.chat, owner: from, name: cleanText(g.name, 32).replaceAll('\n', ' ') || '?',
      members: g.members.map(({ id, name, skin }) => ({ id, name, skin: SKIN.test(skin) ? skin : null })),
    }));
  const before = store.groups.filter((g) => g.owner === from);
  for (const g of valid) if (store.left[g.chat]) Direct.send(from, { type: 'leave', chat: g.chat });
  const kept = valid.filter((g) => !store.left[g.chat]);
  for (const old of before) if (!kept.some((g) => g.chat === old.chat)) forgetTalk(old.chat);
  store.groups = [...store.groups.filter((g) => g.owner !== from), ...kept];
  for (const g of kept) {
    if (store.joined[g.chat]) Direct.send(from, { type: 'join', chat: g.chat });
    else if (!before.some((old) => old.chat === g.chat)) toast(t('Nowa grupa: {name}', { name: g.name }));
  }
  changedStore();
  forgetGone();
  closeStrangers();
}

function forgetTalk(chat) {
  delete store.chats[chat];
  delete store.joined[chat];
}

/** Zostają połączenia ze znajomymi i z osobami ze wspólnych grup. */
function closeStrangers() {
  const near = new Set([...social.friends, ...social.groups.flatMap((g) => g.members)].map((p) => p.id));
  for (const { id } of Direct.people()) if (!near.has(id)) Direct.close(id);
}

/** Obsługuje założyciel: łączy nową osobę z tymi, które już są. Dzwoni ta z mniejszym id. */
function memberJoined(group, id) {
  if (!inside.has(group.chat)) inside.set(group.chat, new Set());
  const here = inside.get(group.chat);
  for (const other of here) {
    if (other === id) continue;
    const [caller, called] = [id, other].sort();
    Direct.send(caller, { type: 'meet', chat: group.chat, id: called });
  }
  here.add(id);
}

const relay = (group, to) => (data) => Direct.send(group.owner, { type: 'relay', chat: group.chat, to, data });

/** Zerwane połączenie z osobą z grupy wraca samo, dopóki działa połączenie z założycielem. */
function retry(id) {
  const account = store?.account;
  const count = (attempts.get(id) ?? 0) + 1;
  attempts.set(id, count);
  if (!account || account > id || count > 3) return;
  setTimeout(() => {
    const group = store?.account === account && social.groups.find((g) => isJoined(g) && Direct.connected(g.owner) && g.members.some((m) => m.id === id));
    if (group) Direct.call(id, relay(group, id)).catch((e) => console.error(e));
  }, 5000);
}

/** Wiadomości, które układają grupy. Zwraca true, gdy to była jedna z nich. */
function groupMessage(from, message) {
  if (message.type === 'groups') {
    receiveGroups(from, message.list);
    return true;
  }
  const group = store.groups.find((g) => g.chat === message.chat && g.members.some((m) => m.id === from));
  const own = group?.owner === store.account;
  const isMember = (id) => id !== store.account && group.members.some((m) => m.id === id);
  switch (message.type) {
    case 'join':
      if (own) memberJoined(group, from);
      return true;
    case 'leave':
      if (own) removeMembers(group, [from]);
      return true;
    case 'meet':
      if (group?.owner === from && isJoined(group) && isMember(message.id) && store.account < message.id) {
        attempts.delete(message.id);
        Direct.call(message.id, relay(group, message.id)).catch((e) => console.error(e));
      }
      return true;
    case 'relay':
      if (own && isMember(message.to) && inside.get(group.chat)?.has(from) && inside.get(group.chat).has(message.to)) {
        Direct.send(message.to, { type: 'relayed', chat: group.chat, from, data: message.data });
      }
      return true;
    case 'relayed':
      if (group?.owner === from && isJoined(group) && isMember(message.from) && typeof message.data === 'string') {
        Direct.relayed(message.from, message.data, relay(group, message.from)).catch((e) => console.error(e));
      }
      return true;
    default:
      return false;
  }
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

/** Nie czeka już na osoby, które wyszły z grupy. */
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
  if (message.type === 'me') {
    presence.set(from, { status: message.status === 'game' ? 'game' : 'launcher', pose: String(message.pose) });
    refreshSocial();
    renderFriends();
    return;
  }
  if (groupMessage(from, message)) return;
  const item = find(message.chat);
  const author = item && others(item).find((p) => p.id === from);
  if (message.type === 'got') {
    const sent = item && talkLog(item.chat).messages.find((m) => m.id === message.id && m.user === target.account);
    if (!sent?.wait?.includes(from)) return;
    sent.wait = sent.wait.filter((id) => id !== from);
    saveStore(target);
    if (talk?.chat === item.chat) renderMessages();
    return;
  }
  // Rozmowy spoza listy nie potwierdzamy. Wiadomość wróci przy następnym połączeniu.
  if (message.type !== 'message' || !author || typeof message.text !== 'string' || !UUID.test(message.id)) return;
  const text = cleanText(message.text, MAX_TEXT);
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

/** Po zmianie konta zaczyna od jego zapisu. Połączenia poprzedniego konta się zamykają. */
async function accountChanged() {
  const account = canTalk() ? accounts.activeId : null;
  if (started === account) return;
  started = account;
  Voice.reset();
  store = null;
  Direct.start(account);
  presence.clear();
  inside.clear();
  attempts.clear();
  if ($('link').open) $('link').close();
  closeTalk();
  refreshSocial();
  renderFriends();
  if (!account) return;
  const saved = await api.historyLoad(account);
  if (started !== account) return;
  store = { friends: [], groups: [], joined: {}, left: {}, chats: {}, ...saved, account };
  refreshSocial();
  renderFriends();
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
      else openLink();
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
  document.querySelector('nav [data-page=friends]').classList.toggle('unread', unread + social.groups.filter((g) => !isJoined(g)).length > 0);
  $('link-open').hidden = !store;
  if (!changed('friends', social, talk?.chat, talks().map((x) => [talkLog(x.chat).unread, x.members && isJoined(x)]), Voice.current(), canTalk())) return;

  const open = (item, detail) => person(item, {
    detail, badge: talkLog(item.chat).unread, current: talk?.chat === item.chat, onclick: () => act(null, () => openTalk(item.chat)),
  });
  const order = { game: 0, launcher: 0, offline: 1 };
  const newGroup = el('button', { className: 'icon', title: t('Nowa grupa'), ariaLabel: t('Nowa grupa') }, icon('plus'));
  newGroup.onclick = () => editGroup(null);
  const sections = [
    [t('Grupy'), social.groups.map((group) => open(group, isJoined(group) ? t('Osoby: {count}', { count: group.members.length }) : t('Zaproszenie do grupy'))), newGroup],
    [t('Znajomi'), [...social.friends].sort((a, b) => order[a.status] - order[b.status]).map((f) => open(f, statusText(f.status)))],
  ];
  const scroll = $('friends-list').scrollTop;
  $('friends-list').replaceChildren(...(store ? sections : []).filter(([, rows, extra]) => rows.length || extra)
    .map(([title, rows, extra]) => el('section', {}, el('header', {}, el('h3', { textContent: title }), extra), el('ul', {}, ...rows))));
  $('friends-list').scrollTop = scroll;

  $('talk').hidden = !talk;
  $('talk-empty').hidden = Boolean(talk);
  $('talk-empty').textContent = !canTalk() ? t('Zaloguj się w lobby, żeby zobaczyć znajomych.')
    : !store ? t('Wczytuję…')
      : social.friends.length ? t('Wybierz znajomego albo grupę, żeby napisać.')
        : t('Połącz się z pierwszym znajomym. Musi mieć otwarty DayClient Launcher.');
  if (talk) renderTalkHeader();
}

async function removeFriend(user) {
  if (!await confirmRemove(t('Usunąć ze znajomych razem z historią czatu?'), user.name)) return;
  store.friends = store.friends.filter((f) => f.id !== user.id);
  forgetTalk(user.chat);
  await changedStore();
  closeStrangers();
}

// --- Kody ---
function openLink() {
  $('link-code').value = '';
  $('link-status').textContent = '';
  if (!$('link').open) $('link').showModal();
}

async function copyInvite() {
  await api.copyText(await Direct.invite());
  $('link-status').textContent = t('Kod jest skopiowany. Wyślij go znajomemu, a potem wklej tu kod, który odeśle. Nie zamykaj launchera.');
}

async function pasteCode() {
  const answer = await Direct.accept($('link-code').value);
  $('link-code').value = '';
  if (answer) await api.copyText(answer);
  $('link-status').textContent = answer
    ? t('Kod odpowiedzi jest skopiowany. Odeślij go znajomemu. Połączycie się, gdy go wklei. Nie zamykaj launchera.')
    : t('Łączę…');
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

function renderTalkHeader() {
  const item = find(talk.chat);
  if (!item) return;
  $('talk-name').textContent = item.name;
  $('talk-detail').textContent = item.members ? item.members.map((m) => m.name).join(', ') : statusText(item.status);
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
  const current = () => find(item.chat);
  const phone = button('phone', reachable ? t('Zadzwoń') : t('Nikt nie jest teraz połączony'), () => Voice.join(item.chat));
  phone.disabled = !reachable || Voice.current() === item.chat;
  const link = !item.members && !reachable && button('link', t('Połącz kodem'), async () => openLink());
  $('talk-actions').replaceChildren(...(link ? [link] : joined ? [phone] : []), ...(item.members
    ? [item.owner === social.me && button('user-plus', t('Osoby w grupie'), async () => editGroup(current())), button('log-out', item.owner === social.me ? t('Usuń grupę') : t('Wyjdź z grupy'), () => leaveGroup(current()))].filter(Boolean)
    : [button('user-minus', t('Usuń ze znajomych'), () => removeFriend(item))]));
}

function renderMessages(toEnd = false) {
  const box = $('talk-messages');
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const item = find(talk.chat);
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
  const item = find(talk?.chat);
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

/** Założyciel rozsyła nową listę także osobom, których już na niej nie ma. */
function shareGroup(...groups) {
  for (const id of new Set(groups.flatMap((g) => g.members.map((m) => m.id)))) sendGroups(id);
}

function saveGroup(old, name, ids) {
  const known = new Map([...social.friends, ...(old?.members ?? [])].map((p) => [p.id, p]));
  const members = [{ ...active(), id: store.account }, ...ids.map((id) => known.get(id))].map(({ id, name: nick, skin }) => ({ id, name: nick, skin }));
  if (members.length > MAX_MEMBERS) throw new Error(t('W grupie może być najwyżej {count} osób.', { count: MAX_MEMBERS }));
  if (!old && store.groups.filter((g) => g.owner === store.account).length >= MAX_GROUPS) throw new Error(t('Masz już za dużo grup.'));
  const group = { chat: old?.chat ?? crypto.randomUUID(), name, owner: store.account, members };
  store.groups = [...store.groups.filter((g) => g.chat !== group.chat), group];
  for (const id of inside.get(group.chat) ?? []) if (!ids.includes(id)) inside.get(group.chat).delete(id);
  changedStore();
  forgetGone();
  shareGroup(group, old ?? group);
  closeStrangers();
  return group.chat;
}

const removeMembers = (group, gone) => saveGroup(group, group.name, group.members.map((m) => m.id).filter((id) => id !== store.account && !gone.includes(id)));

async function leaveGroup(group) {
  const own = group.owner === store.account;
  if (!await confirmRemove(own ? t('Usunąć tę grupę u wszystkich?') : t('Wyjść z tej grupy?'), group.name, own ? t('Usuń') : t('Wyjdź'))) return;
  store.groups = store.groups.filter((g) => g.chat !== group.chat);
  forgetTalk(group.chat);
  inside.delete(group.chat);
  if (own) shareGroup(group);
  else {
    store.left[group.chat] = true;
    Direct.send(group.owner, { type: 'leave', chat: group.chat });
  }
  await changedStore();
  closeStrangers();
}

// --- Start ---
function openFriends() {
  renderFriends();
  markRead();
}

function startFriends() {
  $('link-open').onclick = openLink;
  $('link-close').onclick = () => $('link').close();
  // Błąd pokazuje się w oknie, bo powiadomienie byłoby pod nim.
  const attempt = (fn) => () => fn().catch((e) => { $('link-status').textContent = e.message; });
  $('link-copy').onclick = () => act($('link-copy'), attempt(copyInvite));
  $('link-form').onsubmit = (e) => {
    e.preventDefault();
    act(e.submitter, attempt(pasteCode));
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
    const group = find(talk.chat);
    Direct.send(group.owner, { type: 'join', chat: group.chat });
    await changedStore();
    $('talk-text').focus();
  });

  $('group-cancel').onclick = () => $('group').close();
  $('group-form').onsubmit = (e) => {
    e.preventDefault();
    act(e.submitter, async () => {
      const ids = [...$('group-people').querySelectorAll('input:checked')].map((input) => input.value);
      const chat = saveGroup(editedGroup && find(editedGroup.chat), $('group-name').value.trim(), ids);
      $('group').close();
      await openTalk(chat);
    });
  };

  Stage.onLayout(placeLobbyNames);
  Direct.setHandlers({
    open: opened,
    close: closed,
    message: (from, message) => { receive(from, message).catch((e) => console.error(e)); },
    change: () => { refreshSocial(); Voice.refresh(); renderFriends(); },
    failed: (problem, member) => {
      if (member) retry(member);
      else if ($('link').open) $('link-status').textContent = problem;
      else toast(problem);
    },
  });
  setInterval(shareMe, 3000);
  addEventListener('focus', markRead);
  accountChanged();
}
