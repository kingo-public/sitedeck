'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const store = require('./lib/store');
const phpRuntime = require('./lib/php');
const { hashPassword, verifyPassword, randomToken } = require('./lib/auth');
const { parseMultipart } = require('./lib/multipart');

let Cap = null;
try {
  Cap = require('@cap.js/server');
} catch (err) {
  console.error('cap server module unavailable:', err.message);
}
const cap = Cap ? new Cap({ noFSState: true }) : null;

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 3100;
const VIEWS_DIR = path.join(__dirname, 'views');

const SESSION_COOKIE = 'pc_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const UNLOCK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CLIENT_TAG = '<script src="/_pc/client.js" defer></script>';
const ONLINE_WINDOW_MS = 45 * 1000;

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const MAX_FILES = 50;

const RESERVED_USERNAMES = new Set([
  'setup', 'api', 's', 'health', 'login', 'logout', 'static', 'assets', 'favicon.ico',
]);

const ALLOWED_EXTENSIONS = new Set([
  '.html', '.htm', '.php', '.css', '.js', '.mjs', '.json',
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.avif',
  '.txt', '.md', '.xml', '.pdf',
  '.woff', '.woff2', '.ttf', '.otf',
  '.mp3', '.mp4', '.webm',
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.php': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

// ---------- small helpers ----------

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

function sendNotFoundPage(res) {
  return sendErrorPage(res, 404, '这里没有页面', '地址可能写错了，或者页面已经被删除。');
}

function sendErrorPage(res, status, title, message) {
  return sendHtml(res, status, `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)} · SiteDeck</title><link rel="stylesheet" href="/_pc/assets/app.css"></head>
<body><div class="shell">
<header class="masthead"><a class="brand" href="/">SiteDeck</a><span class="masthead__meta">${status}</span></header>
<main class="notfound"><p class="eyebrow">Error / ${status}</p><h1 class="display">${escapeHtml(title)}</h1>
<p class="lead">${escapeHtml(message)}</p><a class="btn btn--ghost" href="/">返回首页</a></main>
</div></body></html>`);
}

function serveAsset(res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname.slice('/assets/'.length));
  } catch {
    return sendNotFoundPage(res);
  }
  if (!rel || rel.includes('..') || rel.startsWith('/') || rel.includes('\\')) {
    return sendNotFoundPage(res);
  }
  const assetsDir = path.join(VIEWS_DIR, 'assets');
  const target = path.normalize(path.join(assetsDir, rel));
  if (!target.startsWith(assetsDir + path.sep)) return sendNotFoundPage(res);
  fs.readFile(target, (err, data) => {
    if (err) return sendNotFoundPage(res);
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
}

function serveClientScript(res) {
  fs.readFile(path.join(VIEWS_DIR, 'assets', 'client.js'), (err, data) => {
    if (err) return sendNotFoundPage(res);
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Length': data.length,
      'Cache-Control': 'public, max-age=60',
    });
    res.end(data);
  });
}

const CAP_ASSETS = {
  'cap.min.js': { file: '@cap.js/widget/cap.min.js', type: 'text/javascript; charset=utf-8' },
  'cap_wasm_bg.wasm': { file: '@cap.js/wasm/browser/cap_wasm_bg.wasm', type: 'application/wasm' },
  'hashwx.wasm': { file: '@cap.js/wasm/browser/hashwx.wasm', type: 'application/wasm' },
  'pako_inflate.min.js': { file: 'pako/dist/pako_inflate.min.js', type: 'text/javascript; charset=utf-8' },
};

function serveCapAsset(res, pathname) {
  const name = pathname.slice('/_pc/cap/'.length);
  const entry = CAP_ASSETS[name];
  if (!entry) return sendNotFoundPage(res);
  const file = path.join(__dirname, 'node_modules', entry.file);
  fs.readFile(file, (err, data) => {
    if (err) return sendNotFoundPage(res);
    res.writeHead(200, {
      'Content-Type': entry.type,
      'Content-Length': data.length,
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(data);
  });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        const err = new Error('payload too large');
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function httpError(status, error, message) {
  const err = new Error(message);
  err.status = status;
  err.error = error;
  return err;
}

async function readJsonBody(req, limit) {
  let body;
  try {
    body = await readBody(req, limit);
  } catch (err) {
    throw httpError(err.statusCode === 413 ? 413 : 400, 'bad_request', err.statusCode === 413 ? '请求体过大' : '读取请求失败');
  }
  try {
    return JSON.parse(body.toString('utf8') || '{}');
  } catch {
    throw httpError(400, 'invalid_json', '请求格式不正确');
  }
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try { out[key] = decodeURIComponent(val); } catch { out[key] = val; }
    }
  }
  return out;
}

function isSecureRequest(req) {
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function startSession(req, res, username) {
  const token = randomToken(32);
  const now = Date.now();
  store.createSession(token, {
    username,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  });
  const secure = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`,
  );
  return token;
}

function getSession(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const session = store.getSession(token);
  if (!session) return null;
  const admin = store.getAdmin();
  if (!admin || session.username !== admin.username) return null;
  return { token, ...session };
}

function clearSessionCookie(req, res) {
  const secure = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
  );
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const o = new URL(origin);
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim();
    return o.host === host;
  } catch {
    return false;
  }
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.socket.remoteAddress || 'unknown';
}

// ---------- ip / firewall / human check helpers ----------

function normalizeIp(ip) {
  const s = String(ip || '').trim();
  return s.startsWith('::ffff:') ? s.slice(7) : s;
}

function ipv4ToInt(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function ipMatches(ip, rule) {
  const value = normalizeIp(ip);
  const r = normalizeIp(rule);
  if (!r) return false;
  if (r.includes('/')) {
    const [base, bitsStr] = r.split('/');
    const bits = Number(bitsStr);
    const a = ipv4ToInt(value);
    const b = ipv4ToInt(base);
    if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (a & mask) === (b & mask);
  }
  return value === r;
}

function inIpList(ip, list) {
  return (list || []).some((rule) => ipMatches(ip, rule));
}

function matchGlob(pattern, value) {
  const p = String(pattern || '').trim();
  if (!p) return false;
  const v = String(value || '');
  if (p.includes('*') || p.includes('?')) {
    const re = new RegExp('^' + p.split('').map((ch) => {
      if (ch === '*') return '.*';
      if (ch === '?') return '.';
      return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }).join('') + '$', 'i');
    return re.test(v);
  }
  if (p.startsWith('/')) return v.toLowerCase().startsWith(p.toLowerCase());
  return v.toLowerCase().includes(p.toLowerCase());
}

const hostedRate = new Map();

function hostedRateLimited(ip, maxPerMinute) {
  const now = Date.now();
  const key = normalizeIp(ip);
  let arr = hostedRate.get(key) || [];
  arr = arr.filter((t) => now - t < 60000);
  arr.push(now);
  hostedRate.set(key, arr);
  if (hostedRate.size > 10000) {
    for (const [k, v] of hostedRate) {
      if (!v.length || now - v[v.length - 1] > 120000) hostedRate.delete(k);
    }
  }
  return arr.length > maxPerMinute;
}

function hvCookieName(slug) {
  return `pc_hv_${slug}`;
}

function hvValid(req, slug) {
  const cookies = parseCookies(req.headers.cookie || '');
  const raw = cookies[hvCookieName(slug)];
  if (!raw) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;
  const exp = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < Date.now()) return false;
  const expected = crypto.createHmac('sha256', store.getSecret())
    .update(`hv:${slug}:${exp}`)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function issueHvCookie(req, res, slug) {
  const exp = Date.now() + 24 * 3600 * 1000;
  const sig = crypto.createHmac('sha256', store.getSecret())
    .update(`hv:${slug}:${exp}`)
    .digest('base64url');
  const secure = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${hvCookieName(slug)}=${exp}.${sig}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure}`,
  );
}

function issueChallenge(slug, difficulty) {
  const ts = Date.now();
  const rand = crypto.randomBytes(8).toString('hex');
  const sig = crypto.createHmac('sha256', store.getSecret())
    .update(`challenge:${slug}:${ts}:${rand}:${difficulty}`)
    .digest('base64url');
  return `${ts}.${rand}.${difficulty}.${sig}`;
}

function verifyChallenge(challenge, nonce, slug) {
  const parts = String(challenge || '').split('.');
  if (parts.length !== 4) return { ok: false };
  const [tsStr, rand, diffStr, sig] = parts;
  const ts = Number(tsStr);
  const difficulty = Number(diffStr);
  if (!Number.isFinite(ts) || Date.now() - ts > 10 * 60 * 1000 || difficulty < 3 || difficulty > 5) {
    return { ok: false };
  }
  const expected = crypto.createHmac('sha256', store.getSecret())
    .update(`challenge:${slug}:${ts}:${rand}:${difficulty}`)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false };
  const nonceStr = String(nonce || '');
  if (!/^[0-9]{1,12}$/.test(nonceStr)) return { ok: false };
  const hash = crypto.createHash('sha256').update(`${challenge}:${nonceStr}`).digest('hex');
  return { ok: hash.startsWith('0'.repeat(difficulty)) };
}

// ---------- external human check providers ----------

const HC_PROVIDERS = ['pow', 'cap', 'recaptcha', 'hcaptcha', 'turnstile'];
const HC_PROVIDER_LABELS = {
  pow: '内置工作量证明',
  cap: '自建 Cap',
  recaptcha: 'Google reCAPTCHA',
  hcaptcha: 'hCaptcha',
  turnstile: 'Cloudflare Turnstile',
};

