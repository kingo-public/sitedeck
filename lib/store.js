'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');
const SITES_FILE = path.join(DATA_DIR, 'sites.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const ACTIVITY_FILE = path.join(DATA_DIR, 'activity.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret.json');
const BROADCASTS_FILE = path.join(DATA_DIR, 'broadcasts.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');
const FINGERPRINTS_FILE = path.join(DATA_DIR, 'fingerprints.json');
const FIREWALL_FILE = path.join(DATA_DIR, 'firewall.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const OPERATIONS_FILE = path.join(DATA_DIR, 'operations.json');
const SITES_DIR = process.env.SITES_DIR || path.join(DATA_DIR, 'sites');

const MAX_VERSIONS = 20;
const MAX_ACTIVITY = 200;
const MAX_BROADCASTS = 50;
const MAX_LOGS = 3000;
const MAX_FINGERPRINTS = 1500;
const MAX_STAT_DAYS = 90;
const MAX_DAILY_VISITORS = 3000;
const MAX_DAILY_PATHS = 200;
const MAX_DAILY_REFERERS = 100;
const REPORT_TZ = process.env.REPORT_TZ || 'Asia/Shanghai';

const ASSET_EXTENSIONS = new Set([
  '.css', '.js', '.mjs', '.map', '.png', '.jpg', '.jpeg', '.gif', '.svg',
  '.webp', '.avif', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.mp3',
  '.mp4', '.webm', '.txt', '.xml', '.json', '.pdf',
]);

const DEFAULT_SETTINGS = {
  siteTitle: '托管在这里的页面',
  siteDescription: '',
  showIndex: true,
  footerText: 'SiteDeck',
};

const DEFAULT_FIREWALL = {
  enabled: true,
  ipBlacklist: [],
  ipWhitelist: [],
  pathBlocklist: [],
  uaBlocklist: [],
  rateLimit: { enabled: false, maxPerMinute: 120 },
  humanCheck: { enabled: false, provider: 'pow', mode: 'all', sites: [], difficulty: 5 },
  php: { allowNetwork: true },
};

const DEFAULT_OPERATIONS = {
  maintenance: {
    enabled: false,
    title: '站点维护中',
    message: '我们正在进行维护，请稍后回来。',
    allowAdmin: true,
  },
  redirects: [],
  headers: [],
};

let admin = null;
let sites = [];
let sessions = {};
let settings = { ...DEFAULT_SETTINGS };
let activity = [];
let secret = null;
let broadcasts = [];
let visitorLogs = [];
let fingerprints = {};
let firewall = JSON.parse(JSON.stringify(DEFAULT_FIREWALL));
let viewsDirty = false;
let viewsTimer = null;
let logsDirty = false;
let logsTimer = null;
let fingerprintsDirty = false;
let fingerprintsTimer = null;
let stats = { days: {} };
let statsDirty = false;
let statsTimer = null;
let operations = normalizeOperations(DEFAULT_OPERATIONS);

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}

function newVersionId() {
  return `v-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
}

function dirSize(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) {
      try { total += fs.statSync(full).size; } catch {}
    }
  }
  return total;
}

function detectEntry(files) {
  const list = files.map((f) => (typeof f === 'string' ? f : f.path));
  const pick = (re) => list.find((p) => re.test(p));
  return (
    pick(/^index\.php$/i)
    || pick(/^index\.html?$/i)
    || list.find((p) => /\.html?$/i.test(p) && !/^404\.html?$/i.test(p))
    || list.find((p) => /\.php$/i.test(p))
    || pick(/^404\.html?$/i)
    || 'index.html'
  );
}

function siteDir(slug) {
  return path.join(SITES_DIR, slug);
}

function versionDir(slug, versionId) {
  return path.join(SITES_DIR, slug, 'versions', versionId);
}

function updateCurrentLink(slug, versionId) {
  const dir = siteDir(slug);
  ensureDir(dir);
  const link = path.join(dir, 'current');
  try { fs.rmSync(link, { force: true }); } catch {}
  fs.symlinkSync(path.join('versions', versionId), link, 'dir');
}

function writeVersionFiles(slug, versionId, files) {
  const dir = versionDir(slug, versionId);
  ensureDir(dir);
  try { fs.chmodSync(dir, 0o755); } catch {}
  try {
    for (const f of files) {
      const dest = path.join(dir, f.path);
      ensureDir(path.dirname(dest));
      fs.writeFileSync(dest, f.data);
      // Hosted PHP runs as an unprivileged user and only needs read access.
      try { fs.chmodSync(dest, 0o644); } catch {}
    }
  } catch (err) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    throw err;
  }
  return dir;
}

function listVersionFiles(slug, versionId) {
  const dir = versionDir(slug, versionId);
  const out = [];
  const walk = (current, prefix) => {
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

// ---------- migration of pre-versioning sites ----------

function migrateSite(site) {
  const slug = site.slug;
  const dir = siteDir(slug);
  ensureDir(dir);

  if (!Array.isArray(site.versions) || site.versions.length === 0) {
    const vid = 'v1';
    const vdir = versionDir(slug, vid);
    ensureDir(vdir);

    // Move legacy files (if any) into versions/v1
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
    for (const entry of entries) {
      if (entry.name === 'versions' || entry.name === 'current') continue;
      const src = path.join(dir, entry.name);
      const dest = path.join(vdir, entry.name);
      try { fs.renameSync(src, dest); } catch {}
    }

    const files = listVersionFiles(slug, vid);
    const entry = site.entry || detectEntry(files);
    const version = {
      id: vid,
      createdAt: site.createdAt || new Date().toISOString(),
      note: '初始版本',
      entry,
      files,
      size: dirSize(vdir),
    };
    site.versions = [version];
    site.currentVersion = vid;
    site.entry = entry;
    site.files = files;
    site.size = version.size;
  }

  // Normalise fields added after the first release
  if (!site.visibility) site.visibility = 'public';
  if (typeof site.php !== 'boolean') {
    site.php = (site.files || []).some((p) => /\.php$/i.test(p));
  }
  if (typeof site.views !== 'number') site.views = 0;
  if (!('lastViewedAt' in site)) site.lastViewedAt = null;
  if (!('password' in site)) site.password = null;

  // Make sure the current link points at the active version
  const current = site.versions.find((v) => v.id === site.currentVersion) || site.versions[0];
  if (current) {
    site.currentVersion = current.id;
    site.entry = site.entry || current.entry;
    site.files = current.files;
    site.size = current.size;
    try {
      const link = path.join(dir, 'current');
      let ok = false;
      try {
        ok = fs.readlinkSync(link) === path.join('versions', current.id);
      } catch {}
      if (!ok) updateCurrentLink(slug, current.id);
    } catch {}
  }
}

function init() {
  ensureDir(DATA_DIR);
  ensureDir(SITES_DIR);

  admin = readJson(ADMIN_FILE, null);
  sites = readJson(SITES_FILE, []);
  if (!Array.isArray(sites)) sites = [];
  sessions = readJson(SESSIONS_FILE, {});
  if (!sessions || typeof sessions !== 'object') sessions = {};

  const now = Date.now();
  let changed = false;
  for (const [token, s] of Object.entries(sessions)) {
    if (!s || !s.expiresAt || s.expiresAt <= now) {
      delete sessions[token];
      changed = true;
    }
  }
  if (changed) writeJson(SESSIONS_FILE, sessions);

  const loadedSettings = readJson(SETTINGS_FILE, null);
  settings = { ...DEFAULT_SETTINGS, ...(loadedSettings && typeof loadedSettings === 'object' ? loadedSettings : {}) };
  if (!loadedSettings) writeJson(SETTINGS_FILE, settings);

  const loadedActivity = readJson(ACTIVITY_FILE, []);
  activity = Array.isArray(loadedActivity) ? loadedActivity.slice(0, MAX_ACTIVITY) : [];

  const loadedSecret = readJson(SECRET_FILE, null);
  if (loadedSecret && typeof loadedSecret.key === 'string' && loadedSecret.key.length >= 32) {
    secret = loadedSecret.key;
  } else {
    secret = crypto.randomBytes(32).toString('hex');
    writeJson(SECRET_FILE, { key: secret, createdAt: new Date().toISOString() });
  }

  const loadedBroadcasts = readJson(BROADCASTS_FILE, []);
  broadcasts = Array.isArray(loadedBroadcasts) ? loadedBroadcasts : [];

  const loadedLogs = readJson(LOGS_FILE, []);
  visitorLogs = Array.isArray(loadedLogs) ? loadedLogs.slice(0, MAX_LOGS) : [];

  const loadedFingerprints = readJson(FINGERPRINTS_FILE, {});
  fingerprints = loadedFingerprints && typeof loadedFingerprints === 'object' ? loadedFingerprints : {};

  const loadedFirewall = readJson(FIREWALL_FILE, null);
  firewall = mergeFirewall(loadedFirewall);
  if (!loadedFirewall) writeJson(FIREWALL_FILE, firewall);

  const loadedStats = readJson(STATS_FILE, null);
  if (loadedStats && loadedStats.days && typeof loadedStats.days === 'object') {
    stats = { days: {} };
    for (const [date, day] of Object.entries(loadedStats.days)) {
      stats.days[date] = normalizeDay(day);
    }
  } else {
    // Bootstrap daily aggregates from the existing visitor log buffer.
    stats = { days: {} };
    for (let i = visitorLogs.length - 1; i >= 0; i--) recordStat(visitorLogs[i], true);
    statsDirty = false;
    writeJson(STATS_FILE, stats);
  }

  const loadedOperations = readJson(OPERATIONS_FILE, null);
  operations = normalizeOperations(loadedOperations || DEFAULT_OPERATIONS);
  if (!loadedOperations) writeJson(OPERATIONS_FILE, operations);

  let sitesChanged = false;
  for (const site of sites) {
    const before = JSON.stringify(site);
    migrateSite(site);
    if (JSON.stringify(site) !== before) sitesChanged = true;
  }
  if (sitesChanged) writeJson(SITES_FILE, sites);
}

// ---------- admin ----------

function getAdmin() {
  return admin;
}

function hasAdmin() {
  return Boolean(admin);
}

function setAdmin(record) {
  admin = record;
  writeJson(ADMIN_FILE, admin);
}

// ---------- settings ----------

function getSettings() {
  return { ...settings };
}

function saveSettings(patch) {
  settings = { ...settings, ...patch };
  writeJson(SETTINGS_FILE, settings);
  return { ...settings };
}

function getSecret() {
  return secret;
}

// ---------- sites ----------

function listSites() {
  return sites.map((s) => ({ ...s, url: `/s/${s.slug}/` }));
}

function getSite(slug) {
  return sites.find((s) => s.slug === slug) || null;
}

function slugExists(slug) {
  return sites.some((s) => s.slug === slug);
}

function createSite({ slug, title, entry, files, visibility = 'public', php = false }) {
  const now = new Date().toISOString();
  const versionId = newVersionId();
  const vdir = writeVersionFiles(slug, versionId, files);
  const filePaths = files.map((f) => f.path);
  const size = dirSize(vdir);

  const version = {
    id: versionId,
    createdAt: now,
    note: '初始版本',
    entry,
    files: filePaths,
    size,
  };

  const record = {
    slug,
    title,
    entry,
    files: filePaths,
    size,
    visibility,
    password: null,
    php,
    views: 0,
    lastViewedAt: null,
    createdAt: now,
    updatedAt: now,
    currentVersion: versionId,
    versions: [version],
  };

  try {
    sites.push(record);
    updateCurrentLink(slug, versionId);
    writeJson(SITES_FILE, sites);
  } catch (err) {
    const idx = sites.indexOf(record);
    if (idx !== -1) sites.splice(idx, 1);
    try { fs.rmSync(siteDir(slug), { recursive: true, force: true }); } catch {}
    throw err;
  }
  return record;
}

function addVersion(slug, { files, entry, note }) {
  const site = getSite(slug);
  if (!site) return null;
  const now = new Date().toISOString();
  const versionId = newVersionId();
  const vdir = writeVersionFiles(slug, versionId, files);
  const filePaths = files.map((f) => f.path);
  const size = dirSize(vdir);

  const version = {
    id: versionId,
    createdAt: now,
    note: String(note || '').slice(0, 120),
    entry,
    files: filePaths,
    size,
  };

  site.versions.push(version);
  site.currentVersion = versionId;
  site.entry = entry;
  site.files = filePaths;
  site.size = size;
  site.updatedAt = now;

  // Keep the newest MAX_VERSIONS versions; never prune the active one.
  const removed = [];
  while (site.versions.length > MAX_VERSIONS) {
    const idx = site.versions.findIndex((v) => v.id !== site.currentVersion);
    if (idx === -1) break;
    const [old] = site.versions.splice(idx, 1);
    removed.push(old);
  }

  try {
    updateCurrentLink(slug, versionId);
    writeJson(SITES_FILE, sites);
  } catch (err) {
    throw err;
  }
  for (const old of removed) {
    try { fs.rmSync(versionDir(slug, old.id), { recursive: true, force: true }); } catch {}
  }
  return { site, version };
}

function activateVersion(slug, versionId) {
  const site = getSite(slug);
  if (!site) return { error: 'site_not_found' };
  const version = site.versions.find((v) => v.id === versionId);
  if (!version) return { error: 'version_not_found' };
  site.currentVersion = version.id;
  site.entry = version.entry;
  site.files = version.files;
  site.size = version.size;
  site.updatedAt = new Date().toISOString();
  updateCurrentLink(slug, version.id);
  writeJson(SITES_FILE, sites);
  return { site, version };
}

function deleteVersion(slug, versionId) {
  const site = getSite(slug);
  if (!site) return { error: 'site_not_found' };
  if (site.versions.length <= 1) return { error: 'last_version' };
  const idx = site.versions.findIndex((v) => v.id === versionId);
  if (idx === -1) return { error: 'version_not_found' };
  const [removed] = site.versions.splice(idx, 1);
  if (removed.id === site.currentVersion) {
    const next = site.versions.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    site.currentVersion = next.id;
    site.entry = next.entry;
    site.files = next.files;
    site.size = next.size;
    updateCurrentLink(slug, next.id);
  }
  site.updatedAt = new Date().toISOString();
  writeJson(SITES_FILE, sites);
  try { fs.rmSync(versionDir(slug, removed.id), { recursive: true, force: true }); } catch {}
  return { site, removed };
}

function updateSite(slug, patch) {
  const site = getSite(slug);
  if (!site) return null;
  Object.assign(site, patch);
  if (patch.entry) {
    const current = (site.versions || []).find((v) => v.id === site.currentVersion);
    if (current) current.entry = patch.entry;
  }
  site.updatedAt = new Date().toISOString();
  writeJson(SITES_FILE, sites);
  return site;
}

function deleteSite(slug) {
  const idx = sites.findIndex((s) => s.slug === slug);
  if (idx === -1) return false;
  sites.splice(idx, 1);
  writeJson(SITES_FILE, sites);
  try { fs.rmSync(siteDir(slug), { recursive: true, force: true }); } catch {}
  return true;
}

// ---------- activity ----------

function recordActivity(action, slug, detail) {
  activity.unshift({
    at: new Date().toISOString(),
    action,
    slug: slug || null,
    detail: String(detail || '').slice(0, 200),
  });
  if (activity.length > MAX_ACTIVITY) activity.length = MAX_ACTIVITY;
  writeJson(ACTIVITY_FILE, activity);
}

function listActivity(limit = 30) {
  return activity.slice(0, limit);
}

// ---------- view counter (debounced write) ----------

function flushViews() {
  if (viewsTimer) {
    clearTimeout(viewsTimer);
    viewsTimer = null;
  }
  if (viewsDirty) {
    viewsDirty = false;
    writeJson(SITES_FILE, sites);
  }
}

function incrementViews(slug) {
  const site = getSite(slug);
  if (!site) return;
  site.views = (site.views || 0) + 1;
  site.lastViewedAt = new Date().toISOString();
  viewsDirty = true;
  if (!viewsTimer) {
    viewsTimer = setTimeout(flushViews, 2000);
    if (typeof viewsTimer.unref === 'function') viewsTimer.unref();
  }
}

// ---------- sessions ----------

function createSession(token, data) {
  sessions[token] = data;
  writeJson(SESSIONS_FILE, sessions);
}

function getSession(token) {
  if (!token) return null;
  const s = sessions[token];
  if (!s) return null;
  if (!s.expiresAt || s.expiresAt <= Date.now()) {
    delete sessions[token];
    writeJson(SESSIONS_FILE, sessions);
    return null;
  }
  return s;
}

function deleteSession(token) {
  if (!token || !(token in sessions)) return;
  delete sessions[token];
  writeJson(SESSIONS_FILE, sessions);
}

function deleteOtherSessions(keepToken) {
  for (const token of Object.keys(sessions)) {
    if (token !== keepToken) delete sessions[token];
  }
  writeJson(SESSIONS_FILE, sessions);
}

// ---------- broadcasts ----------

function newBroadcastId() {
  return `bc-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function publicBroadcast(b) {
  const { dismissed, ...rest } = b;
  return { ...rest, dismissedCount: Array.isArray(dismissed) ? dismissed.length : 0 };
}

function listBroadcasts() {
  return broadcasts.map(publicBroadcast);
}

function getBroadcast(id) {
  return broadcasts.find((b) => b.id === id) || null;
}

function createBroadcast(data) {
  if (broadcasts.length >= MAX_BROADCASTS) return { error: 'too_many' };
  const now = new Date().toISOString();
  const record = {
    id: newBroadcastId(),
    type: data.type,
    title: data.title,
    message: data.message,
    linkText: data.linkText || '',
    linkUrl: data.linkUrl || '',
    scope: data.scope || 'all',
    closable: Boolean(data.closable),
    active: data.active !== false,
    createdAt: now,
    updatedAt: now,
    dismissed: [],
  };
  broadcasts.unshift(record);
  writeJson(BROADCASTS_FILE, broadcasts);
  return { broadcast: record };
}

function updateBroadcast(id, patch) {
  const b = getBroadcast(id);
  if (!b) return null;
  Object.assign(b, patch, { updatedAt: new Date().toISOString() });
  writeJson(BROADCASTS_FILE, broadcasts);
  return b;
}

function deleteBroadcast(id) {
  const idx = broadcasts.findIndex((b) => b.id === id);
  if (idx === -1) return false;
  broadcasts.splice(idx, 1);
  writeJson(BROADCASTS_FILE, broadcasts);
  return true;
}

function dismissBroadcast(id, vid) {
  const b = getBroadcast(id);
  if (!b) return { error: 'not_found' };
  if (!b.closable) return { error: 'not_closable' };
  if (!Array.isArray(b.dismissed)) b.dismissed = [];
  if (!b.dismissed.includes(vid)) {
    b.dismissed.push(vid);
    if (b.dismissed.length > 5000) b.dismissed = b.dismissed.slice(-5000);
    writeJson(BROADCASTS_FILE, broadcasts);
  }
  return { ok: true };
}

function activeBroadcastsFor(site, vid) {
  return broadcasts
    .filter((b) => b.active && (b.scope === 'all' || b.scope === site))
    .filter((b) => !(b.closable && Array.isArray(b.dismissed) && b.dismissed.includes(vid)))
    .map((b) => ({
      id: b.id,
      type: b.type,
      title: b.title,
      message: b.message,
      linkText: b.linkText || '',
      linkUrl: b.linkUrl || '',
      closable: Boolean(b.closable),
    }));
}

// ---------- visitor logs ----------

function appendVisitorLog(entry) {
  visitorLogs.unshift(entry);
  if (visitorLogs.length > MAX_LOGS) visitorLogs.length = MAX_LOGS;
  recordStat(entry);
  logsDirty = true;
  if (!logsTimer) {
    logsTimer = setTimeout(flushLogs, 800);
    if (typeof logsTimer.unref === 'function') logsTimer.unref();
  }
}

function flushLogs() {
  if (logsTimer) {
    clearTimeout(logsTimer);
    logsTimer = null;
  }
  if (logsDirty) {
    logsDirty = false;
    writeJson(LOGS_FILE, visitorLogs);
  }
}

function listVisitorLogs({ limit = 100, offset = 0, site = '', q = '' } = {}) {
  let arr = visitorLogs;
  if (site) arr = arr.filter((l) => l.site === site);
  const needle = String(q || '').trim().toLowerCase();
  if (needle) {
    arr = arr.filter((l) => [l.ip, l.path, l.ua, l.vid, l.referer, l.method, String(l.status)]
      .some((v) => String(v || '').toLowerCase().includes(needle)));
  }
  const total = arr.length;
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const off = Math.max(Number(offset) || 0, 0);
  return { logs: arr.slice(off, off + lim), total, limit: lim, offset: off };
}

function attachVidToRecentLog(site, ip, path, vid) {
  const now = Date.now();
  for (const l of visitorLogs) {
    const at = new Date(l.at).getTime();
    if (now - at > 120000) break;
    if (l.site === site && l.ip === ip && !l.vid
      && String(l.path || '').split('?')[0] === String(path || '')) {
      l.vid = vid;
      return true;
    }
  }
  return false;
}

// ---------- fingerprints ----------

function setFingerprint(vid, data) {
  if (!vid) return;
  fingerprints[vid] = { ...(fingerprints[vid] || {}), ...(data || {}), updatedAt: new Date().toISOString() };
  const keys = Object.keys(fingerprints);
  if (keys.length > MAX_FINGERPRINTS) {
    keys.sort((a, b) => String(fingerprints[a].updatedAt).localeCompare(String(fingerprints[b].updatedAt)));
    for (const k of keys.slice(0, keys.length - MAX_FINGERPRINTS)) delete fingerprints[k];
  }
  fingerprintsDirty = true;
  if (!fingerprintsTimer) {
    fingerprintsTimer = setTimeout(flushFingerprints, 1000);
    if (typeof fingerprintsTimer.unref === 'function') fingerprintsTimer.unref();
  }
}

function flushFingerprints() {
  if (fingerprintsTimer) {
    clearTimeout(fingerprintsTimer);
    fingerprintsTimer = null;
  }
  if (fingerprintsDirty) {
    fingerprintsDirty = false;
    writeJson(FINGERPRINTS_FILE, fingerprints);
  }
}

function getFingerprint(vid) {
  return vid && fingerprints[vid] ? fingerprints[vid] : null;
}

// ---------- firewall ----------

function mergeFirewall(input) {
  const src = input && typeof input === 'object' ? input : {};
  const asArray = (v) => (Array.isArray(v)
    ? v.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean).slice(0, 300)
    : []);
  return {
    enabled: src.enabled !== false,
    ipBlacklist: asArray(src.ipBlacklist),
    ipWhitelist: asArray(src.ipWhitelist),
    pathBlocklist: asArray(src.pathBlocklist),
    uaBlocklist: asArray(src.uaBlocklist),
    rateLimit: {
      enabled: Boolean(src.rateLimit && src.rateLimit.enabled),
      maxPerMinute: Math.min(Math.max(Number(src.rateLimit && src.rateLimit.maxPerMinute) || 120, 1), 100000),
    },
    humanCheck: (() => {
      const hc = src.humanCheck && typeof src.humanCheck === 'object' ? src.humanCheck : {};
      const providers = ['pow', 'cap', 'recaptcha', 'hcaptcha', 'turnstile'];
      const provider = providers.includes(hc.provider) ? hc.provider : 'pow';
      const key = (obj, name) => String(obj && obj[name] ? obj[name] : '').trim().slice(0, 200);
      const rc = hc.recaptcha && typeof hc.recaptcha === 'object' ? hc.recaptcha : {};
      const hcpt = hc.hcaptcha && typeof hc.hcaptcha === 'object' ? hc.hcaptcha : {};
      const ts = hc.turnstile && typeof hc.turnstile === 'object' ? hc.turnstile : {};
      return {
        enabled: Boolean(hc.enabled),
        provider,
        mode: hc.mode === 'selected' ? 'selected' : 'all',
        sites: asArray(hc.sites),
        // The built-in proof-of-work is always forced to the highest difficulty.
        difficulty: 5,
        recaptcha: {
          siteKey: key(rc, 'siteKey'),
          secretKey: key(rc, 'secretKey'),
          version: rc.version === 'v3' ? 'v3' : 'v2',
          score: Math.min(Math.max(Number(rc.score) || 0.5, 0), 1),
        },
        hcaptcha: {
          siteKey: key(hcpt, 'siteKey'),
          secretKey: key(hcpt, 'secretKey'),
        },
        turnstile: {
          siteKey: key(ts, 'siteKey'),
          secretKey: key(ts, 'secretKey'),
        },
      };
    })(),
    php: {
      allowNetwork: !(src.php && src.php.allowNetwork === false),
    },
  };
}

function getFirewall() {
  return JSON.parse(JSON.stringify(firewall));
}

function saveFirewall(patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const merged = {
    ...firewall,
    ...p,
    rateLimit: { ...firewall.rateLimit, ...(p.rateLimit || {}) },
    humanCheck: {
      ...firewall.humanCheck,
      ...(p.humanCheck || {}),
      recaptcha: { ...firewall.humanCheck.recaptcha, ...((p.humanCheck && p.humanCheck.recaptcha) || {}) },
      hcaptcha: { ...firewall.humanCheck.hcaptcha, ...((p.humanCheck && p.humanCheck.hcaptcha) || {}) },
      turnstile: { ...firewall.humanCheck.turnstile, ...((p.humanCheck && p.humanCheck.turnstile) || {}) },
    },
    php: { ...firewall.php, ...(p.php || {}) },
  };
  firewall = mergeFirewall(merged);
  writeJson(FIREWALL_FILE, firewall);
  return getFirewall();
}

// ---------- daily report aggregates ----------

const reportDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: REPORT_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hour12: false,
});

