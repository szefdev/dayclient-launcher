'use strict';
const $ = (id) => document.getElementById(id);
const api = window.launcher;

const query = new URLSearchParams(location.search);
setLanguage(query.get('lang'));
document.body.dataset.platform = query.get('platform');
const LOCALE = language === 'en' ? 'en-GB' : 'pl-PL';
document.documentElement.lang = language;
translatePage(document.body);

let info;
let accounts = { activeId: null, list: [] };
const active = () => accounts.list.find((a) => a.id === accounts.activeId);
let state = { phase: 'idle' };
let installed = [];
let resources = [];
let modpack = null;
let kind = 'mod'; // mod | resourcepack | modpack
let hits = [];
let searchId = 0;
let loggingIn = false;
let instances = { selectedId: null, list: [] };
const instance = () => instances.list.find((i) => i.id === instances.selectedId);
const installing = new Set();

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

let toastTimer;
function toast(text, error = false) {
  $('toast').textContent = text;
  $('toast').className = error ? 'error' : '';
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, error ? 9000 : 4000);
}

/** Pierwsza nazwa to wybrany mod, reszta to jego zależności. */
function toastAdded({ added: [mod, ...deps], warnings }) {
  const text = deps.length ? t('Dodano: {mod} (razem z: {others})', { mod, others: deps.join(', ') }) : t('Dodano: {mod}', { mod });
  toast([text, ...warnings].join('. '), warnings.length > 0);
}

