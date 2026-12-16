// X (Twitter) — OAuth 2.0 PKCE (loopback) + v2 chunked media upload.
const { api, request, sleep } = require('../util/http');
const { pkce, randomState, runLoopbackFlow } = require('../util/oauth');
const { mimeFor } = require('../util/media');

const AUTH_URL = 'https://x.com/i/oauth2/authorize';
const TOKEN_URL = 'https://api.x.com/2/oauth2/token';
const API = 'https://api.x.com/2';
const CHUNK = 4 * 1024 * 1024;

const redirectUri = (settings) => `http://127.0.0.1:${settings.oauthPort}/callback`;

async function tokenRequest(settings, params) {
  if (!settings.xClientId) throw new Error('Set your X Client ID in Settings first.');
  const headers = {};
  if (settings.xClientSecret) {
    headers.Authorization = 'Basic ' +
      Buffer.from(`${encodeURIComponent(settings.xClientId)}:${encodeURIComponent(settings.xClientSecret)}`).toString('base64');
  }
  const t = await api(TOKEN_URL, { method: 'POST', headers, form: { ...params, client_id: settings.xClientId } });
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresAt: Date.now() + (t.expires_in || 7200) * 1000,
  };
}

async function me(accessToken) {
  const r = await api(`${API}/users/me`, { headers: { Authorization: `Bearer ${accessToken}` } });
  return r.data;
}

async function ensureToken(ctx) {
  const s = ctx.secrets;
  if (s.accessToken && s.expiresAt - 5 * 60 * 1000 > Date.now()) return s.accessToken;
  if (!s.refreshToken) throw new Error('X token expired and no refresh token — reconnect the account.');
  // X rotates refresh tokens: persist the new one immediately.
  const t = await tokenRequest(ctx.settings, { grant_type: 'refresh_token', refresh_token: s.refreshToken });
  Object.assign(s, t);
  ctx.saveSecrets(t);
  return t.accessToken;
}

module.exports = {
  id: 'x',
  label: 'X',
  captionLimit: 280,
  connectKind: 'oauth',

  async connect({ settings, openExternal }) {
    if (!settings.xClientId) throw new Error('Set your X Client ID in Settings first.');
    const { verifier, challenge } = pkce('base64url');
    const state = randomState();
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: settings.xClientId,
      redirect_uri: redirectUri(settings),
      scope: settings.xScopes,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const cb = await runLoopbackFlow({ authUrl: `${AUTH_URL}?${q}`, port: settings.oauthPort, state, openExternal });
    const tokens = await tokenRequest(settings, {
      grant_type: 'authorization_code',
      code: cb.get('code'),
      redirect_uri: redirectUri(settings),
      code_verifier: verifier,
    });
    const user = await me(tokens.accessToken);
    return [{ name: `@${user.username}`, externalId: user.id, meta: { username: user.username }, secrets: tokens }];
  },

  async test(ctx) {
    const user = await me(await ensureToken(ctx));
    return `OK — @${user.username}`;
  },

  async post(ctx) {
    const { buffer, videoPath, caption, progress } = ctx;
    const token = await ensureToken(ctx);
    const auth = { Authorization: `Bearer ${token}` };

    progress('Initializing upload…');
    const init = await api(`${API}/media/upload/initialize`, {
      method: 'POST', headers: auth,
      json: { media_type: mimeFor(videoPath), total_bytes: buffer.length, media_category: 'tweet_video' },
    });
    const mediaId = init.data.id;

    const segments = Math.ceil(buffer.length / CHUNK);
    for (let i = 0; i < segments; i++) {
      progress(`Uploading ${Math.round((i / segments) * 100)}%`);
      const fd = new FormData();
      fd.append('segment_index', String(i));
      fd.append('media', new Blob([buffer.subarray(i * CHUNK, (i + 1) * CHUNK)]), 'chunk');
      await request(`${API}/media/upload/${mediaId}/append`, { method: 'POST', headers: auth, form: fd });
    }

    progress('Finalizing…');
    const fin = await api(`${API}/media/upload/${mediaId}/finalize`, { method: 'POST', headers: auth });
    let info = fin.data?.processing_info;
    const deadline = Date.now() + 20 * 60 * 1000;
    while (info && info.state !== 'succeeded') {
      if (info.state === 'failed') throw new Error(`X video processing failed: ${info.error?.message || JSON.stringify(info.error || {})}`);
      if (Date.now() > deadline) throw new Error('X video processing timed out.');
      progress(`X is processing the video${info.progress_percent != null ? ` (${info.progress_percent}%)` : ''}…`);
      await sleep(Math.max(1, info.check_after_secs || 2) * 1000);
      const st = await api(`${API}/media/upload?command=STATUS&media_id=${mediaId}`, { headers: auth });
      info = st.data?.processing_info;
    }

    progress('Publishing post…');
    const tw = await api(`${API}/tweets`, {
      method: 'POST', headers: auth, json: { text: caption, media: { media_ids: [mediaId] } },
    });
    const username = ctx.account.meta?.username;
    return { url: username ? `https://x.com/${username}/status/${tw.data.id}` : `https://x.com/i/status/${tw.data.id}` };
  },
};
