(function () {
  'use strict';

  var base = document.body.dataset.adminBase || '';
  var user = document.body.dataset.adminUser || '';
  var baseClean = base.replace(/\/+$/, '');

  async function api(url, options) {
    if (typeof url === 'string' && url.indexOf('/api/') === 0) {
      url = '/_pc' + url;
    }
    var res = await fetch(url, options);
    if (res.status === 401) {
      location.reload();
      throw new Error('登录已失效');
    }
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      var err = new Error(data.message || '请求失败');
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function fmtSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function fmtTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function fmtAgo(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var sec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (sec < 60) return sec + ' 秒前';
    if (sec < 3600) return Math.floor(sec / 60) + ' 分钟前';
    if (sec < 86400) return Math.floor(sec / 3600) + ' 小时前';
    return Math.floor(sec / 86400) + ' 天前';
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showMsg(el, text, type, link) {
    el.hidden = false;
    el.className = 'alert' + (type === 'ok' ? ' alert--ok' : '');
    el.setAttribute('role', type === 'ok' ? 'status' : 'alert');
    el.textContent = text;
    if (link) {
      el.append(' ');
      var a = document.createElement('a');
      a.href = link;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = link;
      el.append(a);
    }
  }

  function openDialog(dialog) {
    if (!dialog.open) dialog.showModal();
  }

  document.querySelectorAll('dialog').forEach(function (dialog) {
    dialog.addEventListener('click', function (e) {
      if (e.target === dialog) dialog.close();
    });
  });

  function setupFilePicker(input, dropzone, listEl) {
    var selected = [];

    function fileKey(f) {
      return f.name + '|' + f.size + '|' + f.lastModified;
    }

    function syncInput() {
      var dt = new DataTransfer();
      selected.forEach(function (f) { dt.items.add(f); });
      input.files = dt.files;
    }

    function render() {
      listEl.textContent = '';
      if (selected.length === 0) {
        listEl.hidden = true;
        return;
      }
      listEl.hidden = false;

      var total = selected.reduce(function (sum, f) { return sum + f.size; }, 0);
      var summary = document.createElement('div');
      summary.className = 'filelist__summary';
      summary.textContent = '已选 ' + selected.length + ' 个文件 · 共 ' + fmtSize(total);
      listEl.append(summary);

      selected.forEach(function (f, index) {
        var row = document.createElement('div');
        row.className = 'filelist__row';

        var name = document.createElement('span');
        name.className = 'filelist__name';
        name.textContent = f.name;

        var size = document.createElement('span');
        size.className = 'filelist__size';
        size.textContent = fmtSize(f.size);

        var remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'filelist__remove';
        remove.setAttribute('aria-label', '移除 ' + f.name);
        remove.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
        remove.addEventListener('click', function () {
          selected.splice(index, 1);
          syncInput();
          render();
        });

        row.append(name, size, remove);
        listEl.append(row);
      });
    }

    function addFiles(list) {
      Array.from(list || []).forEach(function (f) {
        if (!selected.some(function (s) { return fileKey(s) === fileKey(f); })) selected.push(f);
      });
      syncInput();
      render();
    }

    input.addEventListener('change', function () { addFiles(input.files); });

    ['dragenter', 'dragover'].forEach(function (ev) {
      dropzone.addEventListener(ev, function (e) {
        e.preventDefault();
        dropzone.classList.add('is-dragover');
      });
    });
    dropzone.addEventListener('dragleave', function (e) {
      if (!dropzone.contains(e.relatedTarget)) dropzone.classList.remove('is-dragover');
    });
    dropzone.addEventListener('drop', function (e) {
      e.preventDefault();
      dropzone.classList.remove('is-dragover');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        addFiles(e.dataTransfer.files);
      }
    });

    return {
      get files() { return selected; },
      reset: function () {
        selected = [];
        syncInput();
        render();
      },
    };
  }

  var NAV = [
    { key: '', label: '概览', n: '01' },
    { key: '/files', label: '文件', n: '02' },
    { key: '/versions', label: '版本', n: '03' },
    { key: '/broadcast', label: '广播', n: '04' },
    { key: '/logs', label: '日志', n: '05' },
    { key: '/reports', label: '报表', n: '06' },
    { key: '/firewall', label: '防火墙', n: '07' },
    { key: '/settings', label: '设置', n: '08' },
  ];

  /* ---------- report charts (inline SVG, no dependencies) ---------- */

  function niceCeil(v) {
    if (v <= 1) return 1;
    var exp = Math.pow(10, Math.floor(Math.log10(v)));
    var f = v / exp;
    var nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
    return nf * exp;
  }

  function svgEl(tag, attrs) {
    var el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (var k in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, k)) el.setAttribute(k, attrs[k]);
    }
    return el;
  }

  function renderTrendChart(container, trend, opts) {
    container.textContent = '';
    if (!trend || trend.length === 0) {
      var empty = document.createElement('p');
      empty.className = 'hint';
      empty.style.margin = '0';
      empty.textContent = '暂无访问数据';
      container.appendChild(empty);
      return;
    }
    var W = 760, H = 240, padL = 44, padR = 16, padT = 16, padB = 32;
    var maxV = 1;
    trend.forEach(function (d) { maxV = Math.max(maxV, d.pageviews || 0, d.visitors || 0); });
    var top = Math.max(4, Math.ceil(maxV / 4) * 4);
    var innerW = W - padL - padR, innerH = H - padT - padB;
    var svg = svgEl('svg', {
      viewBox: '0 0 ' + W + ' ' + H,
      'class': 'chart',
      role: 'img',
      'aria-label': (opts && opts.label) || '访问趋势图',
    });
    for (var i = 0; i <= 4; i++) {
      var y = padT + innerH - innerH * i / 4;
      svg.appendChild(svgEl('line', {
        x1: padL, y1: y, x2: W - padR, y2: y,
        stroke: i === 0 ? '#6e6a60' : '#e7e3d9', 'stroke-width': 1,
      }));
      var axis = svgEl('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end', 'class': 'chart__axis' });
      axis.textContent = String(Math.round(top * i / 4));
      svg.appendChild(axis);
    }
    var n = trend.length;
    var slot = innerW / n;
    var barW = Math.max(3, Math.min(26, slot * 0.5));
    trend.forEach(function (d, idx) {
      var x = padL + slot * idx + (slot - barW) / 2;
      var h = innerH * ((d.pageviews || 0) / top);
      var rect = svgEl('rect', {
        x: x.toFixed(1),
        y: (padT + innerH - h).toFixed(1),
        width: barW.toFixed(1),
        height: Math.max(0, h).toFixed(1),
        fill: '#171614',
        rx: 1,
      });
      var t = svgEl('title', {});
      t.textContent = d.date + ' 页面浏览 ' + (d.pageviews || 0) + ' · 独立访客 ' + (d.visitors || 0);
      rect.appendChild(t);
      svg.appendChild(rect);
    });
    var pts = [];
    trend.forEach(function (d, idx) {
      var x = padL + slot * idx + slot / 2;
      var y = padT + innerH - innerH * ((d.visitors || 0) / top);
      pts.push(x.toFixed(1) + ',' + y.toFixed(1));
    });
    if (n > 1) {
      svg.appendChild(svgEl('polyline', {
        points: pts.join(' '),
        fill: 'none',
        stroke: '#c2442b',
        'stroke-width': 2,
        'stroke-linejoin': 'round',
        'stroke-linecap': 'round',
      }));
    }
    trend.forEach(function (d, idx) {
      var x = padL + slot * idx + slot / 2;
      var y = padT + innerH - innerH * ((d.visitors || 0) / top);
      var c = svgEl('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: 3, fill: '#c2442b' });
      var t = svgEl('title', {});
      t.textContent = d.date + ' 独立访客 ' + (d.visitors || 0);
      c.appendChild(t);
      svg.appendChild(c);
    });
    var step = n <= 14 ? 1 : Math.ceil(n / 10);
    trend.forEach(function (d, idx) {
      if (idx % step === 0 || idx === n - 1) {
        var label = svgEl('text', {
          x: (padL + slot * idx + slot / 2).toFixed(1),
          y: H - 10,
          'text-anchor': 'middle',
          'class': 'chart__axis',
        });
        label.textContent = d.date.slice(5);
        svg.appendChild(label);
      }
    });
    container.appendChild(svg);
  }

  function renderHoursChart(container, hours) {
    container.textContent = '';
    if (!hours || hours.length !== 24) return;
    var W = 760, H = 200, padL = 36, padR = 12, padT = 14, padB = 28;
    var maxV = 1;
    hours.forEach(function (v) { maxV = Math.max(maxV, v); });
    var top = Math.max(2, Math.ceil(maxV / 2) * 2);
    var innerW = W - padL - padR, innerH = H - padT - padB;
    var slot = innerW / 24;
    var svg = svgEl('svg', {
      viewBox: '0 0 ' + W + ' ' + H,
      'class': 'chart',
      role: 'img',
      'aria-label': '24 小时访问分布',
    });
    for (var i = 0; i <= 2; i++) {
      var y = padT + innerH - innerH * i / 2;
      svg.appendChild(svgEl('line', {
        x1: padL, y1: y, x2: W - padR, y2: y,
        stroke: i === 0 ? '#6e6a60' : '#e7e3d9', 'stroke-width': 1,
      }));
      var axis = svgEl('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end', 'class': 'chart__axis' });
      axis.textContent = String(Math.round(top * i / 2));
      svg.appendChild(axis);
    }
    hours.forEach(function (v, h) {
      var bw = Math.max(4, slot * 0.6);
      var x = padL + slot * h + (slot - bw) / 2;
      var bh = innerH * (v / top);
      var rect = svgEl('rect', {
        x: x.toFixed(1),
        y: (padT + innerH - bh).toFixed(1),
        width: bw.toFixed(1),
        height: Math.max(0, bh).toFixed(1),
        fill: '#c2442b',
        rx: 1,
      });
      var t = svgEl('title', {});
      t.textContent = h + ':00 - ' + h + ':59 · ' + v + ' 次浏览';
      rect.appendChild(t);
      svg.appendChild(rect);
      if (h % 3 === 0) {
        var hl = svgEl('text', {
          x: (padL + slot * h + slot / 2).toFixed(1),
          y: H - 8,
          'text-anchor': 'middle',
          'class': 'chart__axis',
        });
        hl.textContent = String(h);
        svg.appendChild(hl);
      }
    });
    container.appendChild(svg);
  }

  function renderBarList(container, items) {
    container.textContent = '';
    if (!items || items.length === 0) {
      var empty = document.createElement('p');
      empty.className = 'hint';
      empty.style.margin = '0';
      empty.textContent = '暂无数据';
      container.appendChild(empty);
      return;
    }
    var max = 1;
    items.forEach(function (it) { max = Math.max(max, it.value || 0); });
    var list = document.createElement('ul');
    list.className = 'bar-list';
    items.forEach(function (it) {
      var row = document.createElement('li');
      row.className = 'bar-list__row';

      var label = document.createElement('span');
      label.className = 'bar-list__label';
      label.textContent = it.name;
      label.title = it.name;

      var track = document.createElement('span');
      track.className = 'bar-list__track';
      var fill = document.createElement('span');
      fill.className = 'bar-list__fill';
      fill.style.width = Math.max(2, (it.value / max) * 100).toFixed(1) + '%';
      track.appendChild(fill);

      var val = document.createElement('span');
      val.className = 'bar-list__value';
      val.textContent = String(it.value);

      row.appendChild(label);
      row.appendChild(track);
      row.appendChild(val);
      list.appendChild(row);
    });
    container.appendChild(list);
  }

  function buildSidebar() {
    var aside = document.getElementById('sidebar');
    if (!aside) return;
    var path = location.pathname.replace(/\/+$/, '');
    var activeKey = '';
    NAV.forEach(function (item) {
      if (item.key && path === baseClean + item.key) activeKey = item.key;
    });

    var html = '<a class="brand" href="/">public_connect</a>'
      + '<nav class="nav" aria-label="后台导航"><p class="nav__label">后台</p>';
    NAV.forEach(function (item) {
      html += '<a href="' + escapeHtml(baseClean + item.key) + '"'
        + (item.key === activeKey ? ' class="is-active" aria-current="page"' : '')
        + '><span>' + item.label + '</span><span class="n">' + item.n + '</span></a>';
    });
    html += '</nav>'
      + '<div class="sidebar__foot">'
      + '<p class="sidebar__user">已登录<b id="me">' + escapeHtml(user) + '</b></p>'
      + '<button id="logout" class="btn btn--ghost btn--sm btn--block" type="button">退出登录</button>'
      + '</div>';
    aside.innerHTML = html;

    var logout = document.getElementById('logout');
    logout.addEventListener('click', async function () {
      try {
        await fetch('/_pc/api/logout', { method: 'POST' });
      } finally {
        location.reload();
      }
    });
  }

  buildSidebar();

  window.PC = {
    base: baseClean,
    user: user,
    api: api,
    fmtSize: fmtSize,
    fmtTime: fmtTime,
    fmtAgo: fmtAgo,
    escapeHtml: escapeHtml,
    showMsg: showMsg,
    openDialog: openDialog,
    setupFilePicker: setupFilePicker,
    renderTrendChart: renderTrendChart,
    renderHoursChart: renderHoursChart,
    renderBarList: renderBarList,
  };
})();
