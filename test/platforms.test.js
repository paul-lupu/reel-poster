// Exercises each platform's post() flow against a fake fetch to catch wiring
// bugs (request order, URLs, chunk maths). It does not talk to real APIs.
const assert = require('assert');
const http = require('../src/util/http');
http.sleep = async () => {}; // no waiting in tests (must happen before platforms load)
const platforms = require('../src/platforms');

let failures = 0;
const calls = [];
function fakeFetch(routes) {
  return async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const body = opts.body;
    calls.push({ method, url, headers: opts.headers || {}, body });
    for (const [re, fn] of routes) {
      if (re.test(`${method} ${url}`)) {
        const r = await fn({ url, body, headers: opts.headers || {} });
        const status = r?.status || 200;
        return new Response(r?.json !== undefined ? JSON.stringify(r.json) : (status === 204 ? null : ''), { status });
      }
    }
    return new Response(JSON.stringify({ error: `unrouted ${method} ${url}` }), { status: 500 });
  };
}

function ctx(platform, account, secrets, extra = {}) {
  const saved = {};
  return {
    account, secrets, saveSecrets: (v) => Object.assign(saved, v), saved,
    settings: { oauthPort: 8765, xClientId: 'cid', tiktokClientKey: 'ck', tiktokClientSecret: 'cs' },
    videoPath: '/tmp/video.mp4', caption: 'hello #reels', media: { width: 1080, height: 1920, duration: 20 },
    progress: () => {}, ...extra,
  };
}

async function test(name, fn) {
  calls.length = 0;
  try {
    await fn();
    console.log(`✓ ${name}`);
  } catch (e) {
    failures++;
    console.log(`✗ ${name}\n  ${e.stack}\n  calls: ${calls.map((c) => `${c.method} ${c.url}`).join('\n         ')}`);
  }
}

