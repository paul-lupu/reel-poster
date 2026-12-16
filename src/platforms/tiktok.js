// TikTok — Login Kit for Desktop (loopback + PKCE w/ hex SHA-256) + Content Posting API (Direct Post).
const { api, request, sleep } = require('../util/http');
const { pkce, randomState, runLoopbackFlow } = require('../util/oauth');
const { mimeFor } = require('../util/media');

const AUTH_URL = 'https://www.tiktok.com/v2/auth/authorize/';
const TOKEN_URL = 'https://open.tiktokapis.com/v2/oauth/token/';
const API = 'https://open.tiktokapis.com/v2';
const SCOPES = 'user.info.basic,video.publish,video.upload';
const CHUNK = 10 * 1024 * 1024; // 5–64 MB allowed per chunk; the last one absorbs the remainder (≤128 MB)

const PRIVACY_LEVELS = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'];
const redirectUri = (settings) => `http://127.0.0.1:${settings.oauthPort}/callback/`;

function requireCreds(settings) {
  if (!settings.tiktokClientKey || !settings.tiktokClientSecret) {
    throw new Error('Set your TikTok Client Key and Client Secret in Settings first.');
  }
}

async function tokenRequest(settings, params) {
  requireCreds(settings);
  const t = await api(TOKEN_URL, {
    method: 'POST',
    form: { client_key: settings.tiktokClientKey, client_secret: settings.tiktokClientSecret, ...params },
  });
  if (t.error) throw new Error(`TikTok token error: ${t.error} ${t.error_description || ''}`.trim());
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresAt: Date.now() + (t.expires_in || 3600) * 1000,
    refreshExpiresAt: Date.now() + (t.refresh_expires_in || 0) * 1000,
    openId: t.open_id,
  };
}

/** TikTok API call that also checks the in-body error object (errors can come back as HTTP 200). */
async function tt(path, token, json) {
  const r = await api(`${API}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' },
    json: json ?? {},
  });
  if (r.error && r.error.code !== 'ok') throw new Error(`TikTok ${path}: ${r.error.code} – ${r.error.message}`);
  return r.data;
}

async function ensureToken(ctx) {
  const s = ctx.secrets;
  if (s.accessToken && s.expiresAt - 5 * 60 * 1000 > Date.now()) return s.accessToken;
  if (!s.refreshToken) throw new Error('TikTok token expired — reconnect the account.');
  const t = await tokenRequest(ctx.settings, { grant_type: 'refresh_token', refresh_token: s.refreshToken });
  Object.assign(s, t);
  ctx.saveSecrets(t); // refresh token rotates
  return t.accessToken;
}

const creatorInfo = (token) => tt('/post/publish/creator_info/query/', token);

module.exports = {
  id: 'tiktok',
  label: 'TikTok',
  captionLimit: 2200,
  connectKind: 'oauth',
  PRIVACY_LEVELS,

  async connect({ settings, openExternal }) {
    requireCreds(settings);
    const { verifier, challenge } = pkce('hex'); // TikTok desktop uses hex-encoded SHA-256
    const state = randomState();
    const q = new URLSearchParams({
      client_key: settings.tiktokClientKey,
      response_type: 'code',
      scope: SCOPES,
      redirect_uri: redirectUri(settings),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const cb = await runLoopbackFlow({ authUrl: `${AUTH_URL}?${q}`, port: settings.oauthPort, state, openExternal });
    const tokens = await tokenRequest(settings, {
      grant_type: 'authorization_code',
      code: cb.get('code'), // URLSearchParams already URL-decodes
      redirect_uri: redirectUri(settings),
      code_verifier: verifier,
    });
    const ci = await creatorInfo(tokens.accessToken);
    return [{
      name: `@${ci.creator_username}`,
      externalId: tokens.openId,
      meta: { username: ci.creator_username },
      options: { privacyLevel: (ci.privacy_level_options || []).includes('PUBLIC_TO_EVERYONE') ? 'PUBLIC_TO_EVERYONE' : ci.privacy_level_options?.[0] },
      secrets: tokens,
    }];
  },

  async test(ctx) {
    const ci = await creatorInfo(await ensureToken(ctx));
    return `OK — @${ci.creator_username}; allowed privacy: ${(ci.privacy_level_options || []).join(', ')}; max ${ci.max_video_post_duration_sec}s`;
  },

  async post(ctx) {
    const { buffer, videoPath, caption, media, progress, account } = ctx;
    const token = await ensureToken(ctx);

    progress('Checking creator settings…');
    const ci = await creatorInfo(token);
    const privacy = account.options?.privacyLevel || 'PUBLIC_TO_EVERYONE';
    if (!(ci.privacy_level_options || []).includes(privacy)) {
      throw new Error(`Privacy "${privacy}" not allowed for this account. Allowed: ${(ci.privacy_level_options || []).join(', ')}. ` +
        '(Unaudited TikTok apps can only post SELF_ONLY / to private accounts.)');
    }
    if (media?.duration && ci.max_video_post_duration_sec && media.duration > ci.max_video_post_duration_sec) {
      throw new Error(`Video is ${Math.round(media.duration)}s; this account allows max ${ci.max_video_post_duration_sec}s.`);
    }

    const size = buffer.length;
    const count = Math.max(1, Math.floor(size / CHUNK));
    const chunkSize = count === 1 ? size : CHUNK;

    progress('Initializing upload…');
    const init = await tt('/post/publish/video/init/', token, {
      post_info: {
        title: caption,
        privacy_level: privacy,
        disable_comment: !!ci.comment_disabled,
        disable_duet: !!ci.duet_disabled,
        disable_stitch: !!ci.stitch_disabled,
        brand_content_toggle: false,
        brand_organic_toggle: false,
      },
      source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: chunkSize, total_chunk_count: count },
    });

    for (let i = 0; i < count; i++) {
      const start = i * chunkSize;
      const end = i === count - 1 ? size : start + chunkSize; // exclusive
      progress(`Uploading ${Math.round((start / size) * 100)}%`);
      const res = await request(init.upload_url, {
        method: 'PUT',
        headers: {
          'Content-Type': mimeFor(videoPath),
          'Content-Range': `bytes ${start}-${end - 1}/${size}`,
        },
        body: buffer.subarray(start, end),
      });
      if (![200, 201, 206].includes(res.status)) throw new Error(`TikTok chunk upload returned HTTP ${res.status}`);
    }

    const deadline = Date.now() + 30 * 60 * 1000;
    for (;;) {
      await sleep(5000);
      const st = await tt('/post/publish/status/fetch/', token, { publish_id: init.publish_id });
      if (st.status === 'PUBLISH_COMPLETE') {
        const vid = (st.publicaly_available_post_id || st.publicly_available_post_id || [])[0];
        const u = account.meta?.username;
        return { url: vid && u ? `https://www.tiktok.com/@${u}/video/${vid}` : u ? `https://www.tiktok.com/@${u}` : null };
      }
      if (st.status === 'FAILED') throw new Error(`TikTok publish failed: ${st.fail_reason || 'unknown reason'}`);
      if (Date.now() > deadline) {
        throw new Error(`TikTok still processing after 30 min (last status ${st.status}). Check the account before retrying.`);
      }
      progress(`TikTok: ${String(st.status || 'processing').replace(/_/g, ' ').toLowerCase()}…`);
    }
  },
};
