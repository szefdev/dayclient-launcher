'use strict';
/**
 * Logowanie kontem Microsoft. Hasło wpisuje się wyłącznie na stronie Microsoftu;
 * launcher dostaje tylko token.
 *
 * CLIENT_ID to identyfikator oficjalnego launchera, tak jak w bibliotece MSMC.
 * Własny identyfikator z Azure wymaga zgody Mojang: https://aka.ms/mce-reviewappid
 */
const { request } = require('./download');
const crypto = require('node:crypto');
const { t } = require('../renderer/i18n');

const CLIENT_ID = '00000000402b5328';
const REDIRECT = 'https://login.live.com/oauth20_desktop.srf';
const SCOPE = 'XboxLive.signin offline_access';

const XSTS_ERRORS = {
  2148916227: 'To konto Xbox jest zablokowane.',
  2148916233: 'To konto Microsoft nie ma profilu Xbox. Utwórz go na xbox.com i zaloguj się ponownie.',
  2148916235: 'Usługa Xbox Live nie jest dostępna w kraju tego konta.',
  2148916236: 'To konto wymaga potwierdzenia wieku na xbox.com.',
  2148916237: 'To konto wymaga potwierdzenia wieku na xbox.com.',
  2148916238: 'To konto dziecka. Opiekun musi dodać je do rodziny Microsoft.',
};

class AuthError extends Error {
  constructor(message, { relogin = false } = {}) {
    super(message);
    this.relogin = relogin;
  }
}

function authorizeUrl() {
  const params = new URLSearchParams({
    client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT, scope: SCOPE, prompt: 'select_account',
  });
  return `https://login.live.com/oauth20_authorize.srf?${params}`;
}

/** null, gdy to jeszcze nie jest strona końcowa logowania */
function parseRedirect(url) {
  if (!url.startsWith(`${REDIRECT}?`)) return null;
  const params = new URL(url).searchParams;
  return { code: params.get('code'), error: params.get('error') };
}

async function call(url, { body, form, token } = {}) {
  const res = await request(url, {
    method: body || form ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      ...(body || form ? { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: form ? new URLSearchParams(form).toString() : body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function microsoftToken(grant) {
  const r = await call('https://login.live.com/oauth20_token.srf', { form: { client_id: CLIENT_ID, ...grant } });
  if (r.ok) return r.data;
  if (r.data.error === 'invalid_grant') throw new AuthError(t('Sesja wygasła. Zaloguj się ponownie.'), { relogin: true });
  throw new AuthError(t('Microsoft odrzucił logowanie ({code}).', { code: r.data.error || r.status }));
}

async function minecraftAccount(ms) {
  const xbl = await call('https://user.auth.xboxlive.com/user/authenticate', {
    body: {
      Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${ms.access_token}` },
      RelyingParty: 'http://auth.xboxlive.com',
      TokenType: 'JWT',
    },
  });
  if (!xbl.ok) throw new AuthError(t('Logowanie do Xbox Live nie powiodło się ({code}).', { code: xbl.status }));

  const xsts = await call('https://xsts.auth.xboxlive.com/xsts/authorize', {
    body: {
      Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.data.Token] },
      RelyingParty: 'rp://api.minecraftservices.com/',
      TokenType: 'JWT',
    },
  });
  if (!xsts.ok) {
    throw new AuthError(t(XSTS_ERRORS[xsts.data.XErr]) || t('Xbox Live odrzucił konto ({code}).', { code: xsts.data.XErr || xsts.status }));
  }

  const uhs = xsts.data.DisplayClaims.xui[0].uhs;
  const mc = await call('https://api.minecraftservices.com/authentication/login_with_xbox', {
    body: { identityToken: `XBL3.0 x=${uhs};${xsts.data.Token}` },
  });
  if (!mc.ok) throw new AuthError(t('Logowanie do Minecrafta nie powiodło się ({code}). Spróbuj za chwilę.', { code: mc.status }));

  const profile = await call('https://api.minecraftservices.com/minecraft/profile', { token: mc.data.access_token });
  if (profile.status === 404) {
    throw new AuthError(t('To konto nie ma kupionego Minecrafta Java albo nie ma jeszcze ustawionego nicku na minecraft.net.'));
  }
  if (!profile.ok) throw new AuthError(t('Nie udało się pobrać profilu gracza ({code}).', { code: profile.status }));

  return {
    id: profile.data.id,
    name: profile.data.name,
    skin: skinUrl(profile.data),
    accessToken: mc.data.access_token,
    expiresAt: Date.now() + mc.data.expires_in * 1000,
    refreshToken: ms.refresh_token,
  };
}

/** Adres skina gracza, tylko z serwera Mojang. */
function skinUrl(profile) {
  const url = profile.skins?.find((s) => s.state === 'ACTIVE')?.url?.replace(/^http:/, 'https:');
  return url?.startsWith('https://textures.minecraft.net/') ? url : null;
}

const loginWithCode = async (code) =>
  minecraftAccount(await microsoftToken({ code, grant_type: 'authorization_code', redirect_uri: REDIRECT }));

const hasFreshToken = (account) => account.expiresAt - Date.now() > 6 * 3600_000;

/** Odświeża token, jeśli zostało mu mniej niż 6 godzin. */
async function freshAccount(account) {
  if (hasFreshToken(account)) return account;
  const ms = await microsoftToken({ refresh_token: account.refreshToken, grant_type: 'refresh_token' });
  return minecraftAccount({ ...ms, refresh_token: ms.refresh_token || account.refreshToken });
}

/** Konto z aktualnym nickiem i skinem. Działa też dla kont zapisanych, zanim launcher pamiętał skiny. */
async function withProfile(account) {
  const profile = await call('https://api.minecraftservices.com/minecraft/profile', { token: account.accessToken });
  return profile.ok ? { ...account, name: profile.data.name, skin: skinUrl(profile.data) } : account;
}

/** Zakłada skin na konto i zwraca konto z jego adresem. */
async function uploadSkin(account, png, slim) {
  const boundary = `----dayclient${crypto.randomUUID()}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="variant"\r\n\r\n${slim ? 'slim' : 'classic'}\r\n`
      + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="skin.png"\r\nContent-Type: image/png\r\n\r\n`),
    png, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await request('https://api.minecraftservices.com/minecraft/profile/skins', {
    method: 'POST', body, signal: AbortSignal.timeout(30_000),
    headers: { Accept: 'application/json', Authorization: `Bearer ${account.accessToken}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
  });
  if (res.status === 401) throw new AuthError(t('Sesja wygasła. Zaloguj się ponownie.'), { relogin: true });
  if (res.status === 429) throw new AuthError(t('Zmieniasz skin za często. Odczekaj minutę i spróbuj ponownie.'));
  if (!res.ok) throw new AuthError(t('Minecraft nie przyjął tego skina ({code}).', { code: res.status }));
  return { ...account, skin: skinUrl(await res.json()) };
}

module.exports = { uploadSkin, hasFreshToken, authorizeUrl, parseRedirect, loginWithCode, freshAccount, withProfile, AuthError };