/** Podpina akcję: blokuje przycisk na czas pracy i pokazuje błąd. */
async function act(button, fn) {
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

function modIcon(src) {
  const img = el('img', { src: src || 'icon.png', alt: '', loading: 'lazy' });
  img.onerror = () => { img.onerror = null; img.src = 'icon.png'; };
  return img;
}

// --- Graj ---
function renderPlay() {
  const button = $('play');
  const { phase, label, percent } = state;
  const idle = phase === 'idle';
  const known = phase === 'preparing' && percent != null;
  button.disabled = !idle || loggingIn;
  button.classList.toggle('wait', (phase === 'preparing' && !known) || phase === 'starting');
  $('play-fill').style.width = known ? `${percent}%` : '';
  $('play-label').textContent = {
    idle: loggingIn ? t('Logowanie…') : active() ? t('Graj') : t('Zaloguj się i graj'),
    preparing: known ? `${Math.floor(percent)}%` : t('Chwila…'), starting: t('Uruchamiam…'), running: t('Miłej gry!'),
  }[phase];
  $('progress-label').textContent = {
    preparing: label || '', starting: t('Okno Minecrafta zaraz się pojawi'), running: t('Minecraft działa'),
  }[phase] || '';
  for (const id of ['repair', 'dir-change', 'dir-default', 'instance-new']) $(id).disabled = !idle;
  for (const button of $('instances').querySelectorAll('button')) button.disabled = !idle;
  Scene.pause(phase === 'running');
  Stage.pause(phase === 'running');
}

/** Zwraca false, gdy gracz zamknął okno logowania. */
async function login() {
  loggingIn = true;
  renderAccount();
  try {
    return await api.login();
  } finally {
    loggingIn = false;
    renderAccount();
  }
}

/** Głowa gracza wycięta z jego skina: twarz i nakładka z włosami lub czapką. */
function playerHead(skin) {
  const canvas = el('canvas', { width: 8, height: 8 });
  const g = canvas.getContext('2d');
  DEFAULT_HEAD.forEach((row, y) => [...row].forEach((color, x) => {
    g.fillStyle = HEAD_COLORS[color];
    g.fillRect(x, y, 1, 1);
  }));
  if (!skin) return canvas;
  const image = new Image();
  image.onload = () => {
    g.drawImage(image, 8, 8, 8, 8, 0, 0, 8, 8);
    g.drawImage(image, 40, 8, 8, 8, 0, 0, 8, 8);
  };
  image.src = skin;
  return canvas;
}

function renderAccount() {
  const account = active();
  $('account').disabled = loggingIn;
  if (account) $('account').replaceChildren(playerHead(account.skin), el('strong', { textContent: account.name }), icon('chevron-down'));
  else $('account').textContent = t('Zaloguj się');
  $('account').classList.toggle('signed-in', Boolean(account));
  $('account-add').disabled = loggingIn;
  $('account').popoverTargetElement = account ? $('account-menu') : null;
  if (!account) $('account-menu').hidePopover();
  renderLobby();

  $('account-list').replaceChildren(...accounts.list.map((item) => {
    const current = item.id === accounts.activeId;
    const choose = el('button', { className: 'account' },
      playerHead(item.skin),
      el('span', {}, el('strong', { textContent: item.name }), item.expired && el('small', { textContent: t('Zaloguj się ponownie') })),
      current && icon('check'));
    if (current) choose.setAttribute('aria-current', 'true');
    choose.onclick = () => act(null, async () => {
      $('account-menu').hidePopover();
      await chooseAccount(item);
    });
    const out = el('button', { className: 'icon', title: t('Wyloguj'), ariaLabel: t('Wyloguj {name}', { name: item.name }) }, icon('log-out'));
    out.onclick = () => act(out, () => api.logout(item.id));
    return el('li', {}, choose, out);
  }));
  renderPlay();
}

$('account').onclick = () => {
  if (!active()) act(null, login);
};
async function chooseAccount(account) {
  if (account.id !== accounts.activeId) await api.selectAccount(account.id);
  if (account.expired) await login();
}

// --- Lobby ---
/** Wybrane konto stoi z przodu, pozostałe za nim. Więcej kont, niż się mieści, jest w menu pod nickiem. */
const lobbyAccounts = () => (active() ? [active(), ...accounts.list.filter((a) => a.id !== accounts.activeId)] : []).slice(0, Stage.SPOTS);

function renderLobby() {
  const shown = lobbyAccounts();
  const people = shown.length ? shown : [{ id: '', skin: null }];
  Stage.setPeople(people.map(({ id, skin }) => ({ id, skin })));
  const names = shown.slice(1).map((account) => {
    const button = el('button', { title: t('Wybierz to konto'), disabled: loggingIn }, el('span', { textContent: account.name }));
    button.onclick = () => act(null, () => chooseAccount(account));
    return button;
  });
  const add = el('button', { className: 'add icon', title: t('Dodaj konto'), ariaLabel: t('Dodaj konto'), disabled: loggingIn }, icon('plus'));
  add.onclick = () => act(null, login);
  $('people').replaceChildren(...names, ...(shown.length && shown.length < Stage.SPOTS ? [add] : []));
}

Stage.onLayout((people, free) => {
  const put = (node, x, y, up) => { node.style.translate = `calc(${x.toFixed(1)}px - 50%) calc(${y.toFixed(1)}px - ${up}%)`; };
  const nodes = [...$('people').children];
  people.slice(1).forEach(({ head }, i) => { if (nodes[i]) put(nodes[i], head.x, head.y, 100); });
  const add = $('people').querySelector('.add');
  if (add && free) put(add, free.head.x, (free.head.y + free.feet.y) / 2, 50);
});

/** Klik w postać z tyłu wybiera jej konto, a klik w wybraną przechodzi do następnego. */
Stage.onPick((index) => {
  if (loggingIn) return;
  const { list } = accounts;
  if (!active()) act(null, login);
  else if (index > 0) act(null, () => chooseAccount(lobbyAccounts()[index]));
  else if (list.length > 1) act(null, () => chooseAccount(list[(list.indexOf(active()) + 1) % list.length]));
  else $('account-menu').showPopover();
});

$('account-add').onclick = () => {
  $('account-menu').hidePopover();
  act(null, login);
};

function renderUpdate({ phase, version, percent }) {
  $('update').hidden = phase === 'none';
  $('update-install').hidden = !['ready', 'available'].includes(phase);
  $('update-install').textContent = phase === 'available' ? t('Pobierz') : t('Zainstaluj teraz');
  $('update-text').textContent = {
    downloading: t('Pobieram wersję {version} ({percent}%)', { version, percent: Math.floor(percent || 0) }),
    ready: t('Wersja {version} jest gotowa. Zainstaluje się po zamknięciu gry lub launchera.', { version }),
    available: t('Wersja {version} jest już dostępna. Pobierz ją i zainstaluj w miejsce tej.', { version }),
    installing: t('Aktualizuję do wersji {version}. Launcher zaraz uruchomi się ponownie.', { version }),
  }[phase] || '';
}
$('update-install').onclick = () => act($('update-install'), () => api.installUpdate());

$('play').onclick = () => act(null, async () => {
  if (active() && !active().expired || await login()) await api.play();
});

// --- Instancje ---
function setInstances(next) {
  const changed = next.selectedId !== instances.selectedId;
  instances = next;
  const { name, version } = instance();
  $('instance-title').textContent = name;
  $('instance-name').textContent = `Minecraft ${version}`;
  $('mods-instance').textContent = `${name}, Minecraft ${version}`;
  if (changed) {
    hits = [];
    [installed, resources, modpack] = [[], [], null];
  }
  renderInstances();
}

function renderInstances() {
  const idle = state.phase === 'idle';
  $('instances').replaceChildren(...instances.list.map((item) => {
    const current = item.id === instances.selectedId;
    const choose = el('button', { className: current ? '' : 'primary', textContent: current ? t('Wybrana') : t('Wybierz') });
    choose.onclick = () => act(choose, async () => {
      if (!current) setInstances(await api.instancesSelect(item.id));
      showPage('play');
    });
    const edit = el('button', { className: 'icon', title: t('Zmień nazwę'), ariaLabel: t('Zmień nazwę {name}', { name: item.name }) }, icon('pencil'));
    edit.onclick = () => editInstance(item);
    const remove = el('button', { className: 'icon', title: t('Usuń'), ariaLabel: t('Usuń {name}', { name: item.name }) }, icon('trash-2'));
    remove.onclick = () => act(remove, async () => {
      if (!await confirmRemove(t('Przenieść instancję do kosza?'), t('{name} trafi do kosza razem ze światami i modami.', { name: item.name }))) return;
      setInstances(await api.instancesRemove(item.id));
      toast(t('Usunięto: {name}', { name: item.name }));
    });
    const row = el('li', {},
      el('div', { className: 'info' }, el('b', { textContent: item.name }), el('p', { textContent: `Minecraft ${item.version}, ${item.client ? 'DayClient' : 'Fabric'}` })),
      el('div', { className: 'actions' }, ...(item.main ? [] : [edit, remove]), choose));
    for (const button of row.querySelectorAll('button')) button.disabled = !idle;
    return row;
  }));
}

let renaming = null; // instancja, której nazwę zmienia gracz, albo null przy tworzeniu nowej
function editInstance(item) {
  renaming = item;
  $('instance-edit-title').textContent = item ? t('Zmień nazwę instancji') : t('Nowa instancja');
  $('instance-edit-name').value = item?.name ?? '';
  $('instance-version').value = info.versions[0];
  $('instance-version-label').hidden = Boolean(item);
  $('instance-note').hidden = Boolean(item);
  $('instance-save').textContent = item ? t('Zapisz zmiany') : t('Utwórz');
  renderInstanceNote();
  $('instance-edit').showModal();
}

function renderInstanceNote() {
  $('instance-note').textContent = $('instance-version').value === info.versions[0]
    ? t('Uruchomi się z modem DayClient.')
    : t('Uruchomi się z Fabric, bez moda DayClient. Inne mody dodasz w zakładce Mody.');
}

$('instance').onclick = () => showPage('instances');
$('instance-new').onclick = () => editInstance(null);
$('instance-version').onchange = renderInstanceNote;
$('instance-cancel').onclick = () => $('instance-edit').close();
$('instance-form').onsubmit = (e) => {
  e.preventDefault();
  act($('instance-save'), async () => {
    const name = $('instance-edit-name').value;
    setInstances(renaming ? await api.instancesRename(renaming.id, name) : await api.instancesCreate({ name, version: $('instance-version').value }));
    $('instance-edit').close();
  });
};

// --- Skiny ---
let skins = [];

/** Przód albo tył postaci z pliku skina, razem z nakładkami. */
function drawSkin(image, slim, back) {
  const canvas = el('canvas', { width: 16, height: 32 });
  const g = canvas.getContext('2d');
  const arm = slim ? 3 : 4;
  const old = image.naturalHeight < 64;
  const side = (x, y, w, d) => [x + (back ? 2 * d + w : d), y + d];
  const part = (x, y, w, h, [u, v], flip) => {
    g.save();
    if (flip) { g.translate(2 * x + w, 0); g.scale(-1, 1); }
    g.drawImage(image, u, v, w, h, x, y, w, h);
    g.restore();
  };
  // Z przodu prawa strona postaci jest po lewej stronie obrazka, a z tyłu odwrotnie.
  const [armR, armL, legR, legL] = back ? [12, 4 - arm, 8, 4] : [4 - arm, 12, 4, 8];
  const limbs = (layer) => {
    const v = layer ? 32 : 16;
    part(4, 8, 8, 12, side(16, v, 8, 4));
    part(armR, 8, arm, 12, side(40, v, arm, 4));
    part(legR, 20, 4, 12, side(0, v, 4, 4));
    part(armL, 8, arm, 12, old ? side(40, 16, arm, 4) : side(layer ? 48 : 32, 48, arm, 4), old);
    part(legL, 20, 4, 12, old ? side(0, 16, 4, 4) : side(layer ? 0 : 16, 48, 4, 4), old);
  };
  // Stare skiny mają czasem nakładkę na głowę wypełnioną jednym kolorem. Gra jej wtedy nie pokazuje, więc tu też.
  let hat = true;
  if (old) {
    const probe = el('canvas', { width: 32, height: 32 }).getContext('2d');
    probe.drawImage(image, -32, 0);
    hat = probe.getImageData(0, 0, 32, 32).data.some((value, i) => i % 4 === 3 && value < 128);
  }
  limbs(false);
  part(4, 0, 8, 8, side(0, 0, 8, 8));
  if (!old) limbs(true);
  if (hat) part(4, 0, 8, 8, side(32, 0, 8, 8));
  return canvas;
}

const worn = (skin) => Boolean(active()?.skin) && skin.url === active().skin && skin.slim === skin.wornSlim;

function renderSkins(message) {
  const rows = skins.map((skin) => {
    const view = el('div', { className: 'figure' });
    const image = new Image();
    image.onload = () => view.replaceChildren(drawSkin(image, skin.slim, false), drawSkin(image, skin.slim, true));
    image.src = skin.image;
    const on = worn(skin);
    const wear = el('button', { className: on ? '' : 'primary', textContent: on ? t('Nosisz go') : t('Załóż'), disabled: on });
    wear.onclick = () => act(wear, async () => {
      if (!active() || active().expired) { if (!await login()) return; }
      wear.textContent = t('Zakładam…');
      try {
        skins = await api.skinsWear(skin.id);
        toast(t('Skin jest już na koncie {name}. Na serwerze zobaczysz go po ponownym wejściu.', { name: active().name }));
      } finally {
        renderSkins();
      }
    });
    const slim = el('button', { textContent: skin.slim ? t('Wąskie ręce') : t('Szerokie ręce'), title: t('Zmień szerokość rąk') });
    slim.onclick = () => act(slim, async () => { skins = await api.skinsSlim(skin.id, !skin.slim); renderSkins(); });
    const remove = el('button', { className: 'icon', title: t('Usuń'), ariaLabel: t('Usuń {name}', { name: skin.name }), disabled: on }, icon('trash-2'));
    remove.onclick = () => act(remove, async () => {
      if (!await confirmRemove(t('Usunąć ten skin?'), skin.name)) return;
      skins = await api.skinsRemove(skin.id);
      renderSkins();
    });
    return el('li', { className: on ? 'on' : '' }, view, el('b', { textContent: skin.name }), slim, el('div', { className: 'row' }, wear, remove));
  });
  if (!rows.length) rows.push(el('li', { className: 'empty', textContent: message ?? t('Nie masz jeszcze zapisanych skinów. Dodaj plik albo pobierz skin po nicku.') }));
  $('skins').replaceChildren(...rows);
}

async function refreshSkins() {
  if (!skins.length) renderSkins(t('Wczytuję…'));
  try {
    skins = await api.skinsList();
  } finally {
    renderSkins();
  }
}

$('skin-file').onclick = () => act($('skin-file'), async () => { skins = await api.skinsAddFile(); renderSkins(); });
$('skin-form').onsubmit = (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    skins = await api.skinsAddPlayer($('skin-nick').value);
    $('skin-form').reset();
    renderSkins();
  });
};

