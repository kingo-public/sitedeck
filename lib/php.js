'use strict';

const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const BASE_PORT = 41100;
const PORT_RANGE = 800;

// Command execution / process spawning / privilege-related functions are
// always disabled for hosted PHP.
const ALWAYS_DISABLED = [
  'exec', 'shell_exec', 'system', 'passthru', 'proc_open', 'popen',
  'proc_close', 'proc_terminate', 'proc_get_status', 'proc_nice',
  'pcntl_exec', 'pcntl_fork', 'dl',
  'mail', 'mb_send_mail', 'imap_open', 'imap_mail',
];

// Network functions are disabled unless the admin explicitly allows PHP to
// access the network (strict mode is the default).
const NETWORK_DISABLED = [
  'curl_exec', 'curl_multi_exec', 'curl_share_exec', 'curl_init',
  'fsockopen', 'pfsockopen', 'stream_socket_client', 'stream_socket_server',
  'stream_socket_sendto',
  'socket_create', 'socket_create_listen', 'socket_connect', 'socket_write',
  'socket_sendto', 'socket_sendmsg',
  'ftp_connect', 'ftp_ssl_connect',
  'gethostbyname', 'gethostbynamel', 'gethostbyaddr',
  'dns_get_record', 'checkdnsrr', 'getmxrr',
];

const servers = new Map(); // slug -> { proc, port, docroot, runtimeDir, allowNetwork, ready }
const starting = new Map(); // slug -> Promise<port>
let available = false;
let version = '';
let phpUser = null;
let phpUid = null;
let phpGid = null;
let sandbox = false;

function detect() {
  try {
    const r = spawnSync('php', ['-v'], { encoding: 'utf8' });
    if (r.status === 0) {
      available = true;
      const m = /PHP\s+(\S+)/.exec(r.stdout || '');
      version = m ? m[1] : '';
    } else {
      available = false;
      version = '';
    }
  } catch {
    available = false;
    version = '';
  }

  phpUser = null;
  phpUid = null;
  phpGid = null;
  sandbox = false;

  if (available && typeof process.getuid === 'function' && process.getuid() === 0) {
    for (const name of ['pc-php', 'www-data']) {
      const u = spawnSync('id', ['-u', name], { encoding: 'utf8' });
      if (u.status !== 0) continue;
      const g = spawnSync('id', ['-g', name], { encoding: 'utf8' });
      const uid = Number(u.stdout.trim());
      const gid = Number(g.stdout.trim());
      if (Number.isInteger(uid) && Number.isInteger(gid)) {
        phpUser = name;
        phpUid = uid;
        phpGid = gid;
        sandbox = true;
        break;
      }
    }
  }
  return available;
}

function isAvailable() {
  return available;
}

function getVersion() {
  return version;
}

function getRuntimeInfo() {
  return {
    available,
    version,
    user: phpUser,
    uid: phpUid,
    sandbox,
  };
}

function hashString(str) {
  let h = 0;
  for (const ch of String(str)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h;
}

function waitPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() > deadline) resolve(false);
        else setTimeout(attempt, 60);
      });
    };
    attempt();
  });
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function pickPort(slug) {
  const used = new Set([...servers.values()].map((s) => s.port));
  const offset = hashString(slug) % PORT_RANGE;
  for (let i = 0; i < PORT_RANGE; i++) {
    const port = BASE_PORT + ((offset + i) % PORT_RANGE);
    if (used.has(port)) continue;
    if (await portFree(port)) return port;
  }
  throw new Error('no_free_port');
}

function ensureReadableTree(root) {
  if (!sandbox) return;
  const walk = (dir) => {
    try { fs.chmodSync(dir, 0o755); } catch {}
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try { fs.chmodSync(full, 0o644); } catch {}
      }
    }
  };
  walk(root);
}

function ensureRuntimeDir(runtimeDir) {
  fs.mkdirSync(runtimeDir, { recursive: true });
  if (sandbox) {
    try { fs.chownSync(runtimeDir, phpUid, phpGid); } catch {}
    try { fs.chmodSync(runtimeDir, 0o700); } catch {}
  }
}

