// Instagram — Instagram API with Facebook Login for Business (graph.facebook.com).
// Local files are uploaded with the resumable upload flow (rupload.facebook.com),
// which Meta only offers for Facebook Login apps. Requires a Business/Creator
// Instagram account linked to a Facebook Page.
const { api, sleep } = require('../util/http');

const VERSION = 'v24.0';
const GRAPH = `https://graph.facebook.com/${VERSION}`;

const auth = (token) => ({ Authorization: `OAuth ${token}` });

async function exchangeLongLived(settings, token) {
  if (!settings.metaAppId || !settings.metaAppSecret) return token;
  const q = new URLSearchParams({
    grant_type: 'fb_exchange_token',
    client_id: settings.metaAppId,
    client_secret: settings.metaAppSecret,
    fb_exchange_token: token,
  });
  const r = await api(`${GRAPH}/oauth/access_token?${q}`);
  return r.access_token || token;
}

async function igProfile(igUserId, token) {
  return api(`${GRAPH}/${igUserId}?fields=id,username`, { headers: auth(token) });
}

module.exports = {
  id: 'instagram',
  label: 'Instagram',
  captionLimit: 2200,
  connectKind: 'token',

  /**
   * Import every Instagram professional account reachable from a Facebook user
   * token (one per Facebook Page). Each account gets its Page access token,
   * which never expires when derived from a long-lived user token.
   * If igUserId is given, adds just that account with the token as-is.
   */
  async connect({ settings, fields }) {
    const raw = (fields.token || '').trim();
    if (!raw) throw new Error('Paste an access token.');

    if (fields.igUserId) {
      const token = await exchangeLongLived(settings, raw);
      const p = await igProfile(fields.igUserId.trim(), token);
      return [{ name: `@${p.username}`, externalId: p.id, meta: { igUserId: p.id, username: p.username }, secrets: { accessToken: token } }];
    }

    const userToken = await exchangeLongLived(settings, raw);
    const found = [];
    let url = `${GRAPH}/me/accounts?fields=name,access_token,instagram_business_account{id,username}&limit=100`;
    try {
      while (url) {
        const r = await api(url, { headers: auth(userToken) });
        for (const page of r.data || []) {
          const ig = page.instagram_business_account;
          if (ig) {
            found.push({
              name: `@${ig.username}`,
              externalId: ig.id,
              meta: { igUserId: ig.id, username: ig.username, pageName: page.name },
              secrets: { accessToken: page.access_token || userToken },
            });
          }
        }
        url = r.paging?.next || null;
      }
    } catch (err) {
      // Not a user token (e.g. a Page token) — fall through to /me lookup.
      if (!found.length) {
        const page = await api(`${GRAPH}/me?fields=name,instagram_business_account{id,username}`, { headers: auth(userToken) });
        const ig = page.instagram_business_account;
        if (!ig) throw err;
        found.push({ name: `@${ig.username}`, externalId: ig.id, meta: { igUserId: ig.id, username: ig.username, pageName: page.name }, secrets: { accessToken: userToken } });
      }
    }
    if (!found.length) {
      throw new Error('No Instagram Business/Creator accounts found. Make sure each Instagram account is linked to a Facebook Page you manage, ' +
        'and the token has instagram_basic, instagram_content_publish, pages_show_list and pages_read_engagement.');
    }
    return found;
  },

  async test(ctx) {
    const { igUserId } = ctx.account.meta;
    const p = await igProfile(igUserId, ctx.secrets.accessToken);
    let quota = '';
    try {
      const q = await api(`${GRAPH}/${igUserId}/content_publishing_limit?fields=quota_usage,config`, { headers: auth(ctx.secrets.accessToken) });
      const d = q.data?.[0];
      if (d) quota = `; published in last 24h: ${d.quota_usage}/${d.config?.quota_total ?? '?'}`;
    } catch { /* optional */ }
    return `OK — @${p.username}${quota}`;
  },

  async post(ctx) {
    const { buffer, caption, progress, account } = ctx;
    const token = ctx.secrets.accessToken;
    const ig = account.meta.igUserId;

    progress('Creating Reels container…');
    const container = await api(`${GRAPH}/${ig}/media`, {
      method: 'POST',
      headers: auth(token),
      form: { media_type: 'REELS', upload_type: 'resumable', caption },
    });

    progress('Uploading video…');
    const uploadUrl = container.uri || `https://rupload.facebook.com/ig-api-upload/${VERSION}/${container.id}`;
    const up = await api(uploadUrl, {
      method: 'POST',
      headers: { ...auth(token), offset: '0', file_size: String(buffer.length), 'Content-Type': 'application/octet-stream' },
      body: buffer,
    });
    if (up && up.success === false) throw new Error(`Instagram upload failed: ${up.message || JSON.stringify(up.debug_info || up)}`);

    const deadline = Date.now() + 20 * 60 * 1000;
    for (;;) {
      await sleep(15000);
      const st = await api(`${GRAPH}/${container.id}?fields=status_code,status`, { headers: auth(token) });
      if (st.status_code === 'FINISHED') break;
      if (st.status_code === 'ERROR' || st.status_code === 'EXPIRED') {
        throw new Error(`Instagram processing ${st.status_code}: ${st.status || ''}`);
      }
      if (Date.now() > deadline) throw new Error('Instagram processing timed out (20 min).');
      progress('Instagram is processing the video…');
    }

    progress('Publishing…');
    const pub = await api(`${GRAPH}/${ig}/media_publish`, { method: 'POST', headers: auth(token), form: { creation_id: container.id } });
    let url = null;
    try {
      url = (await api(`${GRAPH}/${pub.id}?fields=permalink`, { headers: auth(token) })).permalink;
    } catch { /* not critical */ }
    return { url: url || `https://www.instagram.com/${account.meta.username}/` };
  },
};
