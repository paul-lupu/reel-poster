// Run: npm test   (plain Node, no Electron needed)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { Scheduler, MIN } = require('../src/scheduler');
const { _facets: facets } = require('../src/platforms/bluesky');

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
  } catch (e) {
    failures++;
    console.log(`✗ ${name}\n  ${e.stack}`);
  }
}

function setup({ accounts, random = Math.random, runJob } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelposter-test-'));
  const store = new Store(dir, null);
  store.state.accounts = accounts;
  let t = Date.UTC(2026, 0, 1, 12);
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const ran = [];
  const sched = new Scheduler({
    store,
    now: clock.now,
    random,
    runJob: runJob || (async (job) => { ran.push({ job, at: clock.now() }); return { url: 'u' }; }),
  });
  return { store, sched, clock, ran };
}

const acc = (id, platform) => ({ id, platform, name: id });
const flush = () => new Promise((r) => setImmediate(r));

(async () => {
  await test('same-platform jobs are staggered 30–60 min; different platforms start together', async () => {
    const accounts = [acc('ig1', 'instagram'), acc('ig2', 'instagram'), acc('ig3', 'instagram'), acc('tt1', 'tiktok'), acc('x1', 'x')];
    const { sched, store } = setup({ accounts });
    const t0 = sched.now();
    sched.enqueue({ videoPath: '/v.mp4', caption: 'hi', accountIds: accounts.map((a) => a.id) });
    await flush();
    const jobs = store.state.jobs;
    const ig = jobs.filter((j) => j.platform === 'instagram').sort((a, b) => a.scheduledAt - b.scheduledAt);
    assert.strictEqual(ig[0].scheduledAt, t0);
    for (let i = 1; i < ig.length; i++) {
      const gap = ig[i].scheduledAt - ig[i - 1].scheduledAt;
      assert(gap >= 30 * MIN && gap <= 60 * MIN, `gap ${gap / MIN} min out of range`);
    }
    assert.strictEqual(jobs.find((j) => j.platform === 'tiktok').scheduledAt, t0);
    assert.strictEqual(jobs.find((j) => j.platform === 'x').scheduledAt, t0);
  });

  await test('runs one job per platform at a time and only when due', async () => {
    const accounts = [acc('a', 'instagram'), acc('b', 'instagram'), acc('c', 'bluesky')];
    const { sched, clock, ran } = setup({ accounts, random: () => 0.5 }); // 45 min gaps
    sched.enqueue({ videoPath: '/v.mp4', caption: '', accountIds: ['a', 'b', 'c'] });
    await flush();
    assert.deepStrictEqual(ran.map((r) => r.job.platform).sort(), ['bluesky', 'instagram']);
    clock.advance(44 * MIN); sched.tick(); await flush();
    assert.strictEqual(ran.length, 2, 'second instagram job must wait');
    clock.advance(1 * MIN); sched.tick(); await flush();
    assert.strictEqual(ran.length, 3);
    assert.strictEqual(ran[2].at - ran[0].at, 45 * MIN);
  });

  await test('a second post queued later lines up behind the first on the same platform', async () => {
    const accounts = [acc('a', 'x'), acc('b', 'x')];
    const { sched, store } = setup({ accounts, random: () => 0 }); // 30 min gaps
    sched.enqueue({ videoPath: '/1.mp4', caption: '', accountIds: ['a', 'b'] });
    sched.enqueue({ videoPath: '/2.mp4', caption: '', accountIds: ['a', 'b'] });
    const times = store.state.jobs.map((j) => j.startedAt || j.scheduledAt).sort((x, y) => x - y);
    const t0 = times[0];
    assert.deepStrictEqual(times.map((t) => (t - t0) / MIN), [0, 30, 60, 90]);
  });

  await test('a recent post on a platform delays the next one by the gap', async () => {
    const accounts = [acc('a', 'x')];
    const { sched, store, clock } = setup({ accounts, random: () => 0 });
    sched.enqueue({ videoPath: '/1.mp4', caption: '', accountIds: ['a'] });
    await flush();
    clock.advance(10 * MIN);
    sched.enqueue({ videoPath: '/2.mp4', caption: '', accountIds: ['a'] });
    const q = store.state.jobs.find((j) => j.status === 'queued');
    assert.strictEqual(q.scheduledAt - store.state.platformLast.x, 30 * MIN);
  });

  await test('a late start pushes later jobs back so gaps are kept (app was closed)', async () => {
    const accounts = [acc('a', 'tiktok'), acc('b', 'tiktok'), acc('c', 'tiktok')];
    const { sched, store, clock, ran } = setup({ accounts, random: () => 0, runJob: async () => new Promise(() => {}) });
    // Don't run anything yet: schedule in the future.
    const start = sched.now() + 60 * MIN;
    sched.enqueue({ videoPath: '/v.mp4', caption: '', accountIds: ['a', 'b', 'c'], startAt: start });
    clock.advance(5 * 60 * MIN); // app "was closed" for 5 hours: all 3 overdue
    sched.tick(); await flush();
    const running = store.state.jobs.filter((j) => j.status === 'running');
    assert.strictEqual(running.length, 1, 'only one may start');
    const queued = store.state.jobs.filter((j) => j.status === 'queued').sort((a, b) => a.scheduledAt - b.scheduledAt);
    assert.strictEqual(queued[0].scheduledAt, sched.now() + 30 * MIN);
    assert.strictEqual(queued[1].scheduledAt, sched.now() + 60 * MIN);
    assert.strictEqual(ran.length, 0);
  });

  await test('scheduled start time is respected', async () => {
    const accounts = [acc('a', 'bluesky')];
    const { sched, clock, ran } = setup({ accounts });
    sched.enqueue({ videoPath: '/v.mp4', caption: '', accountIds: ['a'], startAt: sched.now() + 2 * 60 * MIN });
    await flush();
    assert.strictEqual(ran.length, 0);
    clock.advance(2 * 60 * MIN); sched.tick(); await flush();
    assert.strictEqual(ran.length, 1);
  });

  await test('failures are recorded and retry re-queues with a gap', async () => {
    const accounts = [acc('a', 'x')];
    const { sched, store, clock } = setup({ accounts, random: () => 0, runJob: async () => { throw new Error('boom'); } });
    sched.enqueue({ videoPath: '/v.mp4', caption: '', accountIds: ['a'] });
    await flush(); await flush();
    const j = store.state.jobs[0];
    assert.strictEqual(j.status, 'failed');
    assert.strictEqual(j.error, 'boom');
    clock.advance(5 * MIN);
    sched.retry(j.id);
    assert.strictEqual(j.status, 'queued');
    assert.strictEqual(j.scheduledAt - store.state.platformLast.x, 30 * MIN);
  });

  await test('jobs interrupted by a crash are marked failed on start', async () => {
    const accounts = [acc('a', 'x')];
    const { sched, store } = setup({ accounts });
    store.state.jobs.push({ id: 'j', postId: 'p', accountId: 'a', platform: 'x', status: 'running', startedAt: 1, gapMs: 0, scheduledAt: 1 });
    sched.start(1e9);
    sched.stop();
    assert.strictEqual(store.state.jobs[0].status, 'failed');
    assert.match(store.state.jobs[0].error, /Interrupted/);
  });

  await test('account order is shuffled across posts', async () => {
    const ids = 'abcdefgh'.split('');
    const accounts = ids.map((i) => acc(i, 'instagram'));
    const { sched, store } = setup({ accounts, runJob: async () => new Promise(() => {}) });
    const orders = new Set();
    for (let k = 0; k < 6; k++) {
      const { jobs } = sched.enqueue({ videoPath: '/v.mp4', caption: '', accountIds: ids });
      orders.add(jobs.map((j) => j.accountId).join(''));
    }
    assert(orders.size > 1, 'expected different orders');
    assert(store.state.jobs.length === 48);
  });

  await test('bluesky facets use UTF-8 byte offsets', async () => {
    const text = 'héllo #reels https://example.com/x 🎬 #fyp';
    const f = facets(text);
    const buf = Buffer.from(text, 'utf8');
    const slices = f.map((x) => buf.subarray(x.index.byteStart, x.index.byteEnd).toString('utf8')).sort();
    assert.deepStrictEqual(slices, ['#fyp', '#reels', 'https://example.com/x']);
  });

  await test('secrets are kept out of state.json', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelposter-test-'));
    const store = new Store(dir, null);
    store.updateSettings({ xClientId: 'id123', xClientSecret: 'SECRET-SENTINEL-7' });
    store.setAccountSecrets('acc1', { accessToken: 'TOKEN-SENTINEL-42' });
    const stateText = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
    assert(!stateText.includes('SECRET-SENTINEL-7') && !stateText.includes('TOKEN-SENTINEL-42'));
    const again = new Store(dir, null);
    assert.strictEqual(again.getSettings().xClientSecret, 'SECRET-SENTINEL-7');
    assert.strictEqual(again.getAccountSecrets('acc1').accessToken, 'TOKEN-SENTINEL-42');
    assert.strictEqual(again.getPublicSettings().xClientSecret, undefined);
  });

  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
