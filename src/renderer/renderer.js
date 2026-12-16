/* global api */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const graphemes = (s) => [...new Intl.Segmenter().segment(s || '')].length;

let S = null; // latest state from main
const selected = new Set(); // selected account ids in composer
let video = null; // {path, name, size, media}
const overrides = {}; // platform -> text
let settingsLoaded = false;

const PLATFORM_LIMITS = {
  instagram: { maxSec: 15 * 60, minSec: 3, maxMB: 300, note: 'Reels: 3 s – 15 min, ≤ 300 MB' },
  tiktok: { maxSec: 10 * 60, maxMB: 4000, note: 'Max duration depends on the account' },
  x: { maxSec: 140, maxMB: 512, note: 'Most accounts: ≤ 2 min 20 s' },
  bluesky: { maxSec: 180, maxMB: 100, note: '≤ 3 min, ≤ 100 MB' },
  truthsocial: { maxMB: 99, note: '' },
};

function toast(msg, kind = 'ok') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), kind === 'err' ? 8000 : 3500);
}

const label = (pid) => S?.platforms.find((p) => p.id === pid)?.label || pid;
const accName = (a) => (a ? (a.label ? `${a.label} (${a.name})` : a.name) : '(removed account)');

function fmtTime(ts) {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return sameDay ? t : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${t}`;
}

function rel(ts) {
  const diff = ts - Date.now();
  const m = Math.round(Math.abs(diff) / 60000);
  const txt = m < 1 ? '<1 min' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
  return diff >= 0 ? `in ${txt}` : `${txt} ago`;
}

const fmtDur = (s) => (s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${s.toFixed(1)}s`);

