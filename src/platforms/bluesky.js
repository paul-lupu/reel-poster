// Bluesky — AT Protocol with an app password. Videos go through the Bluesky
// video service (video.bsky.app); if that fails before upload we fall back to a
// plain blob upload on the PDS.
const path = require('path');
const { api, request, sleep } = require('../util/http');
const { mimeFor } = require('../util/media');

const VIDEO_SERVICE = 'https://video.bsky.app';
const DEFAULT_SERVICE = 'https://bsky.social';

async function login(service, identifier, password) {
  const s = await api(`${service}/xrpc/com.atproto.server.createSession`, {
    method: 'POST', json: { identifier, password },
  });
  const svc = (s.didDoc?.service || []).find((x) => x.id === '#atproto_pds' || x.type === 'AtprotoPersonalDataServer');
  return { did: s.did, handle: s.handle, jwt: s.accessJwt, pds: (svc?.serviceEndpoint || service).replace(/\/$/, '') };
}

/** Detect links and #hashtags so they are clickable (byte offsets, UTF-8). */
function facets(text) {
  const out = [];
  const bytePos = (i) => Buffer.byteLength(text.slice(0, i), 'utf8');
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]]/g)) {
    out.push({ index: { byteStart: bytePos(m.index), byteEnd: bytePos(m.index + m[0].length) },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: m[0] }] });
  }
  for (const m of text.matchAll(/(^|\s)#([^\s#.,;:!?()[\]{}"']+)/gu)) {
    const start = m.index + m[1].length;
    const tag = m[2];
    if (/^\d+$/.test(tag) || tag.length > 64) continue;
    out.push({ index: { byteStart: bytePos(start), byteEnd: bytePos(start + 1 + tag.length) },
      features: [{ $type: 'app.bsky.richtext.facet#tag', tag }] });
  }
  return out;
}

async function uploadViaVideoService(sess, buffer, videoPath, progress) {
  const pdsHost = new URL(sess.pds).host;
  const q = new URLSearchParams({ aud: `did:web:${pdsHost}`, lxm: 'com.atproto.repo.uploadBlob', exp: String(Math.floor(Date.now() / 1000) + 30 * 60) });
  const { token } = await api(`${sess.pds}/xrpc/com.atproto.server.getServiceAuth?${q}`, { headers: { Authorization: `Bearer ${sess.jwt}` } });

  progress('Uploading video…');
  const name = `${Date.now()}${path.extname(videoPath) || '.mp4'}`;
  let job;
  try {
    const r = await api(`${VIDEO_SERVICE}/xrpc/app.bsky.video.uploadVideo?${new URLSearchParams({ did: sess.did, name })}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': mimeFor(videoPath) },
      body: buffer,
    });
    job = r.jobStatus || r;
  } catch (err) {
    // Same video uploaded before: the service answers with the existing job id.
    const d = err.data?.jobStatus || err.data;
    if (d?.jobId && /already_exists/i.test(d.error || d.message || '')) job = d;
    else throw err;
  }

  const deadline = Date.now() + 15 * 60 * 1000;
  for (;;) {
    if (job.blob) return job.blob;
    if (job.state === 'JOB_STATE_FAILED') throw new Error(`Bluesky video processing failed: ${job.error || job.message || ''}`);
    if (Date.now() > deadline) throw new Error('Bluesky video processing timed out.');
    progress(`Bluesky is processing the video${job.progress != null ? ` (${job.progress}%)` : ''}…`);
    await sleep(3000);
    const r = await api(`${VIDEO_SERVICE}/xrpc/app.bsky.video.getJobStatus?jobId=${encodeURIComponent(job.jobId)}`);
    job = r.jobStatus || r;
  }
}

module.exports = {
  id: 'bluesky',
  label: 'Bluesky',
  captionLimit: 300,
  connectKind: 'form',

  async connect({ fields }) {
    const service = (fields.service || DEFAULT_SERVICE).trim().replace(/\/$/, '');
    const identifier = (fields.handle || '').trim().replace(/^@/, '');
    const password = (fields.appPassword || '').trim();
    if (!identifier || !password) throw new Error('Enter your handle and an app password.');
    const s = await login(service, identifier, password);
    return [{ name: `@${s.handle}`, externalId: s.did, meta: { did: s.did, handle: s.handle, service }, secrets: { identifier, password } }];
  },

  async test(ctx) {
    const s = await login(ctx.account.meta.service || DEFAULT_SERVICE, ctx.secrets.identifier, ctx.secrets.password);
    return `OK — @${s.handle} (PDS ${new URL(s.pds).host})`;
  },

  async post(ctx) {
    const { buffer, videoPath, caption, media, progress, account } = ctx;
    progress('Signing in…');
    const sess = await login(account.meta.service || DEFAULT_SERVICE, ctx.secrets.identifier, ctx.secrets.password);

    let blob;
    try {
      blob = await uploadViaVideoService(sess, buffer, videoPath, progress);
    } catch (err) {
      if (err.status === undefined || err.status >= 500 || err.status === 404) {
        progress('Video service unavailable, uploading directly…');
        const r = await api(`${sess.pds}/xrpc/com.atproto.repo.uploadBlob`, {
          method: 'POST', headers: { Authorization: `Bearer ${sess.jwt}`, 'Content-Type': mimeFor(videoPath) }, body: buffer,
        });
        blob = r.blob;
      } else {
        throw err;
      }
    }

    progress('Publishing…');
    const embed = { $type: 'app.bsky.embed.video', video: blob };
    if (media?.width && media?.height) embed.aspectRatio = { width: media.width, height: media.height };
    const record = { $type: 'app.bsky.feed.post', text: caption, createdAt: new Date().toISOString(), embed };
    const f = facets(caption);
    if (f.length) record.facets = f;

    const { data } = await request(`${sess.pds}/xrpc/com.atproto.repo.createRecord`, {
      method: 'POST', headers: { Authorization: `Bearer ${sess.jwt}` },
      json: { repo: sess.did, collection: 'app.bsky.feed.post', record },
    });
    const rkey = data.uri.split('/').pop();
    return { url: `https://bsky.app/profile/${sess.handle}/post/${rkey}` };
  },

  _facets: facets,
};