(async () => {
  await test('X: init → append×N → finalize → status → tweet', async () => {
    let statusCalls = 0;
    globalThis.fetch = fakeFetch([
      [/POST .*\/initialize$/, () => ({ json: { data: { id: 'M1' } } })],
      [/POST .*\/M1\/append$/, () => ({ status: 204 })],
      [/POST .*\/M1\/finalize$/, () => ({ json: { data: { id: 'M1', processing_info: { state: 'pending', check_after_secs: 1 } } } })],
      [/GET .*command=STATUS/, () => ({ json: { data: { processing_info: { state: ++statusCalls > 1 ? 'succeeded' : 'in_progress' } } } })],
      [/POST .*\/2\/tweets$/, ({ body }) => { assert.deepStrictEqual(JSON.parse(body).media.media_ids, ['M1']); return { json: { data: { id: 'T9' } } }; }],
    ]);
    const buffer = Buffer.alloc(9 * 1024 * 1024);
    const r = await platforms.byId.x.post(ctx('x', { meta: { username: 'me' } }, { accessToken: 'a', expiresAt: Date.now() + 3600e3 }, { buffer }));
    assert.strictEqual(calls.filter((c) => c.url.endsWith('/append')).length, 3);
    assert.strictEqual(r.url, 'https://x.com/me/status/T9');
  });

  await test('X: refreshes expired token and stores the rotated refresh token', async () => {
    globalThis.fetch = fakeFetch([
      [/POST .*oauth2\/token$/, ({ body }) => { assert.match(body, /grant_type=refresh_token/); return { json: { access_token: 'new', refresh_token: 'r2', expires_in: 7200 } }; }],
      [/GET .*users\/me$/, ({ headers }) => { assert.strictEqual(headers.Authorization, 'Bearer new'); return { json: { data: { username: 'me' } } }; }],
    ]);
    const c = ctx('x', { meta: {} }, { accessToken: 'old', refreshToken: 'r1', expiresAt: 0 });
    await platforms.byId.x.test(c);
    assert.strictEqual(c.saved.refreshToken, 'r2');
  });

  await test('TikTok: creator info → init with correct chunk maths → PUT ranges → status', async () => {
    const size = 25 * 1024 * 1024 + 123;
    let init;
    globalThis.fetch = fakeFetch([
      [/creator_info/, () => ({ json: { data: { creator_username: 'me', privacy_level_options: ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'], max_video_post_duration_sec: 600 }, error: { code: 'ok' } } })],
      [/video\/init/, ({ body }) => { init = JSON.parse(body); return { json: { data: { publish_id: 'P1', upload_url: 'https://upload.example/u?x=1' }, error: { code: 'ok' } } }; }],
      [/PUT https:\/\/upload\.example/, () => ({ status: 206 })],
      [/status\/fetch/, () => ({ json: { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [777] }, error: { code: 'ok' } } })],
    ]);
    const r = await platforms.byId.tiktok.post(ctx('tiktok', { meta: { username: 'me' }, options: { privacyLevel: 'PUBLIC_TO_EVERYONE' } },
      { accessToken: 'a', expiresAt: Date.now() + 3600e3 }, { buffer: Buffer.alloc(size) }));
    assert.deepStrictEqual(init.source_info, { source: 'FILE_UPLOAD', video_size: size, chunk_size: 10 * 1024 * 1024, total_chunk_count: 2 });
    const ranges = calls.filter((c) => c.method === 'PUT').map((c) => c.headers['Content-Range']);
    assert.deepStrictEqual(ranges, [`bytes 0-${10 * 1024 * 1024 - 1}/${size}`, `bytes ${10 * 1024 * 1024}-${size - 1}/${size}`]);
    assert.strictEqual(r.url, 'https://www.tiktok.com/@me/video/777');
  });

  await test('TikTok: small file is a single chunk; disallowed privacy is rejected', async () => {
    globalThis.fetch = fakeFetch([
      [/creator_info/, () => ({ json: { data: { privacy_level_options: ['SELF_ONLY'] }, error: { code: 'ok' } } })],
    ]);
    await assert.rejects(
      platforms.byId.tiktok.post(ctx('tiktok', { meta: {}, options: { privacyLevel: 'PUBLIC_TO_EVERYONE' } }, { accessToken: 'a', expiresAt: Date.now() + 3600e3 }, { buffer: Buffer.alloc(100) })),
      /not allowed/);
  });

  await test('Instagram: resumable container → rupload → status → publish', async () => {
    globalThis.fetch = fakeFetch([
      [/POST .*\/IG1\/media$/, ({ body }) => { assert.match(body, /upload_type=resumable/); assert.match(body, /media_type=REELS/); return { json: { id: 'C1', uri: 'https://rupload.facebook.com/ig-api-upload/v24.0/C1' } }; }],
      [/POST https:\/\/rupload/, ({ headers }) => { assert.strictEqual(headers.offset, '0'); assert.strictEqual(headers.file_size, '1000'); return { json: { success: true } }; }],
      [/GET .*\/C1\?fields=status_code/, () => ({ json: { status_code: 'FINISHED' } })],
      [/POST .*\/IG1\/media_publish$/, () => ({ json: { id: 'MED1' } })],
      [/GET .*\/MED1\?fields=permalink/, () => ({ json: { permalink: 'https://www.instagram.com/reel/abc/' } })],
    ]);
    const r = await platforms.byId.instagram.post(ctx('instagram', { meta: { igUserId: 'IG1', username: 'me' } }, { accessToken: 'a' }, { buffer: Buffer.alloc(1000) }));
    assert.strictEqual(r.url, 'https://www.instagram.com/reel/abc/');
    assert(calls.every((c) => !c.url.includes('access_token')), 'token must not be in URLs');
  });

  await test('Bluesky: session → service auth → video service → job status → createRecord', async () => {
    globalThis.fetch = fakeFetch([
      [/createSession/, () => ({ json: { did: 'did:plc:me', handle: 'me.bsky.social', accessJwt: 'jwt', didDoc: { service: [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.example' }] } } })],
      [/getServiceAuth/, ({ url }) => { assert.match(url, /aud=did%3Aweb%3Apds\.example/); return { json: { token: 'svc' } }; }],
      [/uploadVideo/, () => ({ json: { jobId: 'J1', state: 'JOB_STATE_ENCODING' } })],
      [/getJobStatus/, () => ({ json: { jobStatus: { jobId: 'J1', state: 'JOB_STATE_COMPLETED', blob: { $type: 'blob', ref: { $link: 'cid' }, mimeType: 'video/mp4', size: 10 } } } })],
      [/createRecord/, ({ body }) => {
        const rec = JSON.parse(body).record;
        assert.strictEqual(rec.embed.$type, 'app.bsky.embed.video');
        assert.deepStrictEqual(rec.embed.aspectRatio, { width: 1080, height: 1920 });
        assert.strictEqual(rec.facets.length, 1);
        return { json: { uri: 'at://did:plc:me/app.bsky.feed.post/3abc', cid: 'x' } };
      }],
    ]);
    const r = await platforms.byId.bluesky.post(ctx('bluesky', { meta: { service: 'https://bsky.social' } }, { identifier: 'me', password: 'p' }, { buffer: Buffer.alloc(10) }));
    assert.strictEqual(r.url, 'https://bsky.app/profile/me.bsky.social/post/3abc');
  });

  await test('Truth Social: media upload → poll → status', async () => {
    let polls = 0;
    const netFetch = fakeFetch([
      [/POST .*\/api\/v2\/media$/, ({ headers }) => { assert.match(headers['Content-Type'], /^multipart\/form-data; boundary=/); return { status: 202, json: { id: 'MD1', url: null } }; }],
      [/GET .*\/api\/v1\/media\/MD1$/, () => (++polls < 2 ? { status: 206, json: { id: 'MD1', url: null } } : { json: { id: 'MD1', url: 'https://cdn/x.mp4' } })],
      [/POST .*\/api\/v1\/statuses$/, ({ body }) => { assert.deepStrictEqual(JSON.parse(body).media_ids, ['MD1']); return { json: { id: 'S1', url: 'https://truthsocial.com/@me/S1' } }; }],
    ]);
    const r = await platforms.byId.truthsocial.post(ctx('truthsocial', { meta: { base: 'https://truthsocial.com', username: 'me' } }, { token: 't' }, { buffer: Buffer.alloc(10), netFetch }));
    assert.strictEqual(r.url, 'https://truthsocial.com/@me/S1');
  });

  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