async function verifyCaptchaToken(provider, token, hc, ip) {
  const label = HC_PROVIDER_LABELS[provider] || provider;
  const cfg = (hc && hc[provider]) || {};
  if (!cfg.secretKey) return { ok: false, message: `未配置 ${label} Secret Key` };

  const params = { secret: cfg.secretKey, response: token };
  if (ip) params.remoteip = ip;
  let endpoint = '';
  if (provider === 'recaptcha') {
    endpoint = 'https://www.google.com/recaptcha/api/siteverify';
  } else if (provider === 'hcaptcha') {
    endpoint = 'https://api.hcaptcha.com/siteverify';
    if (cfg.siteKey) params.sitekey = cfg.siteKey;
  } else if (provider === 'turnstile') {
    endpoint = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
  } else {
    return { ok: false, message: '不支持的验证方式' };
  }

  let data;
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    data = await resp.json();
  } catch (err) {
    return { ok: false, message: `${label} 服务暂时不可用：${err.message || '请求失败'}` };
  }

  if (!data || data.success !== true) {
    const codes = Array.isArray(data && data['error-codes']) ? data['error-codes'].join(', ') : '';
    return { ok: false, message: `${label} 验证未通过${codes ? '（' + codes + '）' : ''}` };
  }

  if (provider === 'recaptcha' && cfg.version === 'v3') {
    const score = Number(data.score);
    const threshold = Number(cfg.score) || 0.5;
    if (!Number.isFinite(score)) {
      return { ok: false, message: 'reCAPTCHA 未返回分数，请确认使用的是 v3 密钥' };
    }
    if (score < threshold) {
      return {
        ok: false,
        message: `reCAPTCHA 分数过低（${score.toFixed(2)}，阈值 ${threshold}）`,
        score,
      };
    }
    return { ok: true, score };
  }
  return { ok: true };
}

function firewallDecision(req, site, subPath, opts) {
  const fw = store.getFirewall();
  if (!fw.enabled) return null;

  const ip = normalizeIp(clientIp(req));
  const ua = String(req.headers['user-agent'] || '');

  if (inIpList(ip, fw.ipBlacklist)) {
    return { status: 403, code: 'ip_blocked', message: '你的 IP 已被防火墙拦截' };
  }
  if (fw.ipWhitelist.length && !inIpList(ip, fw.ipWhitelist)) {
    return { status: 403, code: 'ip_not_allowed', message: '你的 IP 不在允许访问的白名单中' };
  }
  if (fw.uaBlocklist.some((kw) => kw && ua.toLowerCase().includes(kw.toLowerCase()))) {
    return { status: 403, code: 'ua_blocked', message: '当前浏览器标识已被防火墙拦截' };
  }
  if (fw.pathBlocklist.some((p) => matchGlob(p, subPath))) {
    return { status: 403, code: 'path_blocked', message: '该路径已被防火墙拦截' };
  }
  if (fw.rateLimit.enabled && hostedRateLimited(ip, fw.rateLimit.maxPerMinute)) {
    return { status: 429, code: 'rate_limited', message: '请求过于频繁，请稍后再试' };
  }
  if (!(opts && opts.skipHumanCheck)
    && fw.humanCheck.enabled
    && (fw.humanCheck.mode === 'all' || fw.humanCheck.sites.includes(site.slug))
    && !hvValid(req, site.slug)) {
    return { status: 403, code: 'human_check', challenge: true };
  }
  return null;
}

// ---------- presence & visitor fingerprint ----------

const presence = new Map();
const sseClients = new Set();

function removeSseClient(client) {
  sseClients.delete(client);
  try { client.res.end(); } catch {}
}

function sendSse(client, event, data) {
  try {
    client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    removeSseClient(client);
    return false;
  }
}

function pushBroadcastsToAll() {
  for (const client of [...sseClients]) {
    sendSse(client, 'broadcasts', store.activeBroadcastsFor(client.site, client.vid));
  }
}

function pushBroadcastsToVid(vid) {
  for (const client of [...sseClients]) {
    if (client.vid === vid) {
      sendSse(client, 'broadcasts', store.activeBroadcastsFor(client.site, client.vid));
    }
  }
}

function sanitizeFingerprint(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const key of ['screen', 'timezone', 'language', 'languages', 'platform', 'cores', 'memory', 'touch', 'canvas', 'webgl', 'ua', 'colorDepth']) {
    if (src[key] !== undefined && src[key] !== null) out[key] = String(src[key]).slice(0, 200);
  }
  return out;
}

function touchPresence(data) {
  const now = Date.now();
  const prev = presence.get(data.vid);
  presence.set(data.vid, {
    ...(prev || {}),
    ...data,
    firstSeen: prev ? prev.firstSeen : now,
    lastSeen: now,
  });
  if (presence.size > 5000) {
    for (const [key, value] of presence) {
      if (now - value.lastSeen > 5 * 60 * 1000) presence.delete(key);
    }
  }
  if (data.fp && Object.keys(data.fp).length > 0) {
    store.setFingerprint(data.vid, data.fp);
  }
}

function onlineVisitors() {
  const now = Date.now();
  const out = [];
  for (const [vid, v] of presence) {
    if (now - v.lastSeen <= ONLINE_WINDOW_MS) {
      out.push({
        vid,
        site: v.site,
        path: v.path,
        title: v.title || '',
        ip: v.ip,
        ua: v.ua,
        firstSeen: new Date(v.firstSeen).toISOString(),
        lastSeen: new Date(v.lastSeen).toISOString(),
        fp: v.fp || null,
      });
    }
  }
  return out.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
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

// ---------- rate limiting ----------

const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 20;

function isRateLimited(ip) {
  const rec = loginAttempts.get(ip);
  if (!rec) return false;
  if (Date.now() > rec.resetAt) {
    loginAttempts.delete(ip);
    return false;
  }
  return rec.count >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (!rec || now > rec.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    rec.count += 1;
  }
  if (loginAttempts.size > 5000) {
    for (const [key, val] of loginAttempts) {
      if (now > val.resetAt) loginAttempts.delete(key);
    }
  }
}

const unlockAttempts = new Map();
const UNLOCK_WINDOW_MS = 10 * 60 * 1000;
const UNLOCK_MAX_FAILURES = 10;

function isUnlockLimited(key) {
  const rec = unlockAttempts.get(key);
  if (!rec) return false;
  if (Date.now() > rec.resetAt) {
    unlockAttempts.delete(key);
    return false;
  }
  return rec.count >= UNLOCK_MAX_FAILURES;
}

function recordUnlockFailure(key) {
  const now = Date.now();
  const rec = unlockAttempts.get(key);
  if (!rec || now > rec.resetAt) {
    unlockAttempts.set(key, { count: 1, resetAt: now + UNLOCK_WINDOW_MS });
  } else {
    rec.count += 1;
  }
  if (unlockAttempts.size > 5000) {
    for (const [k, v] of unlockAttempts) {
      if (now > v.resetAt) unlockAttempts.delete(k);
    }
  }
}

// ---------- validation ----------

function validateUsername(username) {
  if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(username)) {
    return '用户名需为 3-32 位小写字母、数字、下划线或短横线，且以字母或数字开头';
  }
  if (RESERVED_USERNAMES.has(username)) return '该用户名被系统保留，请更换';
  return null;
}

function slugify(input) {
  return String(input)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 48)
    .replace(/[-_]+$/g, '');
}

function uniqueSlug(base) {
  let slug = base;
  let n = 2;
  while (store.slugExists(slug)) {
    slug = `${base}-${n}`;
    n += 1;
  }
  return slug;
}

function sanitizeRelPath(name) {
  let normalized = String(name || '').replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalized)) normalized = normalized.slice(2);
  normalized = normalized.replace(/^\/+/, '');
  const parts = normalized.split('/').filter((p) => p && p !== '.');
  if (!parts.length) return null;
  for (const p of parts) {
    if (p === '..' || p.startsWith('.') || p.includes(':') || p.length > 120) return null;
  }
  return parts.join('/');
}

function pickEntry(paths) {
  const pick = (re) => paths.find((p) => re.test(p));
  return (
    pick(/^index\.php$/i)
    || pick(/^index\.html?$/i)
    || paths.find((p) => /\.html?$/i.test(p))
    || paths.find((p) => /\.php$/i.test(p))
    || paths[0]
  );
}

async function parseUpload(req, url, opts) {
  const contentType = String(req.headers['content-type'] || '');
  const lower = contentType.toLowerCase();

  let raw;
  try {
    raw = await readBody(req, MAX_UPLOAD_BYTES + 1024 * 1024);
  } catch (err) {
    if (err.statusCode === 413) throw httpError(413, 'payload_too_large', '上传内容总大小超出限制');
    throw httpError(400, 'bad_request', '读取请求失败');
  }

  let fields = {};
  let files = [];

  if (lower.startsWith('multipart/form-data')) {
    let parsed;
    try {
      parsed = parseMultipart(raw, contentType);
    } catch {
      throw httpError(400, 'invalid_multipart', '上传数据格式不正确');
    }
    fields = parsed.fields;
    files = parsed.files
      .filter((f) => f.filename)
      .map((f) => ({ filename: f.filename, data: f.data }));
  } else if (lower.startsWith('text/html') || lower.startsWith('application/octet-stream')
    || lower.startsWith('application/x-httpd-php') || lower.startsWith('text/plain')) {
    fields.title = url.searchParams.get('title') || '';
    fields.slug = url.searchParams.get('slug') || '';
    fields.note = url.searchParams.get('note') || '';
    files = [{
      filename: url.searchParams.get('name') || 'index.html',
      data: raw,
    }];
  } else {
    throw httpError(415, 'unsupported_media_type', '请使用 multipart/form-data 上传');
  }

  if (files.length === 0) throw httpError(400, 'no_files', '请选择要上传的文件');
  if (files.length > MAX_FILES) throw httpError(400, 'too_many_files', `单次最多上传 ${MAX_FILES} 个文件`);

  const normalized = [];
  const seen = new Set();
  let total = 0;

  for (const f of files) {
    const rel = sanitizeRelPath(f.filename);
    if (!rel) {
      throw httpError(400, 'invalid_filename', `文件名不合法：${String(f.filename).slice(0, 80)}`);
    }
    if (seen.has(rel)) throw httpError(400, 'duplicate_filename', `文件名重复：${rel}`);
    seen.add(rel);

    const ext = path.extname(rel).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      throw httpError(400, 'unsupported_file_type', `不支持的文件类型：${rel}`);
    }
    if (f.data.length > MAX_FILE_BYTES) {
      throw httpError(400, 'file_too_large', `单个文件不能超过 ${MAX_FILE_BYTES / 1024 / 1024}MB：${rel}`);
    }
    total += f.data.length;
    if (total > MAX_UPLOAD_BYTES) {
      throw httpError(413, 'payload_too_large', '上传内容总大小超出限制');
    }
    normalized.push({ path: rel, data: f.data });
  }

  const entryFiles = normalized.filter((f) => /\.(html?|php)$/i.test(f.path));
  if ((!opts || opts.requireEntry !== false) && entryFiles.length === 0) {
    throw httpError(400, 'no_entry', '至少需要上传一个 .html 或 .php 文件');
  }

  return {
    fields,
    files: normalized,
    entry: entryFiles.length ? pickEntry(normalized.map((f) => f.path)) : null,
    total,
  };
}