function reportDateParts(date) {
  const map = {};
  for (const part of reportDateFmt.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  let hour = Number(map.hour);
  if (!Number.isFinite(hour)) hour = 0;
  if (hour === 24) hour = 0;
  return { date: `${map.year}-${map.month}-${map.day}`, hour };
}

function parseUA(ua) {
  const s = String(ua || '');
  let browser = '未知';
  if (/Edg\//.test(s)) browser = 'Edge';
  else if (/OPR\//.test(s)) browser = 'Opera';
  else if (/Firefox\//.test(s)) browser = 'Firefox';
  else if (/Chrome\//.test(s)) browser = 'Chrome';
  else if (/Safari\//.test(s)) browser = 'Safari';
  else if (/curl\//i.test(s)) browser = 'curl';
  else if (/bot|crawler|spider/i.test(s)) browser = 'Bot';

  let os = '未知';
  if (/Windows NT/.test(s)) os = 'Windows';
  else if (/Android/.test(s)) os = 'Android';
  else if (/iPhone|iPad|iPod/.test(s)) os = 'iOS';
  else if (/Mac OS X/.test(s)) os = 'macOS';
  else if (/Linux/.test(s)) os = 'Linux';
  return { browser, os };
}

function emptyDay() {
  return {
    pageviews: 0,
    requests: 0,
    blocked: 0,
    visitors: {},
    hours: Array(24).fill(0),
    paths: {},
    referers: {},
    browsers: {},
    os: {},
    blockedReasons: {},
    statuses: {},
  };
}

function normalizeDay(input) {
  const day = emptyDay();
  if (!input || typeof input !== 'object') return day;
  day.pageviews = Number(input.pageviews) || 0;
  day.requests = Number(input.requests) || 0;
  day.blocked = Number(input.blocked) || 0;
  day.visitors = input.visitors && typeof input.visitors === 'object' ? input.visitors : {};
  day.hours = Array.isArray(input.hours) && input.hours.length === 24
    ? input.hours.map((n) => Number(n) || 0)
    : Array(24).fill(0);
  for (const key of ['paths', 'referers', 'browsers', 'os', 'blockedReasons', 'statuses']) {
    const src = input[key] && typeof input[key] === 'object' ? input[key] : {};
    day[key] = {};
    for (const [k, v] of Object.entries(src)) day[key][k] = Number(v) || 0;
  }
  return day;
}

function isPageView(entry) {
  if (entry.method !== 'GET' && entry.method !== 'HEAD') return false;
  if (!entry.status || entry.status >= 300) return false;
  if (entry.blocked) return false;
  const p = String(entry.path || '/').split('?')[0];
  return !ASSET_EXTENSIONS.has(path.extname(p).toLowerCase());
}

function bump(map, key, limit) {
  if (key in map) {
    map[key] += 1;
    return;
  }
  if (Object.keys(map).length < limit) map[key] = 1;
}

function recordStat(entry, skipSchedule) {
  if (!entry || !entry.at) return;
  const when = new Date(entry.at);
  if (Number.isNaN(when.getTime())) return;
  const { date, hour } = reportDateParts(when);
  let day = stats.days[date];
  if (!day) day = stats.days[date] = emptyDay();

  day.requests += 1;
  const statusKey = String(entry.status || 0);
  day.statuses[statusKey] = (day.statuses[statusKey] || 0) + 1;

  if (entry.blocked) {
    day.blocked += 1;
    bump(day.blockedReasons, String(entry.blocked), 50);
  } else if (isPageView(entry)) {
    day.pageviews += 1;
    day.hours[hour] = (day.hours[hour] || 0) + 1;
    const vkey = entry.vid
      ? String(entry.vid).slice(0, 64)
      : crypto.createHash('sha1').update(`${entry.ip}|${entry.ua}`).digest('hex').slice(0, 16);
    if (vkey in day.visitors || Object.keys(day.visitors).length < MAX_DAILY_VISITORS) day.visitors[vkey] = 1;
    const p = String(entry.path || '/').split('?')[0].slice(0, 200);
    bump(day.paths, p, MAX_DAILY_PATHS);
    let ref = '直接访问';
    try {
      if (entry.referer) {
        const h = new URL(entry.referer).host;
        if (h) ref = h.slice(0, 100);
      }
    } catch {}
    bump(day.referers, ref, MAX_DAILY_REFERERS);
    const ua = parseUA(entry.ua);
    bump(day.browsers, ua.browser, 30);
    bump(day.os, ua.os, 30);
  }

  if (skipSchedule) return;
  statsDirty = true;
  if (!statsTimer) {
    statsTimer = setTimeout(flushStats, 1500);
    if (typeof statsTimer.unref === 'function') statsTimer.unref();
  }
}

function flushStats() {
  if (statsTimer) {
    clearTimeout(statsTimer);
    statsTimer = null;
  }
  if (!statsDirty) return;
  statsDirty = false;
  const keys = Object.keys(stats.days).sort();
  if (keys.length > MAX_STAT_DAYS) {
    for (const k of keys.slice(0, keys.length - MAX_STAT_DAYS)) delete stats.days[k];
  }
  writeJson(STATS_FILE, stats);
}

function mergeCounts(target, src) {
  for (const [k, v] of Object.entries(src || {})) {
    target[k] = (target[k] || 0) + (Number(v) || 0);
  }
}

function topN(map, n) {
  return Object.entries(map || {})
    .map(([name, value]) => ({ name, value: Number(value) || 0 }))
    .sort((a, b) => b.value - a.value || a.name.localeCompare(b.name))
    .slice(0, n);
}

function windowSummary(endDate, days) {
  const end = new Date(`${endDate}T12:00:00Z`);
  const res = { pageviews: 0, requests: 0, blocked: 0, visitors: new Set() };
  for (let i = 0; i < days; i++) {
    const { date } = reportDateParts(new Date(end.getTime() - i * 86400000));
    const day = stats.days[date];
    if (!day) continue;
    res.pageviews += day.pageviews;
    res.requests += day.requests;
    res.blocked += day.blocked;
    for (const v of Object.keys(day.visitors)) res.visitors.add(v);
  }
  return {
    pageviews: res.pageviews,
    requests: res.requests,
    blocked: res.blocked,
    visitors: res.visitors.size,
  };
}

function getReports({ days = 14 } = {}) {
  const range = Math.min(Math.max(Number(days) || 14, 1), 90);
  const now = new Date();
  const today = reportDateParts(now).date;
  const dates = [];
  for (let i = range - 1; i >= 0; i--) {
    dates.push(reportDateParts(new Date(now.getTime() - i * 86400000)).date);
  }

  const trend = dates.map((date) => {
    const day = stats.days[date];
    return {
      date,
      pageviews: day ? day.pageviews : 0,
      visitors: day ? Object.keys(day.visitors).length : 0,
      requests: day ? day.requests : 0,
      blocked: day ? day.blocked : 0,
    };
  });

  const agg = {
    pageviews: 0,
    requests: 0,
    blocked: 0,
    visitors: new Set(),
    hours: Array(24).fill(0),
    paths: {},
    referers: {},
    browsers: {},
    os: {},
    blockedReasons: {},
    statuses: {},
  };
  for (const date of dates) {
    const day = stats.days[date];
    if (!day) continue;
    agg.pageviews += day.pageviews;
    agg.requests += day.requests;
    agg.blocked += day.blocked;
    for (const v of Object.keys(day.visitors)) agg.visitors.add(v);
    for (let h = 0; h < 24; h++) agg.hours[h] += day.hours[h] || 0;
    mergeCounts(agg.paths, day.paths);
    mergeCounts(agg.referers, day.referers);
    mergeCounts(agg.browsers, day.browsers);
    mergeCounts(agg.os, day.os);
    mergeCounts(agg.blockedReasons, day.blockedReasons);
    mergeCounts(agg.statuses, day.statuses);
  }

  return {
    generatedAt: new Date().toISOString(),
    timezone: REPORT_TZ,
    range: { days: range, from: dates[0], to: dates[dates.length - 1] },
    today: windowSummary(today, 1),
    last7: windowSummary(today, 7),
    last30: windowSummary(today, 30),
    totals: {
      pageviews: agg.pageviews,
      visitors: agg.visitors.size,
      requests: agg.requests,
      blocked: agg.blocked,
    },
    trend,
    hours: agg.hours,
    topPaths: topN(agg.paths, 12),
    referers: topN(agg.referers, 10),
    browsers: topN(agg.browsers, 10),
    os: topN(agg.os, 10),
    blockedReasons: topN(agg.blockedReasons, 10),
    statuses: topN(agg.statuses, 10),
  };
}

// ---------- site operations (maintenance / redirects / custom headers) ----------

function normalizeOperations(input) {
  const src = input && typeof input === 'object' ? input : {};
  const m = src.maintenance && typeof src.maintenance === 'object' ? src.maintenance : {};

  const redirects = (Array.isArray(src.redirects) ? src.redirects : []).slice(0, 100).map((r) => ({
    id: String(r && r.id ? r.id : crypto.randomBytes(4).toString('hex')).slice(0, 40),
    from: String(r && r.from ? r.from : '').trim().slice(0, 300),
    to: String(r && r.to ? r.to : '').trim().slice(0, 500),
    status: [301, 302, 307, 308].includes(Number(r && r.status)) ? Number(r.status) : 302,
    enabled: !(r && r.enabled === false),
  })).filter((r) => r.from && r.to);

  const headers = (Array.isArray(src.headers) ? src.headers : []).slice(0, 50).map((h) => ({
    id: String(h && h.id ? h.id : crypto.randomBytes(4).toString('hex')).slice(0, 40),
    name: String(h && h.name ? h.name : '').trim().slice(0, 80),
    value: String(h && h.value ? h.value : '').trim().slice(0, 500),
    enabled: !(h && h.enabled === false),
  })).filter((h) => h.name);

  return {
    maintenance: {
      enabled: Boolean(m.enabled),
      title: String(m.title || '站点维护中').trim().slice(0, 80) || '站点维护中',
      message: String(m.message || '').trim().slice(0, 500),
      allowAdmin: m.allowAdmin !== false,
    },
    redirects,
    headers,
  };
}

function getOperations() {
  return JSON.parse(JSON.stringify(operations));
}

function saveOperations(patch) {
  const src = patch && typeof patch === 'object' ? patch : {};
  const merged = {
    maintenance: { ...operations.maintenance, ...(src.maintenance || {}) },
    redirects: src.redirects !== undefined ? src.redirects : operations.redirects,
    headers: src.headers !== undefined ? src.headers : operations.headers,
  };
  operations = normalizeOperations(merged);
  writeJson(OPERATIONS_FILE, operations);
  return getOperations();
}

// ---------- file-level operations on the current version ----------

function readVersionFiles(slug, versionId) {
  const dir = versionDir(slug, versionId);
  const files = [];
  const walk = (current, prefix) => {
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        try {
          files.push({ path: rel, data: fs.readFileSync(full) });
        } catch {}
      }
    }
  };
  walk(dir, '');
  return files;
}

function listCurrentFiles(slug) {
  const site = getSite(slug);
  if (!site) return null;
  const files = readVersionFiles(slug, site.currentVersion)
    .map((f) => ({ path: f.path, size: f.data.length }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { site, files };
}

function updateSiteFiles(slug, { files = [], removePaths = [], note = '' }) {
  const site = getSite(slug);
  if (!site) return { error: 'site_not_found' };

  const current = readVersionFiles(slug, site.currentVersion);
  const removeSet = new Set(removePaths);
  const map = new Map();
  for (const f of current) {
    if (!removeSet.has(f.path)) map.set(f.path, f.data);
  }
  for (const f of files) map.set(f.path, f.data);

  const merged = [...map.entries()].map(([p, data]) => ({ path: p, data }));
  if (!merged.some((f) => /\.(html?|php)$/i.test(f.path))) return { error: 'no_entry' };

  let entry = site.entry;
  if (!map.has(entry) || !/\.(html?|php)$/i.test(entry) || /^404\.html?$/i.test(entry)) {
    entry = detectEntry(merged);
  }
  if (!/\.(html?|php)$/i.test(entry) || /^404\.html?$/i.test(entry)) return { error: 'no_entry' };

  const result = addVersion(slug, {
    files: merged,
    entry,
    note: note || `文件变更（上传 ${files.length} 个 / 删除 ${removePaths.length} 个）`,
  });
  if (!result) return { error: 'site_not_found' };
  return result;
}

function flushAll() {
  flushViews();
  flushLogs();
  flushFingerprints();
  flushStats();
}

module.exports = {
  DATA_DIR,
  SITES_DIR,
  MAX_VERSIONS,
  init,
  getAdmin,
  hasAdmin,
  setAdmin,
  getSettings,
  saveSettings,
  getSecret,
  listSites,
  getSite,
  slugExists,
  createSite,
  addVersion,
  activateVersion,
  deleteVersion,
  updateSite,
  deleteSite,
  versionDir,
  recordActivity,
  listActivity,
  incrementViews,
  flushViews,
  flushAll,
  createSession,
  getSession,
  deleteSession,
  deleteOtherSessions,
  listBroadcasts,
  getBroadcast,
  createBroadcast,
  updateBroadcast,
  deleteBroadcast,
  dismissBroadcast,
  activeBroadcastsFor,
  appendVisitorLog,
  flushLogs,
  listVisitorLogs,
  attachVidToRecentLog,
  setFingerprint,
  getFingerprint,
  getFirewall,
  saveFirewall,
  getReports,
  getOperations,
  saveOperations,
  readVersionFiles,
  listCurrentFiles,
  updateSiteFiles,
};
