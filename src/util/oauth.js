// Loopback OAuth helper: opens the system browser, listens on 127.0.0.1:<port>
// for the redirect and returns the callback query parameters.
const http = require('http');
const crypto = require('crypto');

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function pkce(encoding = 'base64url') {
  const verifier = b64url(crypto.randomBytes(48)); // 64 chars from [A-Za-z0-9-_]
  const digest = crypto.createHash('sha256').update(verifier).digest();
  const challenge = encoding === 'hex' ? digest.toString('hex') : b64url(digest);
  return { verifier, challenge };
}

const randomState = () => b64url(crypto.randomBytes(24));

const PAGE = (title, msg) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:system-ui;background:#111;color:#eee;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><h2>${title}</h2><p>${msg}</p></div></body>`;

/**
 * @param {object} o
 * @param {string} o.authUrl   full authorization URL (including state)
 * @param {number} o.port
 * @param {string} o.state
 * @param {(url:string)=>any} o.openExternal
 * @returns {Promise<URLSearchParams>}
 */
function runLoopbackFlow({ authUrl, port, state, openExternal, timeoutMs = 5 * 60 * 1000 }) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      server.close();
      err ? reject(err) : resolve(val);
    };
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      const q = u.searchParams;
      if (!q.has('state') && !q.has('error') && !q.has('code')) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (q.get('error')) {
        res.end(PAGE('Connection failed', 'You can close this tab and return to Reel Poster.'));
        finish(new Error(`Authorization failed: ${q.get('error')} ${q.get('error_description') || ''}`.trim()));
      } else if (q.get('state') !== state) {
        res.end(PAGE('Connection failed', 'State mismatch. Please try again.'));
        finish(new Error('OAuth state mismatch'));
      } else {
        res.end(PAGE('Account connected ✓', 'You can close this tab and return to Reel Poster.'));
        finish(null, q);
      }
    });
    server.on('error', (err) =>
      finish(new Error(`Could not listen on 127.0.0.1:${port} for the OAuth callback (${err.code || err.message}). ` +
        'Change the callback port in Settings.')));
    const timer = setTimeout(() => finish(new Error('Timed out waiting for authorization (5 min).')), timeoutMs);
    server.listen(port, '127.0.0.1', () => openExternal(authUrl));
  });
}

module.exports = { pkce, randomState, runLoopbackFlow };
