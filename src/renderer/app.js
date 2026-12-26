'use strict';
const $ = (id) => document.getElementById(id);
const api = window.launcher;

let info;
let account = null;
let state = { phase: 'idle' };
let installed = [];
let hits = [];
let searchId = 0;
let loggingIn = false;
const installing = new Set();

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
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
  const text = `Dodano: ${mod}${deps.length ? ` (razem z: ${deps.join(', ')})` : ''}`;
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
  const idle = state.phase === 'idle';
  button.disabled = !idle || loggingIn;
  button.textContent = {
    idle: loggingIn ? 'Logowanie…' : account ? 'Graj' : 'Zaloguj się i graj',
    preparing: 'Przygotowuję…', starting: 'Uruchamiam Minecrafta…', running: 'Minecraft działa',
  }[state.phase];
  $('progress').hidden = state.phase !== 'preparing' && state.phase !== 'starting';
  const waiting = state.percent == null;
  document.querySelector('.bar').classList.toggle('wait', waiting);
  $('bar-fill').style.width = waiting ? '' : `${state.percent}%`;
  $('progress-label').textContent = state.phase === 'starting'
    ? 'Okno gry pojawi się za chwilę'
    : `${state.label || ''}${waiting ? '' : ` (${Math.floor(state.percent)}%)`}`;
  $('repair').disabled = !idle;
}

async function login() {
  loggingIn = true;
  renderAccount();
  try {
    account = await api.login();
  } finally {
    loggingIn = false;
    renderAccount();
  }
}

function renderAccount() {
  const box = $('account');
  if (account) {
    const out = el('button', { textContent: 'Wyloguj' });
    out.onclick = () => act(out, () => api.logout());
    box.replaceChildren(el('strong', { textContent: account.name }), out);
  } else {
    const button = el('button', { textContent: 'Zaloguj się', disabled: loggingIn });
    button.onclick = () => act(null, login);
    box.replaceChildren(button);
  }
  renderPlay();
}

function renderUpdate({ phase, version, percent }) {
  $('update').hidden = phase === 'none';
  $('update-install').hidden = phase !== 'ready';
  $('update-text').textContent = {
    downloading: `Pobieram wersję ${version} (${Math.floor(percent || 0)}%)`,
    ready: `Wersja ${version} jest gotowa. Zainstaluje się po zamknięciu gry lub launchera.`,
    installing: `Aktualizuję do wersji ${version}. Launcher zaraz uruchomi się ponownie.`,
  }[phase] || '';
}
$('update-install').onclick = () => act($('update-install'), () => api.installUpdate());

$('play').onclick = () => act(null, async () => {
  if (!account) await login();
  if (account) await api.play();
});

// --- Mody ---
async function refreshMods() {
  installed = await api.modsList();
  renderInstalled();
  renderResults();
}

function renderInstalled() {
  const rows = installed.map((mod) => {
    const actions = el('div', { className: 'actions' });
    if (mod.required) {
      actions.append(el('span', { className: 'muted', textContent: 'Wymagany' }));
    } else {
      const toggle = el('button', { textContent: mod.enabled ? 'Wyłącz' : 'Włącz' });
      toggle.onclick = () => act(toggle, async () => { await api.modsToggle(mod.file, !mod.enabled); await refreshMods(); });
      const remove = el('button', { textContent: 'Usuń' });
      remove.onclick = () => act(remove, async () => { await api.modsRemove(mod.file); await refreshMods(); toast(`Usunięto: ${mod.title}`); });
      actions.append(toggle, remove);
    }
    const detail = [mod.version, mod.source === 'manual' && 'dodany ręcznie', !mod.enabled && 'wyłączony'].filter(Boolean).join(', ');
    return el('li', { className: mod.enabled ? '' : 'off' },
      modIcon(mod.source === 'bundled' ? null : mod.icon),
      el('div', { className: 'info' }, el('b', { textContent: mod.title }), el('p', { textContent: detail })),
      actions);
  });
  if (!rows.length) rows.push(el('li', { className: 'empty', textContent: 'DayClient i Fabric API dodadzą się same przy pierwszym uruchomieniu gry.' }));
  $('installed').replaceChildren(...rows);
}