function publicSite(site) {
  const { password, ...rest } = site;
  return {
    ...rest,
    url: '/',
    hasPassword: Boolean(password),
    versions: (site.versions || []).map((v) => ({
      ...v,
      current: v.id === site.currentVersion,
    })),
  };
}

// ---------- private site unlock cookies ----------

function unlockCookieName(slug) {
  return `pc_unlock_${slug}`;
}

function unlockTag(site) {
  const src = site.password ? `${site.password.salt}:${site.password.hash}` : 'none';
  return crypto.createHash('sha256').update(src).digest('hex').slice(0, 12);
}

function siteUnlocked(req, site) {
  const cookies = parseCookies(req.headers.cookie || '');
  const raw = cookies[unlockCookieName(site.slug)];
  if (!raw) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;
  const exp = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < Date.now()) return false;
  const expected = crypto.createHmac('sha256', store.getSecret())
    .update(`${site.slug}:${exp}:${unlockTag(site)}`)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function issueUnlockCookie(req, res, site) {
  const exp = Date.now() + UNLOCK_TTL_MS;
  const sig = crypto.createHmac('sha256', store.getSecret())
    .update(`${site.slug}:${exp}:${unlockTag(site)}`)
    .digest('base64url');
  const secure = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${unlockCookieName(site.slug)}=${exp}.${sig}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(UNLOCK_TTL_MS / 1000)}${secure}`,
  );
}

function serveLockPage(res, site) {
  const tpl = fs.readFileSync(path.join(VIEWS_DIR, 'lock.html'), 'utf8');
  const html = tpl
    .split('{{TITLE}}').join(escapeHtml(site.title || site.slug))
    .split('{{SLUG}}').join(encodeURIComponent(site.slug));
  res.writeHead(401, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

function sendGateHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

function buildPowGate({ testMode, siteTitle, slug, humanCheck }) {
  const tpl = fs.readFileSync(path.join(VIEWS_DIR, 'challenge.html'), 'utf8');
  const difficulty = (humanCheck && humanCheck.difficulty) || 5;
  const challenge = issueChallenge(slug || '__hc_test__', difficulty);
  return tpl
    .split('{{TITLE}}').join(escapeHtml(testMode ? '面板内试用' : (siteTitle || slug)))
    .split('{{SLUG}}').join(encodeURIComponent(slug || ''))
    .split('{{CHALLENGE}}').join(challenge)
    .split('{{DIFFICULTY}}').join(String(difficulty))
    .split('{{TEST_MODE}}').join(testMode ? '1' : '0')
    .split('{{VERIFY_URL}}').join(testMode ? '/_pc/api/human-check/test-verify' : '/_pc/api/challenge/verify');
}

function buildCapGate({ testMode, siteTitle, slug }) {
  const tpl = fs.readFileSync(path.join(VIEWS_DIR, 'cap-gate.html'), 'utf8');
  return tpl
    .split('{{TITLE}}').join(escapeHtml(testMode ? '面板内试用' : (siteTitle || slug)))
    .split('{{SLUG}}').join(encodeURIComponent(slug || ''))
    .split('{{TEST_MODE}}').join(testMode ? '1' : '0')
    .split('{{VERIFY_URL}}').join(testMode ? '/_pc/api/human-check/test-verify' : '/_pc/api/challenge/verify');
}

function buildExternalGate({ provider, testMode, siteTitle, slug, humanCheck }) {
  const cfg = (humanCheck && humanCheck[provider]) || {};
  const siteKey = String(cfg.siteKey || '').trim();
  if (!siteKey) return { error: '未配置 Site Key' };
  const tpl = fs.readFileSync(path.join(VIEWS_DIR, 'hc-gate.html'), 'utf8');
  const html = tpl
    .split('{{TITLE}}').join(escapeHtml(testMode ? '面板内试用' : (siteTitle || slug)))
    .split('{{SLUG}}').join(encodeURIComponent(slug || ''))
    .split('{{PROVIDER}}').join(provider)
    .split('{{PROVIDER_LABEL}}').join(escapeHtml(HC_PROVIDER_LABELS[provider]))
    .split('{{SITE_KEY}}').join(escapeHtml(siteKey))
    .split('{{RECAPTCHA_VERSION}}').join(cfg.version === 'v3' ? 'v3' : 'v2')
    .split('{{TEST_MODE}}').join(testMode ? '1' : '0')
    .split('{{VERIFY_URL}}').join(testMode ? '/_pc/api/human-check/test-verify' : '/_pc/api/challenge/verify');
  return { html };
}

function serveChallengePage(res, site, humanCheck) {
  const provider = HC_PROVIDERS.includes(humanCheck && humanCheck.provider)
    ? humanCheck.provider
    : 'pow';
  if (provider === 'cap') {
    if (!cap) return sendErrorPage(res, 503, '人机验证不可用', 'Cap 验证组件未安装。');
    return sendGateHtml(res, 403, buildCapGate({
      testMode: false, siteTitle: site.title || site.slug, slug: site.slug,
    }));
  }
  if (provider === 'pow') {
    return sendGateHtml(res, 403, buildPowGate({
      testMode: false, siteTitle: site.title || site.slug, slug: site.slug, humanCheck,
    }));
  }
  const built = buildExternalGate({
    provider, testMode: false, siteTitle: site.title || site.slug, slug: site.slug, humanCheck,
  });
  if (built.error) {
    return sendErrorPage(res, 503, '人机验证未配置', `${HC_PROVIDER_LABELS[provider]} ${built.error}，请在后台配置。`);
  }
  return sendGateHtml(res, 403, built.html);
}

function handleHcTestPage(req, res, url) {
  const admin = store.getAdmin();
  if (!admin) return sendJson(res, 409, { error: 'setup_required', message: '站点尚未初始化' });
  if (!getSession(req)) {
    res.writeHead(302, { Location: `/${encodeURIComponent(admin.username)}` });
    return res.end();
  }
  const fw = store.getFirewall();
  const requested = String(url.searchParams.get('provider') || '');
  const provider = HC_PROVIDERS.includes(requested) ? requested : fw.humanCheck.provider;
  if (provider === 'cap') {
    if (!cap) return sendErrorPage(res, 503, '人机验证不可用', 'Cap 验证组件未安装。');
    return sendGateHtml(res, 200, buildCapGate({
      testMode: true, siteTitle: '面板内试用', slug: '__hc_test__',
    }));
  }
  if (provider === 'pow') {
    return sendGateHtml(res, 200, buildPowGate({
      testMode: true, siteTitle: '面板内试用', slug: '__hc_test__', humanCheck: fw.humanCheck,
    }));
  }
  const built = buildExternalGate({
    provider, testMode: true, siteTitle: '面板内试用', slug: '__hc_test__', humanCheck: fw.humanCheck,
  });
  if (built.error) {
    return sendErrorPage(
      res, 503, '人机验证未配置',
      `${HC_PROVIDER_LABELS[provider]} ${built.error}，请先在防火墙页面填写并保存 Site Key / Secret Key。`,
    );
  }
  return sendGateHtml(res, 200, built.html);
}

// ---------- views ----------

function serveView(res, name, status = 200) {
  fs.readFile(path.join(VIEWS_DIR, name), (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
      return;
    }
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

function serveAdminPage(res, viewName, username) {
  fs.readFile(path.join(VIEWS_DIR, viewName), 'utf8', (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
      return;
    }
    const html = data
      .split('{{ADMIN_BASE}}').join(`/${username}`)
      .split('{{ADMIN_USER}}').join(escapeHtml(username));
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
      'Cache-Control': 'no-store',
    });
    res.end(html);
  });
}

// ---------- static / hosted files ----------

function clientTagFor(site) {
  return `<script>window.__PC_SITE__=${JSON.stringify(site.slug)};</script>${CLIENT_TAG}`;
}

function injectClientTag(html, site) {
  if (html.includes('/_pc/client.js')) return html;
  const tag = clientTagFor(site);
  const idx = html.toLowerCase().lastIndexOf('</body>');
  if (idx === -1) return html + tag;
  return html.slice(0, idx) + tag + html.slice(idx);
}

function sendFile(res, filePath, site) {
  fs.readFile(filePath, (err, data) => {
    if (err) return sendNotFoundPage(res);
    const ext = path.extname(filePath).toLowerCase();
    let body = data;
    if (ext === '.html' || ext === '.htm') {
      body = Buffer.from(injectClientTag(data.toString('utf8'), site), 'utf8');
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  });
}

function serveStaticTarget(res, target, siteRoot, site) {
  fs.stat(target, (err, st) => {
    if (err) return serveSite404(res, siteRoot, site);
    if (st.isDirectory()) {
      const candidates = ['index.html', 'index.htm'];
      const tryNext = (i) => {
        if (i >= candidates.length) return serveSite404(res, siteRoot, site);
        const idx = path.join(target, candidates[i]);
        fs.stat(idx, (err2, st2) => {
          if (!err2 && st2.isFile()) return sendFile(res, idx, site);
          return tryNext(i + 1);
        });
      };
      return tryNext(0);
    }
    if (!st.isFile()) return serveSite404(res, siteRoot, site);
    if (/\.php$/i.test(target)) {
      return sendErrorPage(res, 403, 'PHP 未启用', '该站点尚未开启 PHP 执行，可在站点设置中启用。');
    }
    if (!target.startsWith(siteRoot + path.sep)) return sendNotFoundPage(res);
    return sendFile(res, target, site);
  });
}

function renderNoSitePage(res) {
  return sendHtml(res, 200, `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>站点准备中 · SiteDeck</title><link rel="stylesheet" href="/_pc/assets/app.css"></head>