async function ensureServer(slug, docroot, opts) {
  if (!available) {
    const err = new Error('php_unavailable');
    err.code = 'php_unavailable';
    throw err;
  }

  const options = opts || {};
  const versionsDir = options.versionsDir || path.dirname(docroot);
  const runtimeDir = options.runtimeDir || path.join(path.dirname(docroot), 'runtime');
  const allowNetwork = Boolean(options.allowNetwork);

  const existing = servers.get(slug);
  if (existing
    && existing.docroot === docroot
    && existing.runtimeDir === runtimeDir
    && existing.allowNetwork === allowNetwork
    && existing.proc.exitCode === null) {
    await existing.ready;
    return existing.port;
  }
  if (starting.has(slug)) return starting.get(slug);

  const promise = (async () => {
    stop(slug);

    ensureReadableTree(versionsDir);
    try { fs.chmodSync(path.dirname(versionsDir), 0o755); } catch {}
    try { fs.chmodSync(path.dirname(path.dirname(versionsDir)), 0o755); } catch {}
    ensureRuntimeDir(runtimeDir);

    const port = await pickPort(slug);

    const disabled = ALWAYS_DISABLED.concat(allowNetwork ? [] : NETWORK_DISABLED);
    const basedir = [
      versionsDir,
      docroot,
      runtimeDir,
      '/usr/share/zoneinfo',
      '/etc/localtime',
    ].map((p) => p.replace(/\/+$/, '') + '/').join(':');

    const args = [
      '-d', `open_basedir=${basedir}`,
      '-d', `disable_functions=${disabled.join(',')}`,
      '-d', `allow_url_fopen=${allowNetwork ? 1 : 0}`,
      '-d', 'allow_url_include=0',
      '-d', 'expose_php=0',
      '-d', 'display_errors=0',
      '-d', 'log_errors=1',
      '-d', `error_log=${path.join(runtimeDir, 'php_errors.log')}`,
      '-d', `session.save_path=${runtimeDir}`,
      '-d', `upload_tmp_dir=${runtimeDir}`,
      '-d', `sys_temp_dir=${runtimeDir}`,
      '-d', 'session.use_strict_mode=1',
      '-d', 'session.cookie_httponly=1',
      '-d', 'ffi.enable=0',
      '-d', 'max_execution_time=60',
      '-d', 'memory_limit=256M',
      '-d', 'post_max_size=32M',
      '-d', 'upload_max_filesize=32M',
      '-d', 'max_file_uploads=20',
      '-d', `include_path=${versionsDir}`,
      '-S', `127.0.0.1:${port}`,
      '-t', docroot,
    ];

    const env = {
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: runtimeDir,
      TMPDIR: runtimeDir,
      LANG: 'C.UTF-8',
      PHP_CLI_SERVER_WORKERS: '2',
    };

    const spawnOpts = {
      stdio: ['ignore', 'ignore', 'pipe'],
      env,
      cwd: docroot,
    };
    if (sandbox) {
      spawnOpts.uid = phpUid;
      spawnOpts.gid = phpGid;
    }

    const proc = spawn('php', args, spawnOpts);
    let stderrTail = '';
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });

    const ready = waitPort(port, 4000).then((ok) => {
      if (!ok) {
        try { proc.kill('SIGKILL'); } catch {}
        const err = new Error('php_start_failed');
        err.code = 'php_start_failed';
        err.stderr = stderrTail;
        throw err;
      }
      return port;
    });

    const rec = { proc, port, docroot, runtimeDir, allowNetwork, ready };
    servers.set(slug, rec);
    proc.once('exit', () => {
      if (servers.get(slug) === rec) servers.delete(slug);
    });

    await ready;
    return port;
  })();

  starting.set(slug, promise);
  try {
    return await promise;
  } finally {
    if (starting.get(slug) === promise) starting.delete(slug);
  }
}

function stop(slug) {
  const rec = servers.get(slug);
  if (!rec) return;
  servers.delete(slug);
  try { rec.proc.kill('SIGTERM'); } catch {}
  const timer = setTimeout(() => {
    try {
      if (rec.proc.exitCode === null) rec.proc.kill('SIGKILL');
    } catch {}
  }, 1500);
  if (typeof timer.unref === 'function') timer.unref();
}

function stopAll() {
  for (const slug of [...servers.keys()]) stop(slug);
}

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function injectBeforeBodyEnd(html, tag) {
  const idx = html.toLowerCase().lastIndexOf('</body>');
  if (idx === -1) return html + tag;
  return html.slice(0, idx) + tag + html.slice(idx);
}

function proxy(req, res, port, targetPath, prefix, injectTag) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(key.toLowerCase())) headers[key] = value;
  }
  headers['x-forwarded-for'] = req.headers['x-forwarded-for']
    || req.socket.remoteAddress
    || '';
  headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';
  headers['x-forwarded-host'] = req.headers.host || '';
  headers['x-real-ip'] = req.headers['x-real-ip'] || req.socket.remoteAddress || '';

  const preq = http.request({
    host: '127.0.0.1',
    port,
    method: req.method,
    path: targetPath,
    headers,
    timeout: 60000,
  }, (pres) => {
    const outHeaders = { ...pres.headers };
    delete outHeaders.connection;
    delete outHeaders['keep-alive'];

    // Keep redirects inside the /s/<slug>/ prefix.
    if (typeof outHeaders.location === 'string'
      && outHeaders.location.startsWith('/')
      && !outHeaders.location.startsWith('//')) {
      outHeaders.location = `${prefix}${outHeaders.location}`;
    }

    // Scope cookies set by PHP to the site prefix.
    if (Array.isArray(outHeaders['set-cookie'])) {
      outHeaders['set-cookie'] = outHeaders['set-cookie'].map((c) => c.replace(
        /(;\s*path=)\/(?=;|$)/i,
        `$1${prefix}/`,
      ));
    }

    const contentType = String(pres.headers['content-type'] || '');
    const canInject = Boolean(injectTag)
      && req.method === 'GET'
      && pres.statusCode === 200
      && /text\/html/i.test(contentType)
      && !pres.headers['content-encoding'];

    if (canInject) {
      const chunks = [];
      pres.on('data', (chunk) => chunks.push(chunk));
      pres.on('end', () => {
        let html = Buffer.concat(chunks).toString('utf8');
        if (!html.includes('/_pc/client.js')) {
          html = injectBeforeBodyEnd(html, injectTag);
        }
        const buf = Buffer.from(html, 'utf8');
        delete outHeaders['content-length'];
        outHeaders['content-length'] = buf.length;
        res.writeHead(pres.statusCode, outHeaders);
        res.end(buf);
      });
      pres.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('PHP 服务暂时不可用');
        } else {
          res.end();
        }
      });
      return;
    }

    res.writeHead(pres.statusCode || 502, outHeaders);
    pres.pipe(res);
  });

  preq.on('timeout', () => {
    preq.destroy(Object.assign(new Error('php_timeout'), { code: 'php_timeout' }));
  });

  preq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('PHP 服务暂时不可用');
    } else {
      res.end();
    }
  });

  req.pipe(preq);
}

module.exports = {
  detect,
  isAvailable,
  getVersion,
  getRuntimeInfo,
  ensureServer,
  stop,
  stopAll,
  proxy,
};