// --- Mody ---
async function refreshMods() {
  [installed, resources, modpack] = await Promise.all([api.modsList(), api.resourcesList(), api.modpackCurrent()]);
  renderInstalled();
  renderResults();
}

/** Teksty i polecenia zależne od tego, co gracz właśnie przegląda. */
const KINDS = {
  mod: {
    items: () => installed, toggle: (...args) => api.modsToggle(...args), remove: (file) => api.modsRemove(file),
    install: (id) => api.modsInstall(id), update: () => api.modsUpdate(), addFile: () => api.modsAddFile(),
    fileLabel: 'Dodaj plik .jar', folder: 'mods', placeholder: 'Nazwa moda, np. Sodium',
    empty: 'Wymagane mody dodadzą się same przy pierwszym uruchomieniu gry.', current: 'Wszystkie mody są aktualne',
  },
  resourcepack: {
    items: () => resources, toggle: (...args) => api.resourcesToggle(...args), remove: (file) => api.resourcesRemove(file),
    install: (id) => api.resourcesInstall(id), update: () => api.resourcesUpdate(), addFile: () => api.resourcesAddFile(),
    fileLabel: 'Dodaj plik .zip', folder: 'resourcepacks', placeholder: 'Nazwa resource packa, np. Fresh Animations',
    empty: 'Nie masz jeszcze resource packów. Znajdziesz je w zakładce Dodaj z Modrinth.', current: 'Wszystkie resource packi są aktualne',
  },
  modpack: {
    items: () => (modpack ? [modpack] : []), placeholder: 'Nazwa modpacka, np. Fabulously Optimized',
    empty: 'Nie masz jeszcze modpacka. Znajdziesz go w zakładce Dodaj z Modrinth.', current: 'Modpack jest aktualny',
  },
};