<body><div class="shell">
<header class="masthead"><a class="brand" href="/">SiteDeck</a><span class="masthead__meta">暂无站点</span></header>
<main class="notfound"><p class="eyebrow">Empty / 暂无站点</p><h1 class="display">站点还在准备中</h1>
<p class="lead">管理员还没有发布页面，请稍后再来。</p></main>
</div></body></html>`);
}

function serveSite404(res, siteRoot, site) {
  const candidates = ['404.html', '404.htm'];
  const tryNext = (i) => {
    if (i >= candidates.length) return sendNotFoundPage(res);
    const file = path.join(siteRoot, candidates[i]);
    fs.readFile(file, (err, data) => {
      if (err) return tryNext(i + 1);
      const body = Buffer.from(injectClientTag(data.toString('utf8'), site), 'utf8');
      res.writeHead(404, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
    });
  };
  tryNext(0);
}

function matchRedirect(redirects, pathname) {
  for (const r of redirects || []) {
    if (!r.enabled || !r.from || !r.to) continue;
    if (r.from.endsWith('*')) {
      const prefix = r.from.slice(0, -1);
      if (pathname.startsWith(prefix)) {
        return { status: r.status, to: r.to, match: pathname.slice(prefix.length) };
      }
    } else if (pathname === r.from) {
      return { status: r.status, to: r.to, match: '' };
    }
  }
  return null;
}

function serveMaintenancePage(res, site, maintenance) {
  const tpl = fs.readFileSync(path.join(VIEWS_DIR, 'maintenance.html'), 'utf8');
  const html = tpl
    .split('{{TITLE}}').join(escapeHtml(maintenance.title || '站点维护中'))
    .split('{{MESSAGE}}').join(escapeHtml(maintenance.message || '').replace(/\n/g, '<br>'));
  res.writeHead(503, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'Retry-After': '3600',
  });
  res.end(html);
}

async function serveSiteRequest(req, res, url, site, subPath) {
  const pathname = url.pathname;
  const slug = site.slug;
  const cookies = parseCookies(req.headers.cookie || '');

  const logEntry = {
    at: new Date().toISOString(),
    site: slug,
    method: req.method,
    path: pathname + (url.search || ''),
    ip: clientIp(req),
    ua: String(req.headers['user-agent'] || '').slice(0, 300),
    referer: String(req.headers.referer || '').slice(0, 300),
    lang: String(req.headers['accept-language'] || '').slice(0, 120),
    country: String(req.headers['cf-ipcountry'] || '').slice(0, 8) || null,
    vid: cookies.pc_vid || null,
    status: 0,
    blocked: null,
  };
  res.once('finish', () => {
    logEntry.status = res.statusCode;
    store.appendVisitorLog(logEntry);
  });

  const ops = store.getOperations();
  for (const h of ops.headers) {
    if (h.enabled && h.name && h.value) {
      try { res.setHeader(h.name, h.value); } catch {}
    }
  }

  const redirect = matchRedirect(ops.redirects, subPath);
  const maintenance = ops.maintenance;
  const decision = firewallDecision(req, site, subPath, {
    skipHumanCheck: maintenance.enabled || Boolean(redirect),
  });
  if (decision) {
    logEntry.blocked = decision.code;
    if (decision.challenge) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        return serveChallengePage(res, site, store.getFirewall().humanCheck);
      }
      return sendJson(res, 403, { error: 'human_check', message: '需要完成人机验证' });
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      return sendErrorPage(res, decision.status, '访问被拦截', decision.message);
    }
    return sendJson(res, decision.status, { error: decision.code, message: decision.message });
  }

  if (maintenance.enabled && !(maintenance.allowAdmin && getSession(req))) {
    logEntry.blocked = 'maintenance';
    if (req.method === 'GET' || req.method === 'HEAD') return serveMaintenancePage(res, site, maintenance);
    return sendJson(res, 503, { error: 'maintenance', message: maintenance.title || '站点维护中' });
  }

  if (redirect) {
    let location = redirect.to.includes('*') ? redirect.to.replace('*', redirect.match || '') : redirect.to;
    if (url.search && !location.includes('?')) location += url.search;
    logEntry.redirect = location;
    res.writeHead(redirect.status, { Location: location });
    return res.end();
  }

  if (site.visibility === 'private' && !siteUnlocked(req, site)) {
    logEntry.blocked = 'private_lock';
    if (req.method === 'GET' || req.method === 'HEAD') return serveLockPage(res, site);
    return sendJson(res, 401, { error: 'locked', message: '该页面需要访问密码' });
  }

  if (req.method === 'GET' || req.method === 'HEAD') store.incrementViews(slug);

  // PHP built-in server only resolves index.php / index.html for "/".
  // Rewrite "/" to the configured entry when it has a different name.
  let phpPath = subPath;
  if (site.php && subPath === '/' && site.entry && !/^index\.(?:php|html?)$/i.test(site.entry)) {
    phpPath = `/${site.entry}`;
  }
  const targetPath = phpPath + url.search;

  if (site.php) {
    if (!phpRuntime.isAvailable()) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        return sendErrorPage(res, 503, 'PHP 运行时不可用', '服务器没有安装 PHP。');
      }
      return sendJson(res, 503, { error: 'php_unavailable', message: '服务器没有安装 PHP' });
    }
    const docroot = path.join(store.SITES_DIR, slug, 'current');
    try {
      const port = await phpRuntime.ensureServer(slug, docroot, {
        versionsDir: path.join(store.SITES_DIR, slug, 'versions'),
        runtimeDir: path.join(store.SITES_DIR, slug, 'runtime'),
        allowNetwork: store.getFirewall().php.allowNetwork,
      });
      return phpRuntime.proxy(req, res, port, targetPath, '', clientTagFor(site));
    } catch (err) {
      console.error('php runtime error:', err.code || err.message);
      if (req.method === 'GET' || req.method === 'HEAD') {
        return sendErrorPage(res, 502, 'PHP 服务暂时不可用', 'PHP 进程未能启动，请稍后重试。');
      }
      return sendJson(res, 502, { error: 'php_unavailable', message: 'PHP 进程未能启动' });
    }
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { error: 'method_not_allowed', message: '静态站点只支持 GET 请求' });
  }

  let rel = subPath.replace(/^\/+/, '');
  if (!rel || rel.endsWith('/')) rel += site.entry;

  let decoded;
  try {
    decoded = rel.split('/').map((p) => decodeURIComponent(p)).join('/');
  } catch {
    return sendNotFoundPage(res);
  }

  const siteRoot = path.join(store.SITES_DIR, slug, 'current');
  const target = path.normalize(path.join(siteRoot, decoded));
  if (!target.startsWith(siteRoot + path.sep)) return sendNotFoundPage(res);
  return serveStaticTarget(res, target, siteRoot, site);
}

function handleLegacySiteUrl(req, res, url) {
  const after = url.pathname.slice(3);
  const slashIdx = after.indexOf('/');
  const slug = slashIdx === -1 ? after : after.slice(0, slashIdx);
  const site = store.getSite(slug);
  if (!site) return sendNotFoundPage(res);
  const rest = slashIdx === -1 ? '' : after.slice(slashIdx + 1);
  res.writeHead(301, { Location: `/${rest}${url.search || ''}` });
  return res.end();
}

async function handleRootSite(req, res, url) {
  const site = store.listSites()[0] || null;
  if (!site) {
    if (req.method === 'GET' || req.method === 'HEAD') return renderNoSitePage(res);
    return sendJson(res, 404, { error: 'no_site', message: '还没有站点' });
  }
  return serveSiteRequest(req, res, url, site, url.pathname);
}

// ---------- setup ----------

async function handleSetup(req, res) {
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  let data;
  try {
    data = await readJsonBody(req, 64 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  if (store.getAdmin()) {
    return sendJson(res, 409, { error: 'already_configured', message: '站点已完成初始化' });
  }

  const username = String(data.username || '').trim().toLowerCase();
  const password = String(data.password || '');

  const usernameError = validateUsername(username);
  if (usernameError) return sendJson(res, 400, { error: 'invalid_username', message: usernameError });
  if (password.length < 8) return sendJson(res, 400, { error: 'invalid_password', message: '密码至少需要 8 位' });
  if (password.length > 200) return sendJson(res, 400, { error: 'invalid_password', message: '密码过长' });

  store.setAdmin({
    username,
    password: hashPassword(password),
    createdAt: new Date().toISOString(),
  });

  startSession(req, res, username);
  return sendJson(res, 200, { ok: true, username, redirect: `/${username}` });
}

// ---------- login / logout ----------

async function handleLogin(req, res) {
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });
  const admin = store.getAdmin();
  if (!admin) return sendJson(res, 409, { error: 'setup_required', message: '站点尚未初始化' });

  const ip = clientIp(req);
  if (isRateLimited(ip)) {
    return sendJson(res, 429, { error: 'too_many_attempts', message: '尝试次数过多，请稍后再试' });
  }

  let data;
  try {
    data = await readJsonBody(req, 16 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const username = String(data.username || '').trim().toLowerCase();
  const password = String(data.password || '');
  const ok = username === admin.username && verifyPassword(password, admin.password);

  if (!ok) {
    recordLoginFailure(ip);
    return sendJson(res, 401, { error: 'invalid_credentials', message: '用户名或密码错误' });
  }

  loginAttempts.delete(ip);
  startSession(req, res, admin.username);
  return sendJson(res, 200, { ok: true, redirect: `/${admin.username}` });
}

function handleLogout(req, res) {
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies[SESSION_COOKIE];
  if (token) store.deleteSession(token);
  clearSessionCookie(req, res);
  return sendJson(res, 200, { ok: true });
}

// ---------- admin APIs ----------

function requireAuth(req, res) {
  const session = getSession(req);
  if (!session) {
    sendJson(res, 401, { error: 'unauthorized', message: '请先登录' });
    return null;
  }
  return session;
}

function handleListSites(req, res) {
  if (!requireAuth(req, res)) return;
  const sites = store.listSites()
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map(publicSite);
  return sendJson(res, 200, { sites });
}

function handleOverview(req, res) {
  if (!requireAuth(req, res)) return;
  const admin = store.getAdmin();
  const sites = store.listSites();
  const stats = {
    sites: sites.length,
    versions: sites.reduce((n, s) => n + (s.versions ? s.versions.length : 0), 0),
    views: sites.reduce((n, s) => n + (s.views || 0), 0),
    storage: sites.reduce((n, s) => n + (s.size || 0), 0),
    online: onlineVisitors().length,
    broadcasts: store.listBroadcasts().filter((b) => b.active).length,
  };
  return sendJson(res, 200, {
    stats,
    php: { ...phpRuntime.getRuntimeInfo(), network: store.getFirewall().php.allowNetwork },
    cap: { available: Boolean(cap) },
    activity: store.listActivity(20),
    settings: store.getSettings(),
    admin: { username: admin.username },
    maxVersions: store.MAX_VERSIONS,
  });
}

async function handleCreateSite(req, res, url) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  let upload;
  try {
    upload = await parseUpload(req, url);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  if (store.listSites().length > 0) {
    return sendJson(res, 409, {
      error: 'single_site',
      message: '当前为单站点模式，站点已存在；请上传新版本更新它',
    });
  }

  const { fields, files, entry } = upload;
  let title = String(fields.title || '').trim().slice(0, 80);
  if (!title) title = path.basename(entry).replace(/\.(html?|php)$/i, '') || '未命名页面';

  const slug = 'main';

  const hasPhp = files.some((f) => /\.php$/i.test(f.path));
  const record = store.createSite({ slug, title, entry, files, visibility: 'public', php: hasPhp });
  store.recordActivity('site.create', slug, `发布「${title}」· ${files.length} 个文件`);
  return sendJson(res, 201, { ok: true, site: publicSite(record) });
}

async function handleAddVersion(req, res, url, slug) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  const site = store.getSite(slug);
  if (!site) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });

  let upload;
  try {
    upload = await parseUpload(req, url);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const { fields, files, entry } = upload;
  const note = String(fields.note || '').trim().slice(0, 120);
  const hasPhp = files.some((f) => /\.php$/i.test(f.path));

  const freshSite = store.getSite(slug);
  if (!freshSite) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });

  const result = store.addVersion(slug, { files, entry, note });
  if (!result) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });
  if (hasPhp && !freshSite.php) store.updateSite(slug, { php: true });
  phpRuntime.stop(slug);

  const updated = store.getSite(slug);
  store.recordActivity('version.create', slug, note || `第 ${updated.versions.length} 个版本 · ${files.length} 个文件`);
  return sendJson(res, 201, { ok: true, site: publicSite(updated), version: result.version });
}

function handleActivateVersion(req, res, slug, versionId) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  const result = store.activateVersion(slug, versionId);
  if (result.error === 'site_not_found') return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });
  if (result.error === 'version_not_found') return sendJson(res, 404, { error: 'version_not_found', message: '版本不存在' });

  phpRuntime.stop(slug);
  store.recordActivity('version.activate', slug, `切换到版本 ${versionId}`);
  return sendJson(res, 200, { ok: true, site: publicSite(result.site) });
}

function handleDeleteVersion(req, res, slug, versionId) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  const result = store.deleteVersion(slug, versionId);
  if (result.error === 'site_not_found') return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });
  if (result.error === 'version_not_found') return sendJson(res, 404, { error: 'version_not_found', message: '版本不存在' });
  if (result.error === 'last_version') {
    return sendJson(res, 400, { error: 'last_version', message: '至少需要保留一个版本' });
  }

  phpRuntime.stop(slug);
  store.recordActivity('version.delete', slug, `删除版本 ${versionId}`);
  return sendJson(res, 200, { ok: true, site: publicSite(result.site) });
}

async function handleUpdateSite(req, res, slug) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  const site = store.getSite(slug);
  if (!site) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });

  let data;
  try {
    data = await readJsonBody(req, 32 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const patch = {};

  if ('title' in data) {
    const title = String(data.title || '').trim();
    if (!title || title.length > 80) {
      return sendJson(res, 400, { error: 'invalid_title', message: '标题需为 1-80 个字符' });
    }
    patch.title = title;
  }

  if ('entry' in data) {
    const entry = String(data.entry || '');
    if (!(site.files || []).includes(entry)) {
      return sendJson(res, 400, { error: 'invalid_entry', message: '入口文件不在当前版本中' });
    }
    patch.entry = entry;
  }

  if ('visibility' in data) {
    const visibility = String(data.visibility || '');
    if (!['public', 'unlisted', 'private'].includes(visibility)) {
      return sendJson(res, 400, { error: 'invalid_visibility', message: '可见性参数不正确' });
    }
    patch.visibility = visibility;
  }

  if ('php' in data) {
    const php = Boolean(data.php);
    if (php && !phpRuntime.isAvailable()) {
      return sendJson(res, 400, { error: 'php_unavailable', message: '服务器未安装 PHP，无法启用' });
    }
    patch.php = php;
  }

  if ('password' in data) {
    const pw = String(data.password || '');
    if (pw) {
      if (pw.length < 4 || pw.length > 100) {
        return sendJson(res, 400, { error: 'invalid_password', message: '访问密码长度需为 4-100 位' });
      }
      patch.password = hashPassword(pw);
    } else {
      patch.password = null;
    }
  }

  const finalVisibility = 'visibility' in patch ? patch.visibility : site.visibility;
  const finalPassword = 'password' in patch ? patch.password : site.password;
  if (finalVisibility === 'private' && !finalPassword) {
    return sendJson(res, 400, { error: 'password_required', message: '私有站点必须设置访问密码' });
  }

  const updated = store.updateSite(slug, patch);
  if ('php' in patch) phpRuntime.stop(slug);
  store.recordActivity('site.settings', slug, '更新站点设置');
  return sendJson(res, 200, { ok: true, site: publicSite(updated) });
}

function handleDeleteSite(req, res, slug) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  const site = store.getSite(slug);
  if (!site) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });

  phpRuntime.stop(slug);
  store.deleteSite(slug);
  store.recordActivity('site.delete', slug, `删除「${site.title || slug}」`);
  return sendJson(res, 200, { ok: true });
}

async function handleUnlock(req, res, slug) {
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });
  const site = store.getSite(slug);
  if (!site) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });
  if (site.visibility !== 'private' || !site.password) {
    return sendJson(res, 200, { ok: true });
  }

  const key = `${clientIp(req)}:${slug}`;
  if (isUnlockLimited(key)) {
    return sendJson(res, 429, { error: 'too_many_attempts', message: '尝试次数过多，请稍后再试' });
  }

  let data;
  try {
    data = await readJsonBody(req, 8 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  if (!verifyPassword(String(data.password || ''), site.password)) {
    recordUnlockFailure(key);
    return sendJson(res, 401, { error: 'invalid_password', message: '访问密码不正确' });
  }

  unlockAttempts.delete(key);
  issueUnlockCookie(req, res, site);
  return sendJson(res, 200, { ok: true });
}

async function handleUpdateSettings(req, res) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  let data;
  try {
    data = await readJsonBody(req, 16 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const patch = {};
  if ('siteTitle' in data) {
    const v = String(data.siteTitle || '').trim();
    if (!v || v.length > 80) return sendJson(res, 400, { error: 'invalid_title', message: '首页标题需为 1-80 个字符' });
    patch.siteTitle = v;
  }
  if ('siteDescription' in data) {
    const v = String(data.siteDescription || '').trim();
    if (v.length > 200) return sendJson(res, 400, { error: 'invalid_description', message: '首页说明不能超过 200 个字符' });
    patch.siteDescription = v;
  }
  if ('showIndex' in data) patch.showIndex = Boolean(data.showIndex);
  if ('footerText' in data) {
    const v = String(data.footerText || '').trim();
    if (v.length > 80) return sendJson(res, 400, { error: 'invalid_footer', message: '页脚文字不能超过 80 个字符' });
    patch.footerText = v;
  }

  const settings = store.saveSettings(patch);
  store.recordActivity('settings.update', null, '更新公开首页设置');
  return sendJson(res, 200, { ok: true, settings });
}

async function handleChangePassword(req, res) {
  const session = requireAuth(req, res);
  if (!session) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  let data;
  try {
    data = await readJsonBody(req, 16 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const admin = store.getAdmin();
  if (!verifyPassword(String(data.currentPassword || ''), admin.password)) {
    return sendJson(res, 400, { error: 'invalid_password', message: '当前密码不正确' });
  }

  const next = String(data.newPassword || '');
  if (next.length < 8) return sendJson(res, 400, { error: 'invalid_password', message: '新密码至少需要 8 位' });
  if (next.length > 200) return sendJson(res, 400, { error: 'invalid_password', message: '新密码过长' });

  store.setAdmin({
    ...admin,
    password: hashPassword(next),
    passwordChangedAt: new Date().toISOString(),
  });
  store.deleteOtherSessions(session.token);
  store.recordActivity('account.password', null, '修改管理员密码');
  return sendJson(res, 200, { ok: true });
}

// ---------- broadcasts / presence / logs / firewall ----------

async function handleHeartbeat(req, res) {
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin' });

  let data;
  try {
    data = await readJsonBody(req, 32 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request' });
  }

  const vid = String(data.vid || '');
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(vid)) {
    return sendJson(res, 400, { error: 'invalid_vid', message: '访客标识不正确' });
  }

  const siteSlug = String(data.site || '');
  const site = store.getSite(siteSlug);
  if (!site) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });

  const fw = store.getFirewall();
  if (fw.enabled && inIpList(clientIp(req), fw.ipBlacklist)) {
    return sendJson(res, 403, { error: 'ip_blocked' });
  }

  const fp = sanitizeFingerprint(data.fp);
  const beatPath = String(data.path || '').slice(0, 300);
  touchPresence({
    vid,
    site: siteSlug,
    path: beatPath,
    title: String(data.title || '').slice(0, 200),
    ip: clientIp(req),
    ua: String(req.headers['user-agent'] || '').slice(0, 300),
    fp,
  });
  store.attachVidToRecentLog(siteSlug, clientIp(req), beatPath, vid);

  const broadcasts = store.activeBroadcastsFor(siteSlug, vid);
  return sendJson(res, 200, { ok: true, broadcasts, online: onlineVisitors().length });
}

function handlePresenceStream(req, res, url) {
  const vid = String(url.searchParams.get('vid') || '');
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(vid)) {
    return sendJson(res, 400, { error: 'invalid_vid', message: '访客标识不正确' });
  }
  const siteSlug = String(url.searchParams.get('site') || '');
  const site = store.getSite(siteSlug);
  if (!site) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });

  const fw = store.getFirewall();
  if (fw.enabled && inIpList(clientIp(req), fw.ipBlacklist)) {
    return sendJson(res, 403, { error: 'ip_blocked' });
  }

  let fp = {};
  try {
    fp = sanitizeFingerprint(JSON.parse(url.searchParams.get('fp') || '{}'));
  } catch {}
  const ip = clientIp(req);
  const ua = String(req.headers['user-agent'] || '').slice(0, 300);
  touchPresence({
    vid,
    site: siteSlug,
    path: String(url.searchParams.get('path') || '/').slice(0, 300),
    title: String(url.searchParams.get('title') || '').slice(0, 200),
    ip,
    ua,
    fp,
  });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');

  const client = { res, vid, site: siteSlug, ip, ua, fp };
  sseClients.add(client);
  sendSse(client, 'broadcasts', store.activeBroadcastsFor(siteSlug, vid));

  const timer = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(timer);
      removeSseClient(client);
    }
  }, 15000);
  if (typeof timer.unref === 'function') timer.unref();

  const cleanup = () => {
    clearInterval(timer);
    sseClients.delete(client);
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
}

async function handleBroadcastDismiss(req, res) {
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin' });

  let data;
  try {
    data = await readJsonBody(req, 8 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request' });
  }

  const id = String(data.id || '');
  const vid = String(data.vid || '');
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(vid)) {
    return sendJson(res, 400, { error: 'invalid_vid', message: '访客标识不正确' });
  }

  const result = store.dismissBroadcast(id, vid);
  if (result.error === 'not_found') return sendJson(res, 404, { error: 'not_found', message: '广播不存在' });
  if (result.error === 'not_closable') {
    return sendJson(res, 403, { error: 'not_closable', message: '该广播只能由管理员关闭' });
  }
  pushBroadcastsToVid(vid);
  return sendJson(res, 200, { ok: true });
}

function handleForceRefresh(req, res) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  const token = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  let connections = 0;
  for (const client of [...sseClients]) {
    if (sendSse(client, 'refresh', { token, at: Date.now(), hard: true })) connections += 1;
  }
  store.recordActivity('site.refresh', null, `强制刷新在线用户（${connections} 个实时连接）`);
  return sendJson(res, 200, { ok: true, connections, token });
}

async function handleChallengeVerify(req, res) {
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin' });

  let data;
  try {
    data = await readJsonBody(req, 8 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request' });
  }

  const slug = String(data.site || '');
  const site = store.getSite(slug);
  if (!site) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });

  const provider = String(data.provider || 'pow');
  let ok = false;
  if (provider === 'cap') {
    if (!cap) return sendJson(res, 503, { error: 'cap_unavailable', message: 'Cap 验证组件未安装' });
    const token = String(data.token || '');
    if (token.length > 200) return sendJson(res, 400, { error: 'invalid_challenge', message: '验证失败，请重试' });
    try {
      const result = await cap.validateToken(token, { keepToken: false });
      ok = Boolean(result && result.success);
    } catch {
      ok = false;
    }
  } else if (provider === 'recaptcha' || provider === 'hcaptcha' || provider === 'turnstile') {
    const token = String(data.token || '');
    if (!token || token.length > 4096) {
      return sendJson(res, 400, { error: 'invalid_challenge', message: '验证失败，请重试' });
    }
    const result = await verifyCaptchaToken(provider, token, store.getFirewall().humanCheck, clientIp(req));
    if (!result.ok) {
      return sendJson(res, 400, { error: 'invalid_challenge', message: result.message || '验证失败，请重试' });
    }
    ok = true;
  } else {
    ok = verifyChallenge(data.challenge, data.nonce, slug).ok;
  }

  if (!ok) {
    return sendJson(res, 400, { error: 'invalid_challenge', message: '验证失败，请重试' });
  }

  issueHvCookie(req, res, slug);
  return sendJson(res, 200, { ok: true });
}

async function handleHcTestVerify(req, res) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  let data;
  try {
    data = await readJsonBody(req, 16 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const provider = String(data.provider || '');
  if (!HC_PROVIDERS.includes(provider)) {
    return sendJson(res, 400, { error: 'invalid_provider', message: '不支持的验证方式' });
  }

  let result = { ok: false };
  if (provider === 'pow') {
    result = verifyChallenge(data.challenge, data.nonce, '__hc_test__');
  } else if (provider === 'cap') {
    if (!cap) return sendJson(res, 503, { error: 'cap_unavailable', message: 'Cap 验证组件未安装' });
    const token = String(data.token || '');
    if (!token || token.length > 200) {
      return sendJson(res, 400, { error: 'invalid_challenge', message: '验证失败，请重试' });
    }
    try {
      const r = await cap.validateToken(token, { keepToken: false });
      result = { ok: Boolean(r && r.success) };
    } catch {
      result = { ok: false };
    }
  } else {
    const token = String(data.token || '');
    if (!token || token.length > 4096) {
      return sendJson(res, 400, { error: 'invalid_challenge', message: '验证失败，请重试' });
    }
    result = await verifyCaptchaToken(provider, token, store.getFirewall().humanCheck, clientIp(req));
  }

  if (!result.ok) {
    return sendJson(res, 400, {
      error: 'invalid_challenge',
      message: result.message || '验证失败，请重试',
    });
  }
  return sendJson(res, 200, { ok: true, provider, score: result.score });
}

async function handleCapChallenge(req, res) {
  if (!cap) return sendJson(res, 503, { error: 'cap_unavailable', message: 'Cap 验证组件未安装' });
  try {
    const data = await cap.createChallenge();
    return sendJson(res, 200, data);
  } catch (err) {
    console.error('cap challenge error:', err.message);
    return sendJson(res, 500, { error: 'cap_error', message: '生成验证题目失败' });
  }
}

async function handleCapRedeem(req, res) {
  if (!cap) return sendJson(res, 503, { error: 'cap_unavailable', message: 'Cap 验证组件未安装' });
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin' });
  let data;
  try {
    data = await readJsonBody(req, 256 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request' });
  }
  try {
    const result = await cap.redeemChallenge({
      token: String(data.token || ''),
      solutions: Array.isArray(data.solutions) ? data.solutions : [],
    });
    return sendJson(res, 200, result);
  } catch (err) {
    console.error('cap redeem error:', err.message);
    return sendJson(res, 500, { error: 'cap_error', message: '验证兑换失败' });
  }
}

function handleOnline(req, res) {
  if (!requireAuth(req, res)) return;
  const visitors = onlineVisitors().map((v) => ({ ...v, browser: parseUA(v.ua) }));
  return sendJson(res, 200, { online: visitors.length, connections: sseClients.size, visitors });
}

function handleListBroadcasts(req, res) {
  if (!requireAuth(req, res)) return;
  return sendJson(res, 200, { broadcasts: store.listBroadcasts() });
}

const BROADCAST_TYPES = ['banner', 'modal', 'fullscreen'];

function validateBroadcastPayload(data, partial) {
  const out = {};
  const src = data && typeof data === 'object' ? data : {};

  if (!partial || 'type' in src) {
    const type = String(src.type || '');
    if (!BROADCAST_TYPES.includes(type)) return { error: '广播类型不正确' };
    out.type = type;
  }
  if (!partial || 'title' in src) {
    const title = String(src.title || '').trim();
    if (!title || title.length > 80) return { error: '标题需为 1-80 个字符' };
    out.title = title;
  }
  if (!partial || 'message' in src) {
    const message = String(src.message || '').trim();
    if (!message || message.length > 2000) return { error: '内容需为 1-2000 个字符' };
    out.message = message;
  }
  if (!partial || 'linkText' in src) {
    const linkText = String(src.linkText || '').trim();
    if (linkText.length > 40) return { error: '链接文字不能超过 40 个字符' };
    out.linkText = linkText;
  }
  if (!partial || 'linkUrl' in src) {
    const linkUrl = String(src.linkUrl || '').trim();
    if (linkUrl.length > 500) return { error: '链接过长' };
    if (linkUrl && !/^(https?:\/\/|\/)/i.test(linkUrl)) {
      return { error: '链接需以 http(s):// 或 / 开头' };
    }
    out.linkUrl = linkUrl;
  }
  if (!partial || 'scope' in src) {
    const scope = String(src.scope || 'all');
    if (scope !== 'all' && !store.getSite(scope)) return { error: '广播范围不正确' };
    out.scope = scope;
  }
  if (!partial || 'closable' in src) out.closable = Boolean(src.closable);
  if (!partial || 'active' in src) out.active = src.active !== false;
  return { value: out };
}

async function handleCreateBroadcast(req, res) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  let data;
  try {
    data = await readJsonBody(req, 32 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const result = validateBroadcastPayload(data, false);
  if (result.error) return sendJson(res, 400, { error: 'invalid_broadcast', message: result.error });

  const created = store.createBroadcast(result.value);
  if (created.error) return sendJson(res, 400, { error: 'too_many', message: '广播数量已达上限' });

  store.recordActivity(
    'broadcast.create',
    result.value.scope === 'all' ? null : result.value.scope,
    `发布广播「${result.value.title}」`,
  );
  pushBroadcastsToAll();
  return sendJson(res, 201, {
    ok: true,
    broadcast: store.listBroadcasts().find((b) => b.id === created.broadcast.id),
  });
}

async function handleUpdateBroadcast(req, res, id) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  if (!store.getBroadcast(id)) return sendJson(res, 404, { error: 'not_found', message: '广播不存在' });

  let data;
  try {
    data = await readJsonBody(req, 32 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const result = validateBroadcastPayload(data, true);
  if (result.error) return sendJson(res, 400, { error: 'invalid_broadcast', message: result.error });
  if (Object.keys(result.value).length === 0) {
    return sendJson(res, 400, { error: 'empty_patch', message: '没有可更新的内容' });
  }

  const updated = store.updateBroadcast(id, result.value);
  store.recordActivity('broadcast.update', null, `更新广播「${updated.title}」`);
  pushBroadcastsToAll();
  return sendJson(res, 200, {
    ok: true,
    broadcast: store.listBroadcasts().find((b) => b.id === id),
  });
}

function handleDeleteBroadcast(req, res, id) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });
  const existing = store.getBroadcast(id);
  if (!existing) return sendJson(res, 404, { error: 'not_found', message: '广播不存在' });
  store.deleteBroadcast(id);
  store.recordActivity('broadcast.delete', null, `删除广播「${existing.title}」`);
  pushBroadcastsToAll();
  return sendJson(res, 200, { ok: true });
}

function handleListLogs(req, res, url) {
  if (!requireAuth(req, res)) return;
  const result = store.listVisitorLogs({
    limit: Number(url.searchParams.get('limit')) || 100,
    offset: Number(url.searchParams.get('offset')) || 0,
    site: url.searchParams.get('site') || '',
    q: url.searchParams.get('q') || '',
  });
  result.logs = result.logs.map((l) => ({
    ...l,
    fp: l.vid ? store.getFingerprint(l.vid) : null,
    browser: parseUA(l.ua),
  }));
  return sendJson(res, 200, result);
}

function handleListActivity(req, res, url) {
  if (!requireAuth(req, res)) return;
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 200);
  return sendJson(res, 200, { activity: store.listActivity(limit) });
}

function handleReports(req, res, url) {
  if (!requireAuth(req, res)) return;
  const days = Number(url.searchParams.get('days')) || 14;
  const report = store.getReports({ days });
  report.online = onlineVisitors().length;
  return sendJson(res, 200, report);
}

// ---------- site operations & file manager ----------

function handleGetOperations(req, res) {
  if (!requireAuth(req, res)) return;
  return sendJson(res, 200, { operations: store.getOperations() });
}

const FORBIDDEN_HEADERS = new Set([
  'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade',
  'set-cookie', 'location', 'content-type', 'date', 'server',
]);

async function handleSaveOperations(req, res) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  let data;
  try {
    data = await readJsonBody(req, 64 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const patch = {};

  if ('maintenance' in data) {
    const m = data.maintenance && typeof data.maintenance === 'object' ? data.maintenance : {};
    const title = String(m.title || '').trim();
    const message = String(m.message || '').trim();
    if (!title || title.length > 80) {
      return sendJson(res, 400, { error: 'invalid_title', message: '维护页标题需为 1-80 个字符' });
    }
    if (message.length > 500) {
      return sendJson(res, 400, { error: 'invalid_message', message: '维护页说明不能超过 500 个字符' });
    }
    patch.maintenance = {
      enabled: Boolean(m.enabled),
      title,
      message,
      allowAdmin: m.allowAdmin !== false,
    };
  }

  if ('redirects' in data) {
    if (!Array.isArray(data.redirects)) {
      return sendJson(res, 400, { error: 'invalid_redirects', message: '重定向规则格式不正确' });
    }
    if (data.redirects.length > 100) {
      return sendJson(res, 400, { error: 'too_many', message: '重定向规则最多 100 条' });
    }
    const redirects = [];
    for (const raw of data.redirects) {
      const from = String(raw && raw.from || '').trim();
      const to = String(raw && raw.to || '').trim();
      if (!from || from.length > 300 || !from.startsWith('/') || /[\s\r\n]/.test(from)) {
        return sendJson(res, 400, { error: 'invalid_redirect', message: `来源路径不合法：${from.slice(0, 60)}` });
      }
      if (!to || to.length > 500 || /[\s\r\n]/.test(to) || !/^(\/|https?:\/\/)/i.test(to)) {
        return sendJson(res, 400, { error: 'invalid_redirect', message: `目标地址需以 / 或 http(s):// 开头：${to.slice(0, 60)}` });
      }
      redirects.push({
        id: String(raw && raw.id || '').slice(0, 40),
        from,
        to,
        status: [301, 302, 307, 308].includes(Number(raw && raw.status)) ? Number(raw.status) : 302,
        enabled: !(raw && raw.enabled === false),
      });
    }
    patch.redirects = redirects;
  }

  if ('headers' in data) {
    if (!Array.isArray(data.headers)) {
      return sendJson(res, 400, { error: 'invalid_headers', message: '响应头格式不正确' });
    }
    if (data.headers.length > 50) {
      return sendJson(res, 400, { error: 'too_many', message: '自定义响应头最多 50 条' });
    }
    const headers = [];
    for (const raw of data.headers) {
      const name = String(raw && raw.name || '').trim();
      const value = String(raw && raw.value || '').trim();
      if (!/^[A-Za-z0-9-]{1,80}$/.test(name)) {
        return sendJson(res, 400, { error: 'invalid_header', message: `响应头名称不合法：${name.slice(0, 40)}` });
      }
      if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
        return sendJson(res, 400, { error: 'invalid_header', message: `不能自定义响应头：${name}` });
      }
      if (value.length > 500 || /[\r\n]/.test(value)) {
        return sendJson(res, 400, { error: 'invalid_header', message: `响应头内容不合法：${name}` });
      }
      headers.push({
        id: String(raw && raw.id || '').slice(0, 40),
        name,
        value,
        enabled: !(raw && raw.enabled === false),
      });
    }
    patch.headers = headers;
  }

  const operations = store.saveOperations(patch);
  store.recordActivity('ops.update', null, '更新站点运维设置');
  return sendJson(res, 200, { ok: true, operations });
}