// ---------------- tabs ----------------
$$('.tab').forEach((b) => b.addEventListener('click', () => {
  $$('.tab').forEach((x) => x.classList.toggle('active', x === b));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${b.dataset.tab}`));
}));
const goTab = (name) => $(`.tab[data-tab="${name}"]`).click();

// ---------------- compose ----------------
$('#pickVideo').addEventListener('click', pickVideo);
$('#videoBox').addEventListener('click', (e) => { if (e.target.id === 'changeVideo') pickVideo(); });

async function pickVideo() {
  try {
    const v = await api.pickVideo();
    if (v) {
      video = v;
      renderVideo();
    }
  } catch (e) {
    toast(e.message, 'err');
  }
}

function renderVideo() {
  $('#videoEmpty').classList.toggle('hidden', !!video);
  $('#videoInfo').classList.toggle('hidden', !video);
  if (!video) return;
  const m = video.media;
  const bits = [`${(video.size / 1048576).toFixed(1)} MB`];
  if (m?.duration) bits.push(fmtDur(m.duration));
  if (m?.width) bits.push(`${m.width}×${m.height}`);
  $('#videoInfo').innerHTML = `<div class="vname">🎬 ${esc(video.name)}</div>
    <div class="muted small">${esc(bits.join(' · '))}</div>
    <div class="muted small path">${esc(video.path)}</div>
    <button id="changeVideo">Change…</button>`;
  renderWarnings();
}

function selectedPlatforms() {
  if (!S) return [];
  return [...new Set(S.accounts.filter((a) => selected.has(a.id)).map((a) => a.platform))];
}

function renderWarnings() {
  const out = [];
  if (video) {
    const mb = video.size / 1048576;
    const dur = video.media?.duration;
    for (const p of selectedPlatforms()) {
      const L = PLATFORM_LIMITS[p];
      if (!L) continue;
      if (L.maxMB && mb > L.maxMB) out.push(`${label(p)}: file is ${mb.toFixed(0)} MB (limit ${L.maxMB} MB)`);
      if (dur && L.maxSec && dur > L.maxSec) out.push(`${label(p)}: video is ${fmtDur(dur)} (${L.note})`);
      if (dur && L.minSec && dur < L.minSec) out.push(`${label(p)}: video is shorter than ${L.minSec}s`);
    }
    if (video.media && video.media.width > video.media.height) out.push('Video is landscape — Reels/TikTok expect vertical 9:16.');
  }
  $('#videoWarnings').innerHTML = out.map((w) => `<div class="warn">⚠ ${esc(w)}</div>`).join('');
}

function renderCaptionCounters() {
  const cap = $('#caption').value;
  const n = graphemes(cap);
  const issues = [];
  for (const p of selectedPlatforms()) {
    const lim = S.platforms.find((x) => x.id === p).captionLimit;
    const text = (overrides[p] || '').trim() ? overrides[p] : cap;
    if (graphemes(text) > lim) issues.push(`${label(p)} ${lim}`);
  }
  $('#captionCount').innerHTML = `${n} chars` + (issues.length ? ` · <span class="bad">too long for ${esc(issues.join(', '))}</span>` : '');
  for (const ta of $$('#overrides textarea')) {
    const p = ta.dataset.platform;
    const lim = S.platforms.find((x) => x.id === p).captionLimit;
    const len = graphemes(ta.value.trim() ? ta.value : cap);
    const c = $(`[data-count="${p}"]`);
    c.textContent = `${len}/${lim}${ta.value.trim() ? '' : ' (using main caption)'}`;
    c.classList.toggle('bad', len > lim);
  }
}
$('#caption').addEventListener('input', renderCaptionCounters);

function renderOverrides() {
  const plats = selectedPlatforms();
  const box = $('#overrides');
  const existing = new Set($$('#overrides textarea').map((t) => t.dataset.platform));
  if (plats.length === existing.size && plats.every((p) => existing.has(p))) return renderCaptionCounters();
  box.innerHTML = plats.length
    ? plats.map((p) => `<div class="ovr"><div class="row between"><span class="pbadge ${p}">${esc(label(p))}</span><span class="small muted" data-count="${p}"></span></div>
      <textarea rows="3" data-platform="${p}" placeholder="Leave empty to use the main caption">${esc(overrides[p] || '')}</textarea></div>`).join('')
    : '<p class="muted small">Select accounts first.</p>';
  for (const ta of $$('#overrides textarea')) {
    ta.addEventListener('input', () => { overrides[ta.dataset.platform] = ta.value; renderCaptionCounters(); });
  }
  renderCaptionCounters();
}

function renderAccountPicker() {
  const box = $('#accountPicker');
  if (!S.accounts.length) {
    box.innerHTML = '<p class="muted">No accounts yet. <a href="#" id="goAccounts">Add accounts →</a></p>';
    $('#goAccounts').onclick = (e) => { e.preventDefault(); goTab('accounts'); };
    return;
  }
  for (const id of [...selected]) if (!S.accounts.some((a) => a.id === id)) selected.delete(id);
  const groups = S.platforms.map((p) => ({ p, accs: S.accounts.filter((a) => a.platform === p.id) })).filter((g) => g.accs.length);
  box.innerHTML = groups.map(({ p, accs }) => {
    const all = accs.every((a) => selected.has(a.id));
    return `<div class="pgroup">
      <label class="check pghead"><input type="checkbox" data-group="${p.id}" ${all ? 'checked' : ''}/> <span class="pbadge ${p.id}">${esc(p.label)}</span>
        <span class="muted small">${accs.length} account${accs.length > 1 ? 's' : ''}</span></label>
      <div class="pgaccs">${accs.map((a) => `<label class="check"><input type="checkbox" data-acc="${a.id}" ${selected.has(a.id) ? 'checked' : ''}/> ${esc(accName(a))}</label>`).join('')}</div>
    </div>`;
  }).join('');
  for (const cb of $$('input[data-acc]', box)) cb.onchange = () => { cb.checked ? selected.add(cb.dataset.acc) : selected.delete(cb.dataset.acc); composeChanged(); };
  for (const cb of $$('input[data-group]', box)) {
    cb.onchange = () => {
      for (const a of S.accounts.filter((x) => x.platform === cb.dataset.group)) cb.checked ? selected.add(a.id) : selected.delete(a.id);
      composeChanged();
    };
  }
}

function composeChanged() {
  renderAccountPicker();
  renderOverrides();
  renderWarnings();
  renderPreview();
}

$('#selectAll').onclick = (e) => { e.preventDefault(); S.accounts.forEach((a) => selected.add(a.id)); composeChanged(); };
$('#selectNone').onclick = (e) => { e.preventDefault(); selected.clear(); composeChanged(); };
$$('input[name="when"]').forEach((r) => r.addEventListener('change', renderPreview));
$('#startAt').addEventListener('change', () => { $('input[name="when"][value="later"]').checked = true; renderPreview(); });

function renderPreview() {
  if (!S) return;
  const { gapMinMinutes: lo, gapMaxMinutes: hi } = S.settings;
  const lines = [];
  for (const p of selectedPlatforms()) {
    const n = S.accounts.filter((a) => a.platform === p && selected.has(a.id)).length;
    const pending = S.jobs.filter((j) => j.platform === p && (j.status === 'queued' || j.status === 'running')).length;
    let txt = `<b>${esc(label(p))}</b>: ${n} account${n > 1 ? 's' : ''}`;
    if (n > 1) txt += ` — spread over ~${fmtSpan((n - 1) * lo)}–${fmtSpan((n - 1) * hi)}`;
    if (pending) txt += ` <span class="muted">(after ${pending} already queued)</span>`;
    lines.push(`<div>${txt}</div>`);
  }
  $('#schedulePreview').innerHTML = lines.length
    ? lines.join('') + `<div class="muted small">Random ${lo}–${hi} min between accounts on the same platform, random order. Platforms run in parallel.</div>`
    : '';
}
const fmtSpan = (min) => (min < 60 ? `${min} min` : `${(min / 60).toFixed(min % 60 ? 1 : 0)} h`);

$('#enqueue').addEventListener('click', async () => {
  const msg = $('#composeMsg');
  msg.textContent = '';
  if (!video) return toast('Choose a video first.', 'err');
  if (!selected.size) return toast('Select at least one account.', 'err');
  let startAt;
  if ($('input[name="when"]:checked').value === 'later') {
    startAt = new Date($('#startAt').value).getTime();
    if (!startAt) return toast('Pick a start time.', 'err');
  }
  const caption = $('#caption').value;
  const ov = {};
  for (const p of selectedPlatforms()) if ((overrides[p] || '').trim()) ov[p] = overrides[p];
  for (const p of selectedPlatforms()) {
    const lim = S.platforms.find((x) => x.id === p).captionLimit;
    if (graphemes(ov[p] || caption) > lim) return toast(`Caption too long for ${label(p)} (${lim} max). Customize it per platform.`, 'err');
  }
  try {
    const n = await api.enqueue({ videoPath: video.path, caption, overrides: ov, accountIds: [...selected], startAt, media: video.media });
    toast(`Queued ${n} post${n > 1 ? 's' : ''}.`);
    video = null;
    renderVideo();
    $('#caption').value = '';
    for (const k of Object.keys(overrides)) delete overrides[k];
    $$('#overrides textarea').forEach((t) => { t.value = ''; });
    renderCaptionCounters();
    goTab('queue');
  } catch (e) {
    toast(e.message, 'err');
  }
});

// ---------------- queue ----------------
const STATUS = { queued: 'Scheduled', running: 'Posting', done: 'Posted', failed: 'Failed', canceled: 'Canceled' };

function renderQueue() {
  const box = $('#queue');
  const active = S.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
  const badge = $('#queueBadge');
  badge.textContent = active;
  badge.classList.toggle('hidden', !active);

  if (!S.jobs.length) {
    box.innerHTML = '<p class="muted">Nothing queued.</p>';
    return;
  }
  const posts = [...S.posts].sort((a, b) => b.createdAt - a.createdAt);
  box.innerHTML = posts.map((post) => {
    const jobs = S.jobs.filter((j) => j.postId === post.id)
      .sort((a, b) => (a.startedAt || a.scheduledAt) - (b.startedAt || b.scheduledAt));
    if (!jobs.length) return '';
    const name = post.videoPath.split(/[\\/]/).pop();
    const hasQueued = jobs.some((j) => j.status === 'queued');
    const done = jobs.filter((j) => j.status === 'done').length;
    return `<div class="card post">
      <div class="row between">
        <div><div class="vname">🎬 ${esc(name)}</div><div class="muted small caption">${esc((post.caption || '').slice(0, 160)) || '<i>no caption</i>'}</div></div>
        <div class="row"><span class="muted small">${done}/${jobs.length} posted</span>
          ${hasQueued ? `<button class="small-btn danger" data-cancel-post="${post.id}">Cancel remaining</button>` : ''}</div>
      </div>
      <table class="jobs"><tbody>${jobs.map((j) => jobRow(j)).join('')}</tbody></table>
    </div>`;
  }).join('');
}

function jobRow(j) {
  const acc = S.accounts.find((a) => a.id === j.accountId);
  let when = '';
  if (j.status === 'queued') when = `${fmtTime(j.scheduledAt)} <span class="muted">(${j.scheduledAt <= Date.now() ? 'any moment' : rel(j.scheduledAt)})</span>`;
  else if (j.startedAt) when = fmtTime(j.startedAt);
  let detail = '';
  if (j.status === 'running') detail = `<span class="spinner"></span> ${esc(j.progress || '')}`;
  if (j.status === 'failed') detail = `<span class="bad">${esc(j.error)}</span>`;
  if (j.status === 'done' && j.url) detail = `<a href="#" data-open="${esc(j.url)}">View post ↗</a>`;
  let actions = '';
  if (j.status === 'queued') actions = `<button class="small-btn" data-cancel="${j.id}">Cancel</button>`;
  if (j.status === 'failed' || j.status === 'canceled') actions = `<button class="small-btn" data-retry="${j.id}">Retry</button>`;
  return `<tr class="st-${j.status}">
    <td><span class="pbadge ${j.platform}">${esc(label(j.platform))}</span></td>
    <td>${esc(accName(acc))}</td>
    <td><span class="pill ${j.status}">${STATUS[j.status]}</span></td>
    <td class="when">${when}</td>
    <td class="detail">${detail}</td>
    <td class="actions">${actions}</td></tr>`;
}

$('#queue').addEventListener('click', async (e) => {
  const t = e.target;
  try {
    if (t.dataset.open) { e.preventDefault(); await api.openExternal(t.dataset.open); }
    if (t.dataset.cancel) await api.cancelJob(t.dataset.cancel);
    if (t.dataset.retry) await api.retryJob(t.dataset.retry);
    if (t.dataset.cancelPost && confirm('Cancel all remaining scheduled posts for this video?')) await api.cancelPost(t.dataset.cancelPost);
  } catch (err) {
    toast(err.message, 'err');
  }
});
$('#clearFinished').onclick = () => api.clearFinished().catch((e) => toast(e.message, 'err'));

// ---------------- accounts ----------------
function renderAccounts() {
  $('#accountsWarn').innerHTML = S.encrypted ? ''
    : '<div class="warn">⚠ OS keychain not available — tokens are stored unencrypted in the app data folder.</div>';
  for (const list of $$('.acc-list')) {
    const pid = list.dataset.list;
    const accs = S.accounts.filter((a) => a.platform === pid);
    list.innerHTML = accs.length ? accs.map((a) => `<div class="acc" data-id="${a.id}">
      <div class="acc-main"><b>${esc(a.name)}</b>
        ${a.meta?.pageName ? `<span class="muted small">Page: ${esc(a.meta.pageName)}</span>` : ''}
        ${a.meta?.base && a.meta.base !== 'https://truthsocial.com' ? `<span class="muted small">${esc(a.meta.base)}</span>` : ''}
        <input class="acc-label" placeholder="nickname (optional)" value="${esc(a.label || '')}" />
        ${pid === 'tiktok' ? `<select class="privacy" title="TikTok privacy">${S.tiktokPrivacyLevels.map((l) => `<option ${a.options?.privacyLevel === l ? 'selected' : ''}>${l}</option>`).join('')}</select>` : ''}
      </div>
      <div class="acc-actions"><span class="test-result small muted"></span>
        <button class="small-btn" data-test="${a.id}">Test</button>
        <button class="small-btn danger" data-remove="${a.id}">Remove</button></div>
    </div>`).join('') : '<p class="muted small">No accounts.</p>';
  }
}

$('#tab-accounts').addEventListener('click', async (e) => {
  const t = e.target;
  if (t.dataset.test) {
    const out = $('.test-result', t.closest('.acc'));
    out.textContent = 'Testing…';
    out.className = 'test-result small muted';
    try {
      out.textContent = await api.testAccount(t.dataset.test);
      out.className = 'test-result small good';
    } catch (err) {
      out.textContent = err.message;
      out.className = 'test-result small bad';
    }
  }
  if (t.dataset.remove) {
    const a = S.accounts.find((x) => x.id === t.dataset.remove);
    if (confirm(`Remove ${a.name}? Its scheduled posts will be canceled.`)) await api.removeAccount(a.id);
  }
  if (t.dataset.connect) {
    const pid = t.dataset.connect;
    const card = t.closest('.platform-card');
    const fields = {};
    for (const inp of $$('[data-field]', card)) fields[inp.dataset.field] = inp.value;
    const orig = t.textContent;
    t.disabled = true;
    t.textContent = S.platforms.find((p) => p.id === pid).connectKind === 'oauth' ? 'Waiting for browser…' : 'Connecting…';
    try {
      const added = await api.connectAccount(pid, fields);
      toast(`Added ${added.join(', ')}`);
      for (const inp of $$('[data-field]', card)) inp.value = '';
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      t.disabled = false;
      t.textContent = orig;
    }
  }
});

$('#tab-accounts').addEventListener('change', (e) => {
  const acc = e.target.closest('.acc');
  if (!acc) return;
  if (e.target.classList.contains('acc-label')) api.updateAccount(acc.dataset.id, { label: e.target.value.trim() });
  if (e.target.classList.contains('privacy')) api.updateAccount(acc.dataset.id, { options: { privacyLevel: e.target.value } });
});

// ---------------- settings ----------------
const SETTING_FIELDS = ['gapMinMinutes', 'gapMaxMinutes', 'oauthPort', 'xClientId', 'xScopes', 'tiktokClientKey', 'metaAppId'];
const SECRET_FIELDS = ['xClientSecret', 'tiktokClientSecret', 'metaAppSecret'];

function loadSettingsForm() {
  const s = S.settings;
  for (const k of SETTING_FIELDS) $(`#s-${k}`).value = s[k] ?? '';
  $('#s-closeToTray').checked = !!s.closeToTray;
  renderSettingsStatus();
}

function renderSettingsStatus() {
  for (const k of SECRET_FIELDS) $(`#has-${k}`).textContent = S.settings[`has_${k}`] ? '(saved)' : '(not set)';
  $('#ru-x').textContent = S.redirectUris.x;
  $('#ru-tiktok').textContent = S.redirectUris.tiktok;
  $('#encStatus').textContent = S.encrypted ? '🔒 Tokens are encrypted with your OS keychain.' : '⚠ OS keychain unavailable — tokens stored unencrypted.';
}

$('#saveSettings').onclick = async () => {
  const patch = {};
  for (const k of SETTING_FIELDS) patch[k] = $(`#s-${k}`).value.trim();
  for (const k of ['gapMinMinutes', 'gapMaxMinutes', 'oauthPort']) patch[k] = Number(patch[k]);
  patch.closeToTray = $('#s-closeToTray').checked;
  for (const k of SECRET_FIELDS) patch[k] = $(`#s-${k}`).value.trim();
  if (patch.gapMaxMinutes < patch.gapMinMinutes) return toast('Max gap must be ≥ min gap.', 'err');
  try {
    await api.saveSettings(patch);
    for (const k of SECRET_FIELDS) $(`#s-${k}`).value = '';
    S = await api.getState();
    loadSettingsForm();
    renderPreview();
    toast('Settings saved.');
  } catch (e) {
    toast(e.message, 'err');
  }
};

$$('code[id^="ru-"]').forEach((c) => c.addEventListener('click', () => {
  navigator.clipboard.writeText(c.textContent);
  toast('Copied.');
}));

// ---------------- state ----------------
function render() {
  renderAccountPicker();
  renderOverrides();
  renderWarnings();
  renderPreview();
  renderQueue();
  renderAccounts();
  renderSettingsStatus();
  if (!settingsLoaded) {
    loadSettingsForm();
    settingsLoaded = true;
  }
}

let lastAccountsKey = '';
api.onState((s) => {
  S = s;
  // Only rebuild account-dependent views when accounts change (keeps inputs/focus stable during uploads).
  const key = JSON.stringify(s.accounts) + JSON.stringify(s.settings);
  if (key !== lastAccountsKey) {
    lastAccountsKey = key;
    render();
  } else {
    renderQueue();
    renderPreview();
  }
});

(async () => {
  S = await api.getState();
  lastAccountsKey = JSON.stringify(S.accounts) + JSON.stringify(S.settings);
  render();
  setInterval(() => S && renderQueue(), 15000);
})();