function showKind(next) {
  kind = next;
  const { fileLabel, placeholder, folder } = KINDS[kind];
  $('mods-add').hidden = !fileLabel;
  $('mods-add-label').textContent = t(fileLabel);
  $('mods-folder').hidden = !folder;
  $('mods-import').hidden = kind !== 'mod';
  $('query').placeholder = t(placeholder);
  $('query').value = '';
  hits = [];
  renderInstalled();
  if ($('tab-browse').hidden) renderResults();
  else runSearch();
}

function renderInstalled() {
  const rows = KINDS[kind].items().map((mod) => {
    const actions = el('div', { className: 'actions' });
    if (kind === 'modpack') {
      const remove = el('button', { className: 'icon', title: t('Usuń'), ariaLabel: t('Usuń {name}', { name: mod.title }) }, icon('trash-2'));
      remove.onclick = () => act(remove, removeModpack);
      actions.append(remove);
    } else if (mod.required) {
      actions.append(el('span', { className: 'required', textContent: t('Wymagany') }));
    } else {
      const toggle = el('input', { type: 'checkbox', className: 'switch', checked: mod.enabled, ariaLabel: t('Włącz {name}', { name: mod.title }) });
      toggle.onchange = () => act(toggle, async () => {
        try {
          await KINDS[kind].toggle(mod.file, toggle.checked);
        } finally {
          await refreshMods();
        }
      });
      const remove = el('button', { className: 'icon', title: t('Usuń'), ariaLabel: t('Usuń {name}', { name: mod.title }) }, icon('trash-2'));
      remove.onclick = () => act(remove, async () => { await KINDS[kind].remove(mod.file); await refreshMods(); toast(t('Usunięto: {name}', { name: mod.title })); });
      actions.append(toggle, remove);
    }
    const detail = [mod.version, mod.pack ? t('z modpacka') : mod.source === 'manual' && t('dodany ręcznie'), mod.enabled === false && t('wyłączony')].filter(Boolean).join(', ');
    return el('li', { className: mod.enabled === false ? 'off' : '' },
      modIcon(mod.source === 'bundled' ? null : mod.icon),
      el('div', { className: 'info' }, el('b', { textContent: mod.title }), el('p', { textContent: detail })),
      actions);
  });
  if (!rows.length) rows.push(el('li', { className: 'empty', textContent: t(KINDS[kind].empty) }));
  $('mods-count').textContent = KINDS[kind].items().length || '';
  $('mods-update').hidden = kind !== 'mod' && !KINDS[kind].items().length;
  $('installed').replaceChildren(...rows);
}

function renderResults(message) {
  const have = new Set(KINDS[kind].items().map((m) => m.id));
  const type = kind; // instalacja kończy się czasem już po przejściu na inną listę
  const rows = hits.map((hit) => {
    const done = have.has(hit.id);
    const busy = installing.has(hit.id);
    const add = el('button', { textContent: done ? t('Dodany') : busy ? busyText() : t('Dodaj'), disabled: done || busy });
    if (!done) add.className = 'primary';
    add.onclick = () => act(null, async () => {
      if (type === 'modpack' && modpack && !(await confirmModpack({
        title: t('Zamienić modpack?'),
        text: t('{name} zastąpi modpack {old}. Twoje światy, ustawienia i własne mody zostaną.', { name: hit.title, old: modpack.title }),
        go: t('Zamień'),
      }))) return;
      installing.add(hit.id);
      renderResults();
      try {
        if (type === 'modpack') showModpackResult(await api.modpackInstall(hit.id));
        else toastAdded(await KINDS[type].install(hit.id));
      } finally {
        installing.delete(hit.id);
        await refreshMods();
      }
    });
    const page = el('button', { textContent: t('Opis'), title: t('Otwórz na modrinth.com') });
    page.onclick = () => act(null, () => api.openModPage(hit.slug, type));
    return el('li', {},
      modIcon(hit.icon),
      el('div', { className: 'info' },
        el('b', { textContent: hit.title }),
        el('p', { className: 'description', textContent: hit.description }),
        el('p', { className: 'meta', textContent: t('{author}, {count} pobrań', { author: hit.author, count: hit.downloads.toLocaleString(LOCALE) }) })),
      el('div', { className: 'actions' }, add, page));
  });
  if (!rows.length) rows.push(el('li', { className: 'empty', textContent: message ?? t('Brak wyników dla tej wersji Minecrafta.') }));
  $('results').replaceChildren(...rows);
}