function handleListSiteFiles(req, res, slug) {
  if (!requireAuth(req, res)) return;
  const result = store.listCurrentFiles(slug);
  if (!result) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });
  return sendJson(res, 200, {
    files: result.files,
    entry: result.site.entry,
    currentVersion: result.site.currentVersion,
  });
}

async function handleUploadSiteFiles(req, res, url, slug) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });
  const site = store.getSite(slug);
  if (!site) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });

  let upload;
  try {
    upload = await parseUpload(req, url, { requireEntry: false });
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const note = String(upload.fields.note || '').trim().slice(0, 120);
  const result = store.updateSiteFiles(slug, { files: upload.files, note });
  if (result.error === 'no_entry') {
    return sendJson(res, 400, { error: 'no_entry', message: '站点至少需要保留一个 .html 或 .php 文件' });
  }
  if (result.error === 'site_not_found') return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });

  const hasPhp = upload.files.some((f) => /\.php$/i.test(f.path));
  if (hasPhp && !site.php) store.updateSite(slug, { php: true });
  phpRuntime.stop(slug);
  store.recordActivity('site.files', slug, note || `上传/替换 ${upload.files.length} 个文件`);
  return sendJson(res, 201, { ok: true, site: publicSite(store.getSite(slug)) });
}

function handleDeleteSiteFile(req, res, url, slug) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  const rel = String(url.searchParams.get('path') || '').trim();
  if (!rel) return sendJson(res, 400, { error: 'missing_path', message: '缺少文件路径' });

  const current = store.listCurrentFiles(slug);
  if (!current) return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });
  if (!current.files.some((f) => f.path === rel)) {
    return sendJson(res, 404, { error: 'file_not_found', message: '文件不存在' });
  }

  const result = store.updateSiteFiles(slug, { removePaths: [rel], note: `删除文件 ${rel}` });
  if (result.error === 'no_entry') {
    return sendJson(res, 400, { error: 'no_entry', message: '不能删除最后一个 .html 或 .php 入口文件' });
  }
  if (result.error === 'site_not_found') return sendJson(res, 404, { error: 'not_found', message: '站点不存在' });

  phpRuntime.stop(slug);
  store.recordActivity('site.files', slug, `删除文件 ${rel}`);
  return sendJson(res, 200, { ok: true, site: publicSite(store.getSite(slug)) });
}

