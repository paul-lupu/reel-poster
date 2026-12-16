// Persistent app state (state.json) + secrets (secrets.json, encrypted with the
// OS keychain via Electron safeStorage when available).
const fs = require('fs');
const path = require('path');

const DEFAULT_SETTINGS = {
  gapMinMinutes: 30,
  gapMaxMinutes: 60,
  oauthPort: 8765,
  closeToTray: true,
  xClientId: '',
  xScopes: 'tweet.read tweet.write users.read media.write offline.access',
  tiktokClientKey: '',
  metaAppId: '',
};
// Settings fields that live in the encrypted secrets file instead of state.json.
const SECRET_SETTINGS = ['xClientSecret', 'tiktokClientSecret', 'metaAppSecret'];

function writeAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

class Store {
  /**
   * @param {string} dir directory for data files
   * @param {{isEncryptionAvailable():boolean, encryptString(s):Buffer, decryptString(b):string}|null} crypto
   */
  constructor(dir, crypto = null) {
    this.dir = dir;
    this.crypto = crypto;
    this.stateFile = path.join(dir, 'state.json');
    this.secretsFile = path.join(dir, 'secrets.json');
    fs.mkdirSync(dir, { recursive: true });
    this.state = { settings: { ...DEFAULT_SETTINGS }, accounts: [], posts: [], jobs: [], platformLast: {} };
    this.secrets = {};
    this.load();
  }

  load() {
    if (fs.existsSync(this.stateFile)) {
      const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      this.state = { ...this.state, ...s, settings: { ...DEFAULT_SETTINGS, ...(s.settings || {}) } };
    }
    if (fs.existsSync(this.secretsFile)) {
      const wrap = JSON.parse(fs.readFileSync(this.secretsFile, 'utf8'));
      if (wrap.encrypted) {
        if (!this.crypto?.isEncryptionAvailable()) throw new Error('Secrets are encrypted but the OS keychain is unavailable.');
        this.secrets = JSON.parse(this.crypto.decryptString(Buffer.from(wrap.data, 'base64')));
      } else {
        this.secrets = wrap.data || {};
      }
    }
  }

  save() {
    writeAtomic(this.stateFile, JSON.stringify(this.state, null, 2));
  }

  saveSecrets() {
    const json = JSON.stringify(this.secrets);
    const wrap = this.crypto?.isEncryptionAvailable()
      ? { encrypted: true, data: this.crypto.encryptString(json).toString('base64') }
      : { encrypted: false, data: this.secrets };
    writeAtomic(this.secretsFile, JSON.stringify(wrap));
  }

  get encrypted() {
    return !!this.crypto?.isEncryptionAvailable();
  }

  // ---- settings ----
  getSettings() {
    const s = { ...this.state.settings };
    for (const k of SECRET_SETTINGS) s[k] = this.secrets.__settings?.[k] || '';
    return s;
  }

  /** Settings safe to send to the UI (secret values replaced by booleans). */
  getPublicSettings() {
    const s = { ...this.state.settings };
    for (const k of SECRET_SETTINGS) s['has_' + k] = !!this.secrets.__settings?.[k];
    return s;
  }

  updateSettings(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (SECRET_SETTINGS.includes(k)) {
        if (v === undefined || v === null || v === '') continue; // blank = keep existing
        this.secrets.__settings = { ...(this.secrets.__settings || {}), [k]: v };
      } else if (k in DEFAULT_SETTINGS) {
        this.state.settings[k] = v;
      }
    }
    const st = this.state.settings;
    st.gapMinMinutes = Math.max(0, Number(st.gapMinMinutes) || 0);
    st.gapMaxMinutes = Math.max(st.gapMinMinutes, Number(st.gapMaxMinutes) || 0);
    st.oauthPort = Number(st.oauthPort) || DEFAULT_SETTINGS.oauthPort;
    this.save();
    this.saveSecrets();
  }

  clearSecretSetting(k) {
    if (this.secrets.__settings) delete this.secrets.__settings[k];
    this.saveSecrets();
  }

  // ---- account secrets ----
  getAccountSecrets(id) {
    return this.secrets[id] || {};
  }

  setAccountSecrets(id, val) {
    this.secrets[id] = { ...(this.secrets[id] || {}), ...val };
    this.saveSecrets();
  }

  deleteAccountSecrets(id) {
    delete this.secrets[id];
    this.saveSecrets();
  }
}

module.exports = { Store, DEFAULT_SETTINGS, SECRET_SETTINGS };