async function runSearch(more = false) {
  const id = ++searchId;
  const offset = more ? hits.length : 0;
  if (!more) {
    hits = [];
    renderResults(t('Szukam…'));
  }
  $('more').hidden = true;
  try {
    const result = await api.modsSearch({ type: kind, query: $('query').value.trim(), sort: $('sort').value, offset });
    if (id !== searchId) return;
    hits = hits.concat(result.hits);
    renderResults();
    $('more').hidden = !result.hits.length || hits.length >= result.total;
  } catch (e) {
    if (id !== searchId) return;
    if (more) $('more').hidden = false;
    else renderResults(t('Nie udało się pobrać listy z Modrinth.'));
    toast(e.message, true);
  }
}

$('search').onsubmit = (e) => { e.preventDefault(); runSearch(); };
$('sort').onchange = () => runSearch();
$('more').onclick = () => runSearch(true);
$('mods-folder').onclick = () => act(null, () => api.openFolder(KINDS[kind].folder));
$('mods-add').onclick = () => act($('mods-add'), async () => {
  try {
    const result = await KINDS[kind].addFile();
    if (result.added.length) toastAdded(result);
  } finally {
    await refreshMods();
  }
});

// --- Modpacki ---
/** Podczas instalowania modpacka przycisk pokazuje postęp. */
const busyText = () => (kind === 'modpack' && state.percent != null ? `${Math.floor(state.percent)}%` : t('Dodaję…'));

function confirmModpack({ title, text, go }) {
  $('modpack-title').textContent = title;
  $('modpack-text').textContent = text;
  $('modpack-go').textContent = go;
  $('modpack').returnValue = '';
  $('modpack').showModal();
  return new Promise((resolve) => { $('modpack').onclose = () => resolve($('modpack').returnValue === 'go'); });
}

/** Pominięte mody gracz powinien zobaczyć spokojnie, a nie w znikającym powiadomieniu. */
function showModpackResult({ title, skipped }) {
  if (!skipped.length) return toast(t('Modpack {name} jest gotowy', { name: title }));
  showImport({
    title: t('Modpack {name} jest gotowy', { name: title }),
    text: t('Te mody zostały pominięte, bo gra by się z nimi nie uruchomiła:'),
    rows: skipped.map((mod) => el('li', {}, el('span', {}, el('strong', { textContent: mod.title }), el('small', { textContent: mod.reason })))),
  });
}

async function removeModpack() {
  if (!(await confirmModpack({
    title: t('Usunąć modpack?'),
    text: t('Znikną mody z modpacka {name}. Twoje światy, ustawienia i własne mody zostaną.', { name: modpack.title }),
    go: t('Usuń'),
  }))) return;
  const { title } = await api.modpackRemove();
  await refreshMods();
  toast(t('Usunięto: {name}', { name: title }));
}

// --- Przenoszenie modów z innych launcherów ---
let importDir = null;
let importing = false;

/** Jedno okienko z trzema krokami: instancja, wybór modów, wynik. */
function showImport({ title, text, rows, folder = false, back = false, go = null }) {
  $('import-title').textContent = title;
  $('import-text').textContent = text;
  $('import-list').replaceChildren(...rows);
  $('import-list').scrollTop = 0;
  $('import-folder').hidden = !folder;
  $('import-back').hidden = !back;
  $('import-go').hidden = !go;
  $('import-go').textContent = go || '';
  if (!$('import').open) $('import').showModal();
}

async function chooseInstance() {
  showImport({ title: t('Przenieś mody'), text: t('Szukam innych launcherów…'), rows: [] });
  const instances = await api.importInstances();
  showImport({
    title: t('Przenieś mody'),
    text: instances.length
      ? t('Wybierz instancję. Mody w drugim launcherze zostaną bez zmian.')
      : t('Nie znalazłem modów w innych launcherach. Wskaż folder instancji albo folder z modami.'),
    rows: instances.map((instance) => {
      const choose = el('button', { className: 'instance' },
        el('span', {}, el('strong', { textContent: instance.name }), el('small', { textContent: instance.launcher })),
        t(plural(instance.count, '{count} mod', '{count} mody', '{count} modów'), { count: instance.count }));
      choose.onclick = () => act(choose, () => chooseMods(instance));
      return el('li', {}, choose);
    }),
    folder: true,
  });
}

function plural(n, one, few, many) {
  if (n === 1) return one;
  return n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? few : many;
}

const pickedMods = () => [...$('import-list').querySelectorAll('input:checked')].map((input) => input.value);
function renderImportCount() {
  const count = pickedMods().length;
  $('import-go').textContent = count ? t(plural(count, 'Przenieś {count} mod', 'Przenieś {count} mody', 'Przenieś {count} modów'), { count }) : t('Przenieś');
  $('import-go').disabled = !count;
}

async function chooseMods(instance) {
  const mods = await api.importList(instance.dir);
  importDir = instance.dir;
  showImport({
    title: instance.name,
    text: t('Odznacz mody, których nie chcesz. Mody na inną wersję gry zamienię na wersje dla {version}, jeśli są na Modrinth.', { version: instance().version }),
    rows: mods.map((mod) => el('li', {}, el('label', {},
      el('input', { type: 'checkbox', value: mod.name, checked: !mod.present, disabled: mod.present, onchange: renderImportCount }),
      el('span', {}, el('strong', { textContent: mod.title }), el('small', { textContent: mod.present ? t('Już jest w tej instancji') : mod.version }))))),
    back: true, go: t('Przenieś'),
  });
  renderImportCount();
}

