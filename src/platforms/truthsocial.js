// Truth Social — it has no public developer API; it runs on a Mastodon fork, so
// this uses the Mastodon-compatible endpoints with your own account's access
// token. Works with any Mastodon-compatible server too (set the server URL).
// Requests go through Electron's network stack (ctx.netFetch).
const path = require('path');
const { api, request, sleep, multipart } = require('../util/http');
const { mimeFor } = require('../util/media');

const DEFAULT_BASE = 'https://truthsocial.com';

const authH = (token) => ({ Authorization: `Bearer ${token}`, Accept: 'application/json' });

async function verify(base, token, fetchImpl) {
  return api(`${base}/api/v1/accounts/verify_credentials`, { headers: authH(token), fetchImpl });
}

module.exports = {
  id: 'truthsocial',
  label: 'Truth Social',
  captionLimit: 500,
  connectKind: 'form',

  async connect({ fields, netFetch }) {
    const base = (fields.server || DEFAULT_BASE).trim().replace(/\/$/, '');
    const token = (fields.token || '').trim().replace(/^Bearer\s+/i, '');
    if (!token) throw new Error('Paste your access token.');
    const acct = await verify(base, token, netFetch);
    return [{ name: `@${acct.acct || acct.username}`, externalId: acct.id, meta: { base, username: acct.username }, secrets: { token } }];
  },

  async test(ctx) {
    const acct = await verify(ctx.account.meta.base, ctx.secrets.token, ctx.netFetch);
    return `OK — @${acct.acct || acct.username}`;
  },

  async post(ctx) {
    const { buffer, videoPath, caption, progress, account, netFetch } = ctx;
    const base = account.meta.base || DEFAULT_BASE;
    const token = ctx.secrets.token;

    progress('Uploading video…');
    const mp = multipart({}, { field: 'file', filename: path.basename(videoPath), contentType: mimeFor(videoPath), data: buffer });
    let media;
    try {
      media = await api(`${base}/api/v2/media`, {
        method: 'POST', headers: { ...authH(token), 'Content-Type': mp.contentType }, body: mp.body, fetchImpl: netFetch,
      });
    } catch (err) {
      if (err.status !== 404) throw err;
      media = await api(`${base}/api/v1/media`, {
        method: 'POST', headers: { ...authH(token), 'Content-Type': mp.contentType }, body: mp.body, fetchImpl: netFetch,
      });
    }

    // Mastodon returns url=null (HTTP 202/206) while the video is processed.
    const deadline = Date.now() + 15 * 60 * 1000;
    while (!media.url) {
      if (Date.now() > deadline) throw new Error('Truth Social video processing timed out.');
      progress('Processing video…');
      await sleep(4000);
      const r = await request(`${base}/api/v1/media/${media.id}`, { headers: authH(token), fetchImpl: netFetch });
      media = r.data;
    }

    progress('Publishing…');
    const status = await api(`${base}/api/v1/statuses`, {
      method: 'POST', headers: authH(token), fetchImpl: netFetch,
      json: { status: caption, media_ids: [media.id], visibility: 'public' },
    });
    return { url: status.url || `${base}/@${account.meta.username}` };
  },
};