function renderResults(message) {
  const have = new Set(installed.map((m) => m.id));
  const rows = hits.map((hit) => {
    const done = have.has(hit.id);
    const busy = installing.has(hit.id);
    const add = el('button', { textContent: done ? 'Dodany' : busy ? 'Dodaję…' : 'Dodaj', disabled: done || busy });
    if (!done) add.className = 'primary';
    add.onclick = () => act(null, async () => {
      installing.add(hit.id);
      renderResults();
      try {
        toastAdded(await api.modsInstall(hit.id));
      } finally {
        installing.delete(hit.id);
        await refreshMods();
      }
    });
    const page = el('button', { textContent: 'Opis' });
    page.onclick = () => act(null, () => api.openModPage(hit.slug));
    return el('li', {},
      modIcon(hit.icon),
      el('div', { className: 'info' },
        el('b', { textContent: hit.title }),
        el('p', { textContent: hit.description }),
        el('p', { textContent: `${hit.author}, ${hit.downloads.toLocaleString('pl-PL')} pobrań` })),
      el('div', { className: 'actions' }, page, add));
  });
  if (!rows.length) rows.push(el('li', { className: 'empty', textContent: message ?? 'Brak wyników dla tej wersji Minecrafta.' }));
  $('results').replaceChildren(...rows);
}

async function runSearch(more = false) {
  const id = ++searchId;
  const offset = more ? hits.length : 0;
  if (!more) {
    hits = [];
    renderResults('Szukam…');
  }
  $('more').hidden = true;
  try {
    const result = await api.modsSearch({ query: $('query').value.trim(), sort: $('sort').value, offset });
    if (id !== searchId) return;
    hits = hits.concat(result.hits);
    renderResults();
    $('more').hidden = !result.hits.length || hits.length >= result.total;
  } catch (e) {
    if (id !== searchId) return;
    if (more) $('more').hidden = false;
    else renderResults('Nie udało się pobrać listy modów.');
    toast(e.message, true);
  }
}

$('search').onsubmit = (e) => { e.preventDefault(); runSearch(); };
$('sort').onchange = () => runSearch();
$('more').onclick = () => runSearch(true);
$('mods-folder').onclick = () => act(null, () => api.openFolder('mods'));
$('mods-add').onclick = () => act($('mods-add'), async () => {
  try {
    const result = await api.modsAddFile();
    if (result.added.length) toastAdded(result);
  } finally {
    await refreshMods();
  }
});
$('mods-update').onclick = () => act($('mods-update'), async () => {
  const { updated, held } = await api.modsUpdate();
  const text = updated.length ? `Zaktualizowano: ${updated.join(', ')}` : 'Wszystkie mody są aktualne';
  toast(held.length ? `${text}. Bez zmian, bo nowa wersja nie pasuje do innych modów: ${held.join(', ')}` : text);
  await refreshMods();
});

for (const tab of document.querySelectorAll('[data-tab]')) {
  tab.onclick = () => {
    for (const other of document.querySelectorAll('[data-tab]')) {
      other.setAttribute('aria-pressed', other === tab);
      $(`tab-${other.dataset.tab}`).hidden = other !== tab;
    }
    if (tab.dataset.tab === 'browse' && !hits.length) runSearch();
  };
}

// --- Ustawienia ---
const showMemory = () => { $('memory-value').textContent = `${(Number($('memory').value) / 1024).toLocaleString('pl-PL')} GB`; };
const save = () => act(null, () => api.saveSettings({ memoryMb: Number($('memory').value), hideOnLaunch: $('hide').checked }));
$('memory').oninput = showMemory;
$('memory').onchange = save;
$('hide').onchange = save;
$('open-game').onclick = () => act(null, () => api.openFolder('game'));
$('open-logs').onclick = () => act(null, () => api.openFolder('logs'));
$('crash-folder').onclick = () => act(null, () => api.openFolder('logs'));
$('repair').onclick = () => {
  showPage('play');
  act(null, async () => { await api.repair(); toast('Pliki gry są w porządku'); });
};

// --- Nawigacja i start ---
function showPage(name) {
  for (const button of document.querySelectorAll('[data-page]')) {
    const current = button.dataset.page === name;
    if (current) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
    $(`page-${button.dataset.page}`).hidden = !current;
  }
  if (name === 'mods') act(null, refreshMods);
}
for (const button of document.querySelectorAll('[data-page]')) button.onclick = () => showPage(button.dataset.page);

api.on('state', (next) => { state = next; renderPlay(); });
api.on('account', (next) => { account = next; renderAccount(); });
api.on('update', renderUpdate);
api.on('crash', ({ message, log }) => {
  $('crash-message').textContent = message;
  $('crash-log').textContent = log || 'Brak logu.';
  if (!$('crash').open) $('crash').showModal();
  $('crash-log').scrollTop = $('crash-log').scrollHeight;
});

(async () => {
  info = await api.init();
  ({ account, state } = info);
  $('versions').textContent = `Minecraft ${info.mcVersion} z Fabric`;
  $('about').textContent = `DayClient Launcher ${info.version}. Nieoficjalny produkt, niezwiązany z Mojang ani Microsoft.`;
  $('memory').max = info.maxMemory;
  $('memory').value = info.settings.memoryMb;
  $('hide').checked = info.settings.hideOnLaunch;
  showMemory();
  renderAccount();
  renderUpdate(info.update);
})();