async function importMods() {
  const names = pickedMods();
  importing = true;
  showImport({ title: t('Przenoszę mody'), text: t('Sprawdzam pliki…'), rows: [] });
  $('import-close').hidden = true;
  try {
    const { added, failed, warnings } = await api.importMods(importDir, names);
    const total = t(names.length === 1 ? 'Przeniesiono {count} z {total} moda.' : 'Przeniesiono {count} z {total} modów.', { count: added.length, total: names.length });
    showImport({
      title: failed.length ? t('Nie wszystko udało się przenieść') : t('Mody są przeniesione'),
      text: failed.length ? `${total} ${t('Pozostałe nie pasują do tej gry:')}` : total,
      rows: [...failed.map(({ title, reason }) => [title, reason]), ...warnings.map((w) => [t('Uwaga'), w])]
        .map(([title, detail]) => el('li', {}, el('span', {}, el('strong', { textContent: title }), el('small', { textContent: detail })))),
    });
  } catch (e) {
    $('import').close();
    throw e;
  } finally {
    importing = false;
    $('import-close').hidden = false;
    await refreshMods();
  }
}

api.on('import', ({ done, total, title }) => { $('import-text').textContent = t('{number} z {total}: {name}', { number: done + 1, total, name: title }); });
$('import').addEventListener('cancel', (e) => { if (importing) e.preventDefault(); });
$('import-close').onclick = () => $('import').close();
$('import-back').onclick = () => act($('import-back'), chooseInstance);
$('import-go').onclick = () => act(null, importMods);
$('import-folder').onclick = () => act($('import-folder'), async () => {
  const instance = await api.importPickFolder();
  if (instance) await chooseMods(instance);
});
$('mods-import').onclick = () => act($('mods-import'), chooseInstance);

$('mods-update').onclick = () => act($('mods-update'), async () => {
  const type = kind;
  if (type === 'modpack') {
    const result = await api.modpackUpdate();
    if (result) showModpackResult(result);
    else toast(t(KINDS.modpack.current));
    return refreshMods();
  }
  const { updated, held } = await KINDS[type].update();
  const text = updated.length ? t('Zaktualizowano: {mods}', { mods: updated.join(', ') }) : t(KINDS[type].current);
  toast(held.length ? `${text}. ${t('Bez zmian, bo nowa wersja nie pasuje do innych modów: {mods}', { mods: held.join(', ') })}` : text);
  await refreshMods();
});

for (const input of document.querySelectorAll('[name=kind]')) input.onchange = () => showKind(input.value);

for (const tabs of document.querySelectorAll('.tabs')) {
  const buttons = tabs.querySelectorAll('[data-tab]');
  for (const tab of buttons) {
    tab.addEventListener('click', () => {
      for (const other of buttons) {
        other.setAttribute('aria-pressed', other === tab);
        $(`tab-${other.dataset.tab}`).hidden = other !== tab;
      }
    });
  }
}
document.querySelector('[data-tab=browse]').addEventListener('click', () => { if (!hits.length) runSearch(); });

// --- Ustawienia ---
const showMemory = () => { $('memory-value').textContent = `${(Number($('memory').value) / 1024).toLocaleString(LOCALE)} GB`; };
const checked = (name) => document.querySelector(`[name=${name}]:checked`).value;
const save = () => act(null, () => api.saveSettings({ memoryMb: Number($('memory').value), hideOnLaunch: $('hide').checked, discord: $('discord').checked, theme: checked('theme'), accent: checked('accent'), background: checked('background'), language: checked('language') }));
$('memory').oninput = showMemory;
$('memory').onchange = save;
$('hide').onchange = save;
$('discord').onchange = save;
for (const radio of document.querySelectorAll('[name=theme]')) radio.onchange = () => { Scene.setTheme(radio.value); save(); };
for (const radio of document.querySelectorAll('[name=language]')) radio.onchange = save;

// --- Wygląd ---
const ACCENTS = {
  auto: null, orange: '#ffb15e', red: '#ff8f85', pink: '#ff9fd0', purple: '#c9a6ff', blue: '#8fbcff', cyan: '#76dcea', green: '#8fe39a', yellow: '#ffe07a',
};
const ACCENT_NAMES = {
  auto: 'Auto', orange: 'Pomarańczowy', red: 'Czerwony', pink: 'Różowy', purple: 'Fioletowy', blue: 'Niebieski', cyan: 'Turkusowy', green: 'Zielony', yellow: 'Żółty',
};
$('accents').append(...Object.entries(ACCENTS).map(([value, color]) => {
  const name = t(ACCENT_NAMES[value]);
  const input = el('input', { type: 'radio', name: 'accent', value, ariaLabel: name, title: name });
  const swatch = el('span', { textContent: color ? '' : name });
  if (color) {
    swatch.className = 'swatch';
    swatch.style.setProperty('--swatch', color);
  }
  input.onchange = () => { setAccent(value); save(); };
  return el('label', {}, input, swatch);
}));

function setAccent(value) {
  const color = ACCENTS[value];
  for (const [name, css] of [['--accent', color], ['--ink', '#191624']]) {
    if (color) document.body.style.setProperty(name, css);
    else document.body.style.removeProperty(name);
  }
}