function handleGetFirewall(req, res) {
  if (!requireAuth(req, res)) return;
  return sendJson(res, 200, { firewall: store.getFirewall() });
}

async function handleSaveFirewall(req, res) {
  if (!requireAuth(req, res)) return;
  if (!originAllowed(req)) return sendJson(res, 403, { error: 'bad_origin', message: '来源校验失败' });

  let data;
  try {
    data = await readJsonBody(req, 64 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.error || 'bad_request', message: err.message });
  }

  const before = store.getFirewall();
  const fw = store.saveFirewall({
    enabled: data.enabled !== false,
    ipBlacklist: Array.isArray(data.ipBlacklist) ? data.ipBlacklist : [],
    ipWhitelist: Array.isArray(data.ipWhitelist) ? data.ipWhitelist : [],
    pathBlocklist: Array.isArray(data.pathBlocklist) ? data.pathBlocklist : [],
    uaBlocklist: Array.isArray(data.uaBlocklist) ? data.uaBlocklist : [],
    rateLimit: data.rateLimit && typeof data.rateLimit === 'object' ? data.rateLimit : {},
    humanCheck: data.humanCheck && typeof data.humanCheck === 'object' ? data.humanCheck : {},
    php: data.php && typeof data.php === 'object' ? data.php : {},
  });
  if (before.php.allowNetwork !== fw.php.allowNetwork) phpRuntime.stopAll();
  store.recordActivity('firewall.update', null, '更新防火墙与人机验证设置');
  return sendJson(res, 200, { ok: true, firewall: fw });
}

