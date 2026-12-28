'use strict';
/** Znajomi, czat i grupy oraz znajomi stojący w lobby. Korzysta z funkcji z app.js. */
const NOBODY = { friends: [], groups: [], incoming: [], outgoing: [], blocked: [] };
const POLL = { open: 3000, quiet: 12_000, game: 30_000, broken: 60_000 };

let social = NOBODY;
let socialProblem = ''; // dlaczego lista się nie wczytuje
let socialLoaded = false;
let pollTimer;
let pollId = 0;
let talk = null; // otwarta rozmowa: { chat, messages, more }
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

// --- Odświeżanie ---
function schedulePoll() {
  clearTimeout(pollTimer);
  const open = document.body.dataset.page === 'friends' && !document.hidden;
  const wait = socialProblem ? POLL.broken : state.phase === 'running' ? POLL.game : open ? POLL.open : POLL.quiet;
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
    renderFriends();
    return;
  }
  try {
    const next = await api.friendsSync();
    if (id !== pollId || next.me !== account) return;
    if (socialLoaded) announce(next);
    social = next;
    socialProblem = '';
    socialLoaded = true;
  } catch (e) {
    if (id !== pollId) return;
    socialProblem = e.message;
  }
  renderFriends();
  schedulePoll();
  await refreshTalk().catch(() => {});
}

/** Powiadamia o nowych wiadomościach i zaproszeniach, których gracz jeszcze nie widzi. */
function announce(next) {
  const before = new Map(talks().map((x) => [x.chat, x.last]));
  const fresh = [...next.friends, ...next.groups].find((x) => x.unread && x.last > (before.get(x.chat) ?? 0) && !isReading(x.chat));
  const invite = next.incoming.find((user) => !social.incoming.some((old) => old.id === user.id));
  if (fresh) toast(t('Nowa wiadomość: {name}', { name: fresh.name }));
  else if (invite) toast(t('{name} zaprasza Cię do znajomych', { name: invite.name }));
}

const isReading = (chat) => talk?.chat === chat && document.body.dataset.page === 'friends' && document.hasFocus();

function accountChanged() {
  if (social.me === accounts.activeId) return;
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
  const unread = talks().reduce((sum, x) => sum + (isReading(x.chat) ? 0 : x.unread), 0);
  document.querySelector('nav [data-page=friends]').classList.toggle('unread', unread + social.incoming.length > 0);
  $('friend-add').hidden = !socialLoaded;
  if (!changed('friends', social, talk?.chat, talk && isReading(talk.chat), socialProblem, socialLoaded, canTalk())) return;

  const open = (item, detail) => person(item, {
    detail, badge: isReading(item.chat) ? 0 : item.unread, current: talk?.chat === item.chat, onclick: () => act(null, () => openTalk(item.chat)),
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
    [t('Grupy'), social.groups.map((group) => open(group, t('Osoby: {count}', { count: group.members.length }))), newGroup],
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
    talk = { chat, messages: [], more: false };
    $('talk-messages').replaceChildren();
    $('talk-text').value = '';
  }
  renderFriends();
  $('talk-text').focus();
  await refreshTalk();
}

/** Dociąga nowe wiadomości otwartej rozmowy i oznacza je jako przeczytane. */
async function refreshTalk() {
  const current = talk;
  if (!current) return;
  const item = talks().find((x) => x.chat === current.chat);
  if (!item) {
    if (!socialLoaded || socialProblem) return;
    closeTalk();
    renderFriends();
    return;
  }
  const known = current.messages.at(-1)?.id ?? 0;
  if (item.last > known || !current.loaded) {
    // Po długiej przerwie luka jest większa niż strona, więc rozmowa wczytuje się od końca.
    let page = await api.friendsRun('messages', { chat: current.chat, after: known });
    if (talk !== current) return;
    if (page.more && known) current.messages = [];
    if (page.more || !current.loaded) current.more = page.more;
    current.loaded = true;
    addMessages(current, page.messages);
    renderMessages(true);
  }
  const last = current.messages.at(-1)?.id ?? 0;
  if (item.unread && isReading(current.chat)) {
    await api.friendsRun('read', { chat: current.chat, last });
    item.unread = 0;
    renderFriends();
  }
}

/** Dwa odświeżenia naraz mogą przynieść tę samą wiadomość. */
function addMessages(current, list) {
  const all = new Map([...current.messages, ...list].map((m) => [m.id, m]));
  current.messages = [...all.values()].sort((a, b) => a.id - b.id);
}

function renderTalkHeader() {
  const item = talks().find((x) => x.chat === talk.chat);
  if (!item) return;
  $('talk-name').textContent = item.name;
  $('talk-detail').textContent = item.members ? item.members.map((m) => m.name).join(', ') : statusText(item.status);
  const button = (name, title, fn) => {
    const node = el('button', { className: 'icon', title, ariaLabel: title }, icon(name));
    node.onclick = () => act(node, fn);
    return node;
  };
  if (!changed('talk', item.chat, item.owner)) return;
  const current = () => talks().find((x) => x.chat === item.chat);
  $('talk-actions').replaceChildren(...(item.members
    ? [item.owner === social.me && button('user-plus', t('Osoby w grupie'), async () => editGroup(current())), button('log-out', t('Wyjdź z grupy'), () => leaveGroup(current()))].filter(Boolean)
    : [button('user-minus', t('Usuń ze znajomych'), () => removeFriend(item)), button('ban', t('Zablokuj'), () => blockUser(item))]));
}

function renderMessages(toEnd) {
  const box = $('talk-messages');
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const fromEnd = box.scrollHeight - box.scrollTop;
  const time = (m) => new Date(m.created * 1000).toLocaleString(LOCALE, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const rows = talk.messages.map((m, i) => {
    const before = talk.messages[i - 1];
    const same = before?.user === m.user && m.created - before.created < 300;
    return el('div', { className: `message${m.user === social.me ? ' mine' : ''}${same ? ' same' : ''}` },
      !same && el('div', { className: 'by' }, playerHead(m.skin), el('strong', { textContent: m.name }), el('time', { textContent: time(m) })),
      el('p', { textContent: m.text, title: time(m) }));
  });
  if (talk.more) {
    const older = el('button', { textContent: t('Starsze wiadomości') });
    older.onclick = () => act(older, loadOlder);
    rows.unshift(older);
  }
  if (!talk.messages.length) rows.push(el('p', { className: 'empty', textContent: t('Nie ma jeszcze wiadomości. Napisz pierwszą.') }));
  box.replaceChildren(...rows);
  box.scrollTop = toEnd && (atEnd || fromEnd <= box.clientHeight) ? box.scrollHeight : toEnd ? box.scrollTop : box.scrollHeight - fromEnd;
}

async function loadOlder() {
  const current = talk;
  const page = await api.friendsRun('messages', { chat: current.chat, before: current.messages[0].id });
  if (talk !== current) return;
  current.more = page.more;
  addMessages(current, page.messages);
  renderMessages(false);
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
    const current = talk;
    if (!text || !current) return;
    act(e.submitter, async () => {
      await api.friendsRun('send', { chat: current.chat, text });
      if (talk === current && $('talk-text').value.trim() === text) $('talk-text').value = '';
      await syncFriends();
      if (talk === current) $('talk-messages').scrollTop = $('talk-messages').scrollHeight;
    }).then(() => $('talk-text').focus());
  };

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
  addEventListener('focus', syncFriends);
  syncFriends();
}