/** image: własne zdjęcie jako data: albo null, gdy w tle jest świat Minecrafta. */
function setBackground(image) {
  document.body.classList.toggle('own-background', Boolean(image));
  if (image) document.body.style.setProperty('--own-background', `url(${image})`);
  document.querySelector(`[name=background][value=${image ? 'own' : 'world'}]`).checked = true;
  $('background-change').hidden = !image;
}

let ownBackground = null; // ostatnio wybrane zdjęcie, żeby dało się do niego wrócić bez okna wyboru
async function chooseBackground() {
  const image = await api.pickBackground();
  ownBackground = image || ownBackground;
  setBackground(image);
}
$('background-change').onclick = () => act($('background-change'), chooseBackground);
for (const radio of document.querySelectorAll('[name=background]')) {
  radio.onchange = () => act(null, async () => {
    if (radio.value === 'own' && !ownBackground) return chooseBackground();
    setBackground(radio.value === 'own' ? ownBackground : null);
    await save();
  });
}

function renderGameDir(gameDir) {
  $('game-dir').textContent = gameDir;
  $('dir-default').hidden = gameDir === info.defaultGameDir;
}

/** Pyta, co zrobić z obecnymi plikami, i zmienia folder gry. */
async function changeGameDir(target) {
  if (!target) return;
  $('move-title').textContent = target.hasGame ? t('Tu są już pliki gry') : t('Przenieść grę do tego folderu?');
  $('move-text').textContent = target.hasGame
    ? t('Launcher użyje światów i modów z tego folderu. Obecne pliki zostaną tam, gdzie są, i możesz do nich wrócić.')
    : t('Przeniesienie zabiera ze sobą światy, mody i ustawienia gry. Bez przenoszenia zaczniesz od czystej gry, a obecne pliki zostaną na miejscu.');
  $('move-path').textContent = target.path;
  $('move-go').hidden = target.hasGame;
  $('move-switch').textContent = target.hasGame ? t('Użyj tych plików') : t('Zacznij od zera');
  $('move-switch').className = target.hasGame ? 'primary' : '';
  const dialog = $('move');
  dialog.returnValue = '';
  dialog.showModal();
  const answer = await new Promise((resolve) => { dialog.onclose = () => resolve(dialog.returnValue); });
  if (!answer) return;
  if (answer === 'move') showPage('play');
  const settings = await api.changeGameDir(target.path, answer === 'move');
  renderGameDir(settings.gameDir);
  setInstances((await api.init()).instances);
  toast(answer === 'move' ? t('Pliki gry są już w nowym folderze') : t('Zmieniono folder gry'));
}
$('dir-change').onclick = () => act(null, async () => changeGameDir(await api.chooseGameDir()));
$('dir-default').onclick = () => act(null, async () => changeGameDir(await api.checkDefaultGameDir()));
$('dir-open').onclick = () => act(null, () => api.openFolder('game'));
$('open-logs').onclick = () => act(null, () => api.openFolder('logs'));
$('crash-folder').onclick = () => act(null, () => api.openFolder('logs'));
$('repair').onclick = () => {
  showPage('play');
  act(null, async () => { await api.repair(); toast(t('Pliki gry są w porządku')); });
};

// --- Aktualności ---
let news = [];

function renderNews(message) {
  const posts = news.map((item) => el('article', {},
    item.image && newsPhoto(item.image),
    el('div', {},
      el('time', { dateTime: item.date, textContent: new Date(item.date).toLocaleDateString(LOCALE, { day: 'numeric', month: 'long', year: 'numeric' }) }),
      el('h3', { textContent: item.title }),
      el('p', { textContent: item.text }))));
  if (!posts.length) posts.push(el('p', { className: 'empty', textContent: message ?? t('Na razie nie ma aktualności.') }));
  $('news').replaceChildren(...posts);

  const unread = news.length > 0 && news[0].id !== localStorage.getItem('news-seen');
  if (unread && document.body.dataset.page === 'news') localStorage.setItem('news-seen', news[0].id);
  document.querySelector('nav [data-page=news]').classList.toggle('unread', unread && document.body.dataset.page !== 'news');
}

function newsPhoto(src) {
  const img = el('img', { src, alt: '', loading: 'lazy' });
  img.onerror = () => img.remove();
  return img;
}

async function refreshNews() {
  if (!news.length) renderNews(t('Wczytuję…'));
  try {
    news = await api.newsList();
    renderNews();
  } catch {
    renderNews(t('Nie udało się wczytać aktualności. Sprawdź internet.'));
  }
}

// --- Panel admina: F2 + W ---
let editing = null; // wpis w edycji albo null, gdy powstaje nowy
let photo = 'keep'; // keep | new | none

let f2 = false;
window.addEventListener('keydown', (e) => {
  if (e.key === 'F2') f2 = true;
  if (!f2 || e.code !== 'KeyW') return;
  e.preventDefault();
  if (e.repeat || document.querySelector('dialog[open]')) return;
  $('unlock-form').reset();
  $('unlock').showModal();
});
window.addEventListener('keyup', (e) => { if (e.key === 'F2') f2 = false; });
window.addEventListener('blur', () => { f2 = false; });

$('unlock-cancel').onclick = () => $('unlock').close();
$('unlock-form').onsubmit = (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    try {
      const { connected } = await api.adminUnlock($('password').value);
      $('unlock').close();
      showAdmin(connected);
    } catch (error) {
      $('password').select();
      $('password').setCustomValidity(error.message);
      $('password').reportValidity();
    }
  });
};
$('password').oninput = () => $('password').setCustomValidity('');

function showAdmin(connected) {
  $('connect').hidden = connected;
  $('editor').hidden = !connected;
  if (connected) {
    editNews(null);
    renderNewsAdmin();
    refreshNews().then(renderNewsAdmin);
  }
  showPage('admin');
}