// ---------- main handler ----------

async function handleApi(req, res, url, pathname) {
  const method = req.method || 'GET';
  const admin = store.getAdmin();

  if (!admin) {
    if (pathname === '/api/setup' && method === 'POST') return handleSetup(req, res);
    return sendJson(res, 409, { error: 'setup_required', message: '站点尚未初始化' });
  }

  if (pathname === '/api/setup' && method === 'POST') {
    return sendJson(res, 409, { error: 'already_configured', message: '站点已完成初始化' });
  }

  if (pathname === '/api/login' && method === 'POST') return handleLogin(req, res);
  if (pathname === '/api/logout' && method === 'POST') return handleLogout(req, res);

  if (pathname === '/api/me' && method === 'GET') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized', authenticated: false });
    return sendJson(res, 200, { authenticated: true, username: session.username });
  }

  // public unlock endpoint
  const unlockMatch = /^\/api\/sites\/([a-z0-9_-]+)\/unlock$/.exec(pathname);
  if (unlockMatch && method === 'POST') return handleUnlock(req, res, unlockMatch[1]);

  // public visitor endpoints
  if (pathname === '/api/presence/stream' && method === 'GET') return handlePresenceStream(req, res, url);
  if (pathname === '/api/presence/heartbeat' && method === 'POST') return handleHeartbeat(req, res);
  if (pathname === '/api/broadcast/dismiss' && method === 'POST') return handleBroadcastDismiss(req, res);
  if (pathname === '/api/challenge/verify' && method === 'POST') return handleChallengeVerify(req, res);
  if (pathname === '/api/human-check/test-verify' && method === 'POST') return handleHcTestVerify(req, res);
  if (pathname === '/api/force-refresh' && method === 'POST') return handleForceRefresh(req, res);

  if (pathname === '/api/overview' && method === 'GET') return handleOverview(req, res);
  if (pathname === '/api/settings' && method === 'PUT') return handleUpdateSettings(req, res);
  if (pathname === '/api/account/password' && method === 'POST') return handleChangePassword(req, res);
  if (pathname === '/api/online' && method === 'GET') return handleOnline(req, res);
  if (pathname === '/api/logs' && method === 'GET') return handleListLogs(req, res, url);
  if (pathname === '/api/activity' && method === 'GET') return handleListActivity(req, res, url);
  if (pathname === '/api/reports' && method === 'GET') return handleReports(req, res, url);

  if (pathname === '/api/broadcasts') {
    if (method === 'GET') return handleListBroadcasts(req, res);
    if (method === 'POST') return handleCreateBroadcast(req, res);
  }
  const broadcastMatch = /^\/api\/broadcasts\/([a-z0-9-]+)$/.exec(pathname);
  if (broadcastMatch) {
    if (method === 'PATCH') return handleUpdateBroadcast(req, res, broadcastMatch[1]);
    if (method === 'DELETE') return handleDeleteBroadcast(req, res, broadcastMatch[1]);
  }

  if (pathname === '/api/firewall') {
    if (method === 'GET') return handleGetFirewall(req, res);
    if (method === 'PUT') return handleSaveFirewall(req, res);
  }

  if (pathname === '/api/operations') {
    if (method === 'GET') return handleGetOperations(req, res);
    if (method === 'PUT') return handleSaveOperations(req, res);
  }

  if (pathname === '/api/sites') {
    if (method === 'GET') return handleListSites(req, res);
    if (method === 'POST') return handleCreateSite(req, res, url);
  }

  const filesMatch = /^\/api\/sites\/([a-z0-9_-]+)\/files$/.exec(pathname);
  if (filesMatch) {
    if (method === 'GET') return handleListSiteFiles(req, res, filesMatch[1]);
    if (method === 'POST') return handleUploadSiteFiles(req, res, url, filesMatch[1]);
    if (method === 'DELETE') return handleDeleteSiteFile(req, res, url, filesMatch[1]);
  }

  const versionMatch = /^\/api\/sites\/([a-z0-9_-]+)\/versions$/.exec(pathname);
  if (versionMatch && method === 'POST') return handleAddVersion(req, res, url, versionMatch[1]);

  const activateMatch = /^\/api\/sites\/([a-z0-9_-]+)\/versions\/([a-z0-9-]+)\/activate$/.exec(pathname);
  if (activateMatch && method === 'POST') return handleActivateVersion(req, res, activateMatch[1], activateMatch[2]);

  const versionIdMatch = /^\/api\/sites\/([a-z0-9_-]+)\/versions\/([a-z0-9-]+)$/.exec(pathname);
  if (versionIdMatch && method === 'DELETE') return handleDeleteVersion(req, res, versionIdMatch[1], versionIdMatch[2]);

  const siteApiMatch = /^\/api\/sites\/([a-z0-9_-]+)$/.exec(pathname);
  if (siteApiMatch) {
    if (method === 'PATCH') return handleUpdateSite(req, res, siteApiMatch[1]);
    if (method === 'DELETE') return handleDeleteSite(req, res, siteApiMatch[1]);
  }

  return sendJson(res, 404, { error: 'not_found' });
}

