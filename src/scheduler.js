// Job queue with per-platform staggering.
//
// Rules:
//  * Each (post, account) pair is one job.
//  * Jobs on DIFFERENT platforms run independently (in parallel).
//  * Jobs on the SAME platform run one at a time, and each one starts a random
//    gap (settings.gapMinMinutes..gapMaxMinutes) after the previous one on that
//    platform started. The gap is drawn when the job is queued and kept with it
//    (job.gapMs), so if a job starts late (app was closed, a slow upload), the
//    following jobs are pushed back to keep their gaps.
//  * The account order within a platform is shuffled for every post.
const crypto = require('crypto');
const { EventEmitter } = require('events');

const MIN = 60 * 1000;
const uid = () => crypto.randomUUID();

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

class Scheduler extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./store').Store} o.store
   * @param {(job, ctx) => Promise<{url?:string}>} o.runJob  performs the actual upload
   * @param {() => number} [o.now]
   * @param {() => number} [o.random]  0..1
   */
  constructor({ store, runJob, now = Date.now, random = Math.random }) {
    super();
    this.store = store;
    this.runJob = runJob;
    this.now = now;
    this.random = random;
    this.timer = null;
  }

  get jobs() {
    return this.store.state.jobs;
  }

  start(intervalMs = 5000) {
    // Anything "running" when the app died may or may not have been posted.
    for (const j of this.jobs) {
      if (j.status === 'running') {
        j.status = 'failed';
        j.finishedAt = this.now();
        j.error = 'Interrupted: the app closed during the upload. Check the account before retrying, it may have been posted.';
      }
    }
    this.store.save();
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.tick();
  }

  stop() {
    clearInterval(this.timer);
  }

  changed() {
    this.store.save();
    this.emit('change');
  }

  randomGapMs() {
    const { gapMinMinutes, gapMaxMinutes } = this.store.state.settings;
    const lo = gapMinMinutes * MIN;
    const hi = gapMaxMinutes * MIN;
    return Math.round(lo + this.random() * (hi - lo));
  }

  queuedOn(platform) {
    return this.jobs
      .filter((j) => j.platform === platform && j.status === 'queued')
      .sort((a, b) => a.scheduledAt - b.scheduledAt);
  }

  /** Time of the latest start (actual or scheduled) on a platform, or null. */
  lastAnchor(platform) {
    let t = this.store.state.platformLast[platform] ?? null;
    for (const j of this.jobs) {
      if (j.platform !== platform) continue;
      if (j.status === 'queued') t = Math.max(t ?? 0, j.scheduledAt);
      if (j.status === 'running') t = Math.max(t ?? 0, j.startedAt);
    }
    return t;
  }

  /** Next slot on a platform for a job with the given gap and earliest start. */
  slot(platform, gapMs, notBefore) {
    const anchor = this.lastAnchor(platform);
    const earliest = Math.max(this.now(), notBefore || 0);
    return anchor == null ? earliest : Math.max(earliest, anchor + gapMs);
  }

  /**
   * @param {object} p
   * @param {string} p.videoPath
   * @param {string} p.caption
   * @param {Record<string,string>} [p.overrides]  per-platform caption overrides
   * @param {string[]} p.accountIds
   * @param {number} [p.startAt]  epoch ms
   * @param {object} [p.media]   probe result (width/height/duration)
   */
  enqueue({ videoPath, caption, overrides = {}, accountIds, startAt, media = null }) {
    const accounts = this.store.state.accounts.filter((a) => accountIds.includes(a.id));
    if (!accounts.length) throw new Error('Select at least one account.');
    const post = { id: uid(), videoPath, caption, overrides, media, createdAt: this.now() };
    this.store.state.posts.push(post);

    const byPlatform = {};
    for (const a of accounts) (byPlatform[a.platform] ||= []).push(a);

    const created = [];
    for (const [platform, accs] of Object.entries(byPlatform)) {
      for (const acc of shuffle(accs)) {
        const gapMs = this.randomGapMs();
        const job = {
          id: uid(),
          postId: post.id,
          accountId: acc.id,
          platform,
          status: 'queued',
          gapMs,
          scheduledAt: this.slot(platform, gapMs, startAt),
          createdAt: this.now(),
        };
        this.jobs.push(job);
        created.push(job);
      }
    }
    this.changed();
    this.tick();
    return { post, jobs: created };
  }

  /** After a job starts at `from`, push later queued jobs on its platform so their gaps hold. */
  reflow(platform, from) {
    let prev = from;
    for (const j of this.queuedOn(platform)) {
      j.scheduledAt = Math.max(j.scheduledAt, prev + j.gapMs);
      prev = j.scheduledAt;
    }
  }

  tick() {
    const now = this.now();
    const platforms = new Set(this.jobs.filter((j) => j.status === 'queued').map((j) => j.platform));
    for (const p of platforms) {
      if (this.jobs.some((j) => j.platform === p && j.status === 'running')) continue;
      const next = this.queuedOn(p)[0];
      if (next && next.scheduledAt <= now) this.execute(next);
    }
  }

  async execute(job) {
    const now = this.now();
    job.status = 'running';
    job.startedAt = now;
    job.progress = 'Starting…';
    delete job.error;
    this.store.state.platformLast[job.platform] = now;
    this.reflow(job.platform, now);
    this.changed();

    let lastEmit = 0;
    const progress = (msg) => {
      job.progress = msg;
      const t = Date.now();
      if (t - lastEmit > 500) {
        lastEmit = t;
        this.emit('change');
      }
    };

    try {
      const res = await this.runJob(job, { progress });
      job.status = 'done';
      job.url = res?.url || null;
      job.progress = null;
      this.emit('job-done', job);
    } catch (err) {
      job.status = 'failed';
      job.error = err.message || String(err);
      job.progress = null;
      this.emit('job-failed', job);
    }
    job.finishedAt = this.now();
    this.changed();
    this.tick();
  }

  retry(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job || !['failed', 'canceled'].includes(job.status)) return;
    job.gapMs = this.randomGapMs();
    job.status = 'queued';
    delete job.error;
    job.scheduledAt = this.slot(job.platform, job.gapMs, 0);
    this.changed();
    this.tick();
  }

  cancel(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job || job.status !== 'queued') return;
    job.status = 'canceled';
    job.finishedAt = this.now();
    this.changed();
  }

  cancelForAccount(accountId) {
    for (const j of this.jobs) if (j.accountId === accountId && j.status === 'queued') j.status = 'canceled';
    this.changed();
  }

  clearFinished() {
    const st = this.store.state;
    st.jobs = st.jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    const live = new Set(st.jobs.map((j) => j.postId));
    st.posts = st.posts.filter((p) => live.has(p.id));
    this.changed();
  }
}

module.exports = { Scheduler, shuffle, MIN };