function showPhoto(src) {
  $('news-preview').hidden = !src;
  if (src) $('news-preview').src = src;
  $('news-image').lastChild.data = src ? t('Zmień zdjęcie') : t('Dodaj zdjęcie');
  $('news-image-remove').hidden = !src;
}

function editNews(item) {
  editing = item;
  photo = 'keep';
  $('news-form-title').textContent = item ? t('Edytuj aktualność') : t('Nowa aktualność');
  $('news-publish').textContent = item ? t('Zapisz zmiany') : t('Opublikuj');
  $('news-title').value = item?.title ?? '';
  $('news-text').value = item?.text ?? '';
  $('news-cancel').hidden = !item;
  showPhoto(item?.image);
}

function renderNewsAdmin() {
  $('news-admin').replaceChildren(...news.map((item) => {
    const edit = el('button', { className: 'icon', title: t('Edytuj'), ariaLabel: t('Edytuj: {name}', { name: item.title }) }, icon('pencil'));
    edit.onclick = () => { editNews(item); $('page-admin').scrollTop = 0; $('news-title').focus(); };
    const remove = el('button', { className: 'icon', title: t('Usuń'), ariaLabel: t('Usuń {name}', { name: item.title }) }, icon('trash-2'));
    remove.onclick = () => act(remove, () => removeNews(item));
    return el('li', {},
      el('div', { className: 'info' }, el('b', { textContent: item.title }), el('p', { textContent: new Date(item.date).toLocaleDateString(LOCALE) })),
      el('div', { className: 'actions' }, edit, remove));
  }));
}

async function confirmRemove(title, name) {
  const dialog = $('remove');
  $('remove-title').textContent = title;
  $('remove-name').textContent = name;
  dialog.returnValue = '';
  dialog.showModal();
  await new Promise((resolve) => { dialog.onclose = resolve; });
  return dialog.returnValue === 'remove';
}

async function removeNews(item) {
  if (!await confirmRemove(t('Usunąć tę aktualność?'), item.title)) return;
  news = await api.newsRemove(item.id);
  if (editing?.id === item.id) editNews(null);
  renderNews();
  renderNewsAdmin();
  toast(t('Usunięto aktualność. Gracze przestaną ją widzieć w ciągu kilku minut'));
}

$('token-page').onclick = () => act(null, () => api.adminTokenPage());
$('connect').onsubmit = (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    await api.adminConnect($('token').value);
    $('connect').reset();
    showAdmin(true);
  });
};
$('disconnect').onclick = () => act($('disconnect'), async () => { await api.adminDisconnect(); showAdmin(false); });
$('news-image').onclick = () => act($('news-image'), async () => {
  const preview = await api.newsPickImage();
  if (!preview) return;
  photo = 'new';
  showPhoto(preview);
});
$('news-image-remove').onclick = () => { photo = 'none'; showPhoto(null); };
$('news-cancel').onclick = () => editNews(null);
$('news-form').onsubmit = (e) => {
  e.preventDefault();
  act($('news-publish'), async () => {
    news = await api.newsSave({ id: editing?.id, title: $('news-title').value, text: $('news-text').value, image: photo });
    editNews(null);
    renderNews();
    renderNewsAdmin();
    toast(t('Opublikowano. Gracze zobaczą to w ciągu kilku minut'));
  });
};

// --- Nawigacja i start ---
function showPage(name) {
  for (const button of document.querySelectorAll('nav [data-page]')) {
    const current = button.dataset.page === name;
    if (current) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  for (const page of document.querySelectorAll('main > section')) page.hidden = page.id !== `page-${name}`;
  document.body.dataset.page = name;
  if (name === 'mods') act(null, refreshMods);
  if (name === 'skins') act(null, refreshSkins);
  if (name === 'news') refreshNews();
}
for (const button of document.querySelectorAll('nav [data-page]')) button.onclick = () => showPage(button.dataset.page);

api.on('state', (next) => {
  state = next;
  renderPlay();
  if (kind === 'modpack' && installing.size) renderResults();
});
api.on('accounts', (next) => {
  accounts = next;
  renderAccount();
  if (document.body.dataset.page === 'skins') renderSkins();
});
api.on('update', renderUpdate);
api.on('crash', ({ message, log }) => {
  $('crash-message').textContent = message;
  $('crash-log').textContent = log || t('Brak logu.');
  if (!$('crash').open) $('crash').showModal();
  $('crash-log').scrollTop = $('crash-log').scrollHeight;
});

(async () => {
  info = await api.init();
  ({ accounts, state } = info);
  $('instance-version').append(...info.versions.map((version) => el('option', { value: version, textContent: version })));
  setInstances(info.instances);
  document.querySelector(`[name=accent][value=${info.settings.accent}]`).checked = true;
  setAccent(info.settings.accent);
  ownBackground = info.background;
  setBackground(ownBackground);
  $('about').textContent = t('DayClient Launcher {version}. Nieoficjalny produkt, niezwiązany z Mojang ani Microsoft.', { version: info.version });
  $('memory').max = info.maxMemory;
  $('memory').value = info.settings.memoryMb;
  $('hide').checked = info.settings.hideOnLaunch;
  $('discord').checked = info.settings.discord;
  $('discord-setting').hidden = !info.discord;
  document.querySelector(`[name=theme][value=${info.settings.theme}]`).checked = true;
  document.querySelector(`[name=language][value=${info.settings.language}]`).checked = true;
  Scene.setTheme(info.settings.theme);
  renderGameDir(info.settings.gameDir);
  showMemory();
  renderAccount();
  renderUpdate(info.update);
  showPage(query.get('page'));
  refreshNews();
})();
