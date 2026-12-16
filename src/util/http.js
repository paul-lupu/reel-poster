// Small fetch wrapper: JSON/form bodies, parsed responses, and errors that
// never include query strings (which can carry access tokens).

function safeUrl(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(url).split('?')[0];
  }
}

function summarize(data) {
  if (data == null) return '';
  if (typeof data === 'string') return data.slice(0, 400);
  const e = data.error;
  if (e && typeof e === 'object') {
    return [e.code, e.type, e.error_user_msg || e.message, e.error_subcode && `subcode ${e.error_subcode}`]
      .filter(Boolean).join(' – ');
  }
  if (data.detail || data.title) return [data.title, data.detail].filter(Boolean).join(': ');
  if (Array.isArray(data.errors) && data.errors.length) {
    return data.errors.map((x) => x.message || x.detail || JSON.stringify(x)).join('; ');
  }
  if (data.message) return [data.error, data.message].filter(Boolean).join(': ');
  if (typeof e === 'string') return [e, data.error_description].filter(Boolean).join(': ');
  return JSON.stringify(data).slice(0, 400);
}

class HttpError extends Error {
  constructor(method, url, status, data) {
    super(`${method} ${safeUrl(url)} → HTTP ${status}${data ? `: ${summarize(data)}` : ''}`);
    this.status = status;
    this.data = data;
  }
}

/**
 * @param {string} url
 * @param {object} opts
 * @param {string} [opts.method]
 * @param {object} [opts.headers]
 * @param {any} [opts.json]   JSON body
 * @param {object|FormData} [opts.form]  urlencoded object or FormData
 * @param {any} [opts.body]   raw body
 * @param {Function} [opts.fetchImpl]
 * @returns {Promise<{data:any,status:number,headers:Headers}>}
 */
async function request(url, opts = {}) {
  const { method = 'GET', headers = {}, json, form, body, fetchImpl = fetch, timeoutMs = 10 * 60 * 1000 } = opts;
  const h = { ...headers };
  let b = body;
  if (json !== undefined) {
    h['Content-Type'] = 'application/json';
    b = JSON.stringify(json);
  } else if (form !== undefined) {
    if (typeof FormData !== 'undefined' && form instanceof FormData) {
      b = form;
    } else {
      h['Content-Type'] = 'application/x-www-form-urlencoded';
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(form)) if (v !== undefined && v !== null) p.append(k, String(v));
      b = p.toString();
    }
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, { method, headers: h, body: b, signal: ac.signal });
  } catch (err) {
    throw new Error(`${method} ${safeUrl(url)} failed: ${err.cause?.message || err.message}`);
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) throw new HttpError(method, url, res.status, data);
  return { data, status: res.status, headers: res.headers };
}

async function api(url, opts) {
  return (await request(url, opts)).data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Build a multipart/form-data body by hand (for fetch implementations without FormData support). */
function multipart(fields, file) {
  const boundary = '----reelposter' + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [k, v] of Object.entries(fields || {})) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n` +
      `Content-Type: ${file.contentType}\r\n\r\n`));
    parts.push(file.data);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

module.exports = { request, api, sleep, multipart, HttpError, safeUrl, summarize };