async function handle(req, res) {
  const method = req.method || 'GET';
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: 'bad_request' });
  }
  const pathname = url.pathname;

  if (method === 'GET' && pathname === '/health') {
    return sendJson(res, 200, {
      status: 'ok',
      service: 'sitedeck',
      configured: store.hasAdmin(),
      sites: store.listSites().length,
      php: phpRuntime.getRuntimeInfo(),
      time: new Date().toISOString(),
    });
  }

  if (method === 'GET' && pathname === '/_pc/client.js') {
    return serveClientScript(res);
  }
  if (pathname.startsWith('/_pc/cap/')) {
    if (pathname === '/_pc/cap/challenge' && method === 'POST') return handleCapChallenge(req, res);
    if (pathname === '/_pc/cap/redeem' && method === 'POST') return handleCapRedeem(req, res);
    if (method === 'GET' || method === 'HEAD') return serveCapAsset(res, pathname);
    return sendJson(res, 404, { error: 'not_found' });
  }
  if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/_pc/assets/')) {
    return serveAsset(res, pathname.slice('/_pc'.length));
  }
  if (method === 'GET' && pathname === '/_pc/hc-test') {
    return handleHcTestPage(req, res, url);
  }
  if (pathname.startsWith('/_pc/api/')) {
    return handleApi(req, res, url, pathname.slice('/_pc'.length));
  }

  const admin = store.getAdmin();

  // ---------- first-run setup mode ----------
  if (!admin) {
    if (method === 'GET' && (pathname === '/' || pathname === '/setup')) {
      return serveView(res, 'setup.html');
    }
    if (method === 'GET' || method === 'HEAD') {
      res.writeHead(302, { Location: '/setup' });
      return res.end();
    }
    return sendJson(res, 404, { error: 'not_found' });
  }

  // ---------- admin panel: /<username> and /<username>/<page> ----------
  const adminBase = `/${admin.username}`;
  if ((pathname === adminBase || pathname === `${adminBase}/` || pathname.startsWith(`${adminBase}/`))
    && (method === 'GET' || method === 'HEAD')) {
    const session = getSession(req);
    if (!session) return serveView(res, 'login.html');
    const sub = pathname.slice(adminBase.length).replace(/\/+$/, '') || '/';
    const views = {
      '/': 'admin.html',
      '/files': 'admin-files.html',
      '/versions': 'admin-versions.html',
      '/broadcast': 'admin-broadcast.html',
      '/logs': 'admin-logs.html',
      '/reports': 'admin-reports.html',
      '/firewall': 'admin-firewall.html',
      '/settings': 'admin-settings.html',
    };
    const view = views[sub];
    if (!view) return sendNotFoundPage(res);
    return serveAdminPage(res, view, admin.username);
  }

  // ---------- legacy /s/<slug>/ URLs -> single site at / ----------
  if (pathname === '/s' || pathname.startsWith('/s/')) {
    return handleLegacySiteUrl(req, res, url);
  }

  // ---------- the single hosted site at / ----------
  return handleRootSite(req, res, url);
}

// ---------- bootstrap ----------

store.init();
phpRuntime.detect();

const server = http.createServer((req, res) => {
  Promise.resolve(handle(req, res)).catch((err) => {
    console.error('request failed:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'internal_error', message: '服务器内部错误' });
    } else {
      res.end();
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`SiteDeck listening on http://${HOST}:${PORT}`);
  console.log(`php runtime: ${phpRuntime.isAvailable() ? 'PHP ' + phpRuntime.getVersion() : 'unavailable'}`);
});

function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  store.flushAll();
  phpRuntime.stopAll();
  for (const client of [...sseClients]) {
    try { client.res.end(); } catch {}
  }
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
