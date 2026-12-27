(function () {
  'use strict';

  if (!window.fetch) return;
  var match = /^\/s\/([a-z0-9_-]+)(\/|$)/.exec(location.pathname);
  var site = window.__PC_SITE__ || (match ? match[1] : '');
  if (!site) return;

  function getVid() {
    try {
      var existing = localStorage.getItem('pc_vid');
      if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) return existing;
    } catch (e) {}
    var arr = new Uint8Array(12);
    (window.crypto || window.msCrypto).getRandomValues(arr);
    var id = 'v' + Array.prototype.map.call(arr, function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
    try { localStorage.setItem('pc_vid', id); } catch (e) {}
    return id;
  }

  var vid = getVid();
  try {
    document.cookie = 'pc_vid=' + encodeURIComponent(vid) + '; path=/; max-age=31536000; SameSite=Lax';
  } catch (e) {}

  // Strip the cache-busting marker added by a forced refresh.
  try {
    var currentUrl = new URL(location.href);
    if (currentUrl.searchParams.has('_pcr')) {
      currentUrl.searchParams.delete('_pcr');
      history.replaceState(null, '', currentUrl.pathname + currentUrl.search + currentUrl.hash);
    }
  } catch (e) {}

  function canvasHash() {
    try {
      var c = document.createElement('canvas');
      c.width = 200;
      c.height = 40;
      var ctx = c.getContext('2d');
      if (!ctx) return '';
      ctx.textBaseline = 'top';
      ctx.font = '14px Arial';
      ctx.fillStyle = '#f60';
      ctx.fillRect(0, 0, 200, 40);
      ctx.fillStyle = '#069';
      ctx.fillText('public_connect fingerprint', 4, 10);
      ctx.fillStyle = 'rgba(102,204,0,0.7)';
      ctx.fillText('public_connect fingerprint', 8, 14);
      var data = c.toDataURL();
      var h = 0;
      for (var i = 0; i < data.length; i++) h = ((h << 5) - h + data.charCodeAt(i)) | 0;
      return (h >>> 0).toString(16);
    } catch (e) {
      return '';
    }
  }

  function webglInfo() {
    try {
      var c = document.createElement('canvas');
      var gl = c.getContext('webgl') || c.getContext('experimental-webgl');
      if (!gl) return '';
      var ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) return String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
      return String(gl.getParameter(gl.RENDERER) || '');
    } catch (e) {
      return '';
    }
  }

  var fp = {
    screen: screen.width + 'x' + screen.height + '@' + (window.devicePixelRatio || 1),
    colorDepth: String(screen.colorDepth || ''),
    timezone: (function () {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; }
    })(),
    language: navigator.language || '',
    languages: (navigator.languages || []).join(','),
    platform: navigator.platform || '',
    cores: navigator.hardwareConcurrency ? String(navigator.hardwareConcurrency) : '',
    memory: navigator.deviceMemory ? String(navigator.deviceMemory) : '',
    touch: String(navigator.maxTouchPoints || 0),
    canvas: canvasHash(),
    webgl: webglInfo().slice(0, 160),
    ua: navigator.userAgent || ''
  };

  /* ---------- broadcast UI (shadow DOM) ---------- */

  var host = document.createElement('div');
  host.id = 'pc-broadcast-root';
  host.style.cssText = 'all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;';
  var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
  var style = document.createElement('style');
  style.textContent = [
    '*{box-sizing:border-box}',
    '.layer{position:fixed;inset:0;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#171614}',
    '.banner-wrap{position:fixed;top:0;left:0;right:0;display:flex;flex-direction:column;pointer-events:none}',
    '.banner{pointer-events:auto;display:flex;align-items:center;justify-content:center;gap:12px;flex-wrap:wrap;padding:10px 16px;background:#171614;color:#f6f4ee;font-size:14px;line-height:1.5;text-align:center;box-shadow:0 2px 10px rgba(0,0,0,.25)}',
    '.banner b{font-weight:700}',
    '.banner a,.modal a,.full a{color:inherit;text-decoration:underline;text-underline-offset:2px;font-weight:600}',
    '.x{pointer-events:auto;border:1px solid currentColor;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1;padding:7px 10px;border-radius:2px;cursor:pointer;opacity:.8}',
    '.x:hover,.x:focus-visible{opacity:1;outline:2px solid currentColor;outline-offset:2px}',
    '.modal-backdrop{position:fixed;inset:0;background:rgba(23,22,20,.55);display:flex;align-items:center;justify-content:center;padding:20px;pointer-events:auto}',
    '.modal{width:min(420px,100%);max-height:calc(100vh - 40px);overflow:auto;background:#fffefb;color:#171614;border:1px solid #171614;padding:24px;box-shadow:0 20px 60px rgba(0,0,0,.3)}',
    '.modal h3{margin:0 0 10px;font-size:20px;line-height:1.3}',
    '.modal p{margin:0 0 16px;font-size:14px;line-height:1.7;white-space:pre-wrap;word-break:break-word}',
    '.row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}',
    '.full{position:fixed;inset:0;background:#f6f4ee;color:#171614;display:flex;align-items:center;justify-content:center;padding:28px;pointer-events:auto;overflow:auto}',
    '.full .inner{max-width:640px;width:100%}',
    '.full h2{margin:0 0 14px;font-size:clamp(26px,5vw,44px);line-height:1.15;letter-spacing:-.01em}',
    '.full p{margin:0 0 20px;font-size:16px;line-height:1.8;white-space:pre-wrap;word-break:break-word}'
  ].join('');
  var layer = document.createElement('div');
  layer.className = 'layer';
  var bannerWrap = document.createElement('div');
  bannerWrap.className = 'banner-wrap';
  layer.appendChild(bannerWrap);
  root.appendChild(style);
  root.appendChild(layer);
  document.documentElement.appendChild(host);

  var current = {}; // id -> { el, sig }
  var dismissed = {}; // id -> true

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function safeUrl(u) {
    var s = String(u || '').trim();
    if (/^https?:\/\//i.test(s) || s.charAt(0) === '/') return s;
    return '';
  }

  function makeCloseButton(bc) {
    var btn = el('button', 'x', '关闭');
    btn.type = 'button';
    btn.setAttribute('aria-label', '关闭通知');
    btn.addEventListener('click', function () {
      btn.disabled = true;
      fetch('/_pc/api/broadcast/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: bc.id, vid: vid }),
        credentials: 'same-origin'
      }).then(function (r) {
        if (r.ok) {
          dismissed[bc.id] = true;
          removeOne(bc.id);
        } else {
          btn.disabled = false;
        }
      }).catch(function () { btn.disabled = false; });
    });
    return btn;
  }

  function addLink(container, bc, cls) {
    var url = safeUrl(bc.linkUrl);
    if (!url) return;
    var a = el('a', cls || '', bc.linkText || '查看详情');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    container.appendChild(a);
  }

  function buildOne(bc) {
    if (bc.type === 'banner') {
      var bar = el('div', 'banner');
      bar.setAttribute('role', 'status');
      if (bc.title) bar.appendChild(el('b', '', bc.title + '：'));
      bar.appendChild(el('span', '', bc.message));
      addLink(bar, bc);
      if (bc.closable) bar.appendChild(makeCloseButton(bc));
      bannerWrap.appendChild(bar);
      return bar;
    }
    if (bc.type === 'modal') {
      var backdrop = el('div', 'modal-backdrop');
      var card = el('div', 'modal');
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      if (bc.title) card.appendChild(el('h3', '', bc.title));
      card.appendChild(el('p', '', bc.message));
      var row = el('div', 'row');
      addLink(row, bc);
      if (bc.closable) row.appendChild(makeCloseButton(bc));
      card.appendChild(row);
      backdrop.appendChild(card);
      layer.appendChild(backdrop);
      return backdrop;
    }
    // fullscreen
    var full = el('div', 'full');
    var inner = el('div', 'inner');
    full.setAttribute('role', 'dialog');
    full.setAttribute('aria-modal', 'true');
    if (bc.title) inner.appendChild(el('h2', '', bc.title));
    inner.appendChild(el('p', '', bc.message));
    var row2 = el('div', 'row');
    addLink(row2, bc);
    if (bc.closable) row2.appendChild(makeCloseButton(bc));
    inner.appendChild(row2);
    full.appendChild(inner);
    layer.appendChild(full);
    return full;
  }

  function removeOne(id) {
    var rec = current[id];
    if (!rec) return;
    if (rec.el && rec.el.parentNode) rec.el.parentNode.removeChild(rec.el);
    delete current[id];
  }

  function render(list) {
    var active = {};
    (list || []).forEach(function (bc) {
      if (!bc || !bc.id || dismissed[bc.id]) return;
      active[bc.id] = true;
      var sig = JSON.stringify(bc);
      if (current[bc.id] && current[bc.id].sig === sig) return;
      if (current[bc.id]) removeOne(bc.id);
      var node = buildOne(bc);
      current[bc.id] = { el: node, sig: sig };
    });
    Object.keys(current).forEach(function (id) {
      if (!active[id]) removeOne(id);
    });
  }

  function beat() {
    fetch('/_pc/api/presence/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vid: vid,
        site: site,
        path: location.pathname,
        title: document.title,
        fp: fp
      }),
      credentials: 'same-origin'
    }).then(function (r) {
      return r.ok ? r.json() : null;
    }).then(function (data) {
      if (data && data.ok) render(data.broadcasts || []);
    }).catch(function () {});
  }

  var refreshTokenKey = 'pc_refresh_token';

  function hardReload() {
    var tasks = [];
    try {
      if ('caches' in window) {
        tasks.push(caches.keys().then(function (keys) {
          return Promise.all(keys.map(function (k) { return caches.delete(k); }));
        }).catch(function () {}));
      }
    } catch (e) {}
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
        tasks.push(navigator.serviceWorker.getRegistrations().then(function (regs) {
          return Promise.all(regs.map(function (r) { return r.unregister(); }));
        }).catch(function () {}));
      }
    } catch (e) {}

    Promise.all(tasks).catch(function () {}).then(function () {
      try {
        var u = new URL(location.href);
        u.searchParams.set('_pcr', Date.now().toString(36));
        fetch(u.toString(), { cache: 'reload', credentials: 'same-origin' })
          .catch(function () {})
          .then(function () { location.replace(u.toString()); });
      } catch (e) {
        location.reload();
      }
    });
  }

  function handleRefresh(payload) {
    var token = payload && payload.token ? String(payload.token) : '';
    if (!token) return;
    try {
      if (sessionStorage.getItem(refreshTokenKey) === token) return;
      sessionStorage.setItem(refreshTokenKey, token);
    } catch (e) {}
    hardReload();
  }

  function connectStream() {
    if (!window.EventSource) return;
    try {
      var q = new URLSearchParams();
      q.set('vid', vid);
      q.set('site', site);
      q.set('path', location.pathname);
      q.set('title', document.title);
      q.set('fp', JSON.stringify(fp));
      var stream = new EventSource('/_pc/api/presence/stream?' + q.toString());
      stream.addEventListener('broadcasts', function (e) {
        try { render(JSON.parse(e.data)); } catch (err) {}
      });
      stream.addEventListener('refresh', function (e) {
        var data = {};
        try { data = JSON.parse(e.data); } catch (err) {}
        handleRefresh(data);
      });
    } catch (e) {}
  }

  beat();
  connectStream();
  setInterval(beat, 10000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) beat();
  });
})();
