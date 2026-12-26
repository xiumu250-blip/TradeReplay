/* =========================================================
 * palette.js —— 方格色块调色板（2026-10-21）
 *
 * 页面上所有 <input type="color"> 的**点击入口**都改到这里：点色块不再弹系统取色器，
 * 而是弹出本模块的调色板：
 *   · 基础色卡：8 列 × 6 行方格，点一下立即生效（可以连着点、反复比较）
 *   · 常用色：用户自己攒的一组，可单删可清空，跨刷新记住（localStorage）
 *   · 自定义：系统取色器 / 手填 #hex，回车生效，「加入常用」顺手收藏
 *
 * 选中的颜色仍然写回原 input（改 value + 派发 input 事件），
 * 所以 app.js 里既有的同步（applyEma / applyTheme / syncToolUI）与存档逻辑一行都不用改。
 * ========================================================= */
(function (global) {
  'use strict';

  var doc = global.document;
  var KEY = 'kline_palette_v1';   /* 常用色的存档键（与主题 / 指标的键分开存） */
  var MAX_FAVS = 32;              /* 常用色上限：再多就成第二个基础色卡了 */
  var FALLBACK = '#f0a020';       /* 控件还没值时兜底显示（与工具栏默认画线色一致） */

  /* 基础色卡：8 列 × 6 行。每行一个色相族，自左向右由深到浅 ——
   * 「想给同一个颜色调深浅」时视线只在一行里横着走，比按色相环排更省事。 */
  var BASE_ROWS = [
    ['#0b0f17', '#1f2937', '#374151', '#6b7280', '#9ca3af', '#d1d5db', '#e5e7eb', '#ffffff'],
    ['#7f1d1d', '#b91c1c', '#dc2626', '#ef4444', '#f87171', '#fca5a5', '#db2777', '#f9a8d4'],
    ['#78350f', '#b45309', '#d97706', '#f59e0b', '#fbbf24', '#fde68a', '#ca8a04', '#fef08a'],
    ['#14532d', '#15803d', '#16a34a', '#22c55e', '#4ade80', '#bbf7d0', '#0f766e', '#5eead4'],
    ['#1e3a8a', '#1d4ed8', '#2563eb', '#3b82f6', '#60a5fa', '#bfdbfe', '#0e7490', '#a5f3fc'],
    ['#4c1d95', '#6d28d9', '#7c3aed', '#8b5cf6', '#a78bfa', '#ddd6fe', '#a21caf', '#f0abfc']
  ];

  /* 需要接上调色板的取色控件（新增颜色项时把 id 加进这张表；
   * 2026-12-24：MACD 副图已按用户要求永久删除，其三个色槽一并从表内移除；
   * 保留 EMA #colEma / ZigZag #colZigLine、BOS / CHoCH、画线、外观的色槽。
   * 真实浏览器里还会再扫一遍 input[type=color] 兜底，所以漏了也不会没人管） */
  var TARGET_IDS = [
    'colorPick',
    /* EMA 均线各行的色槽（含 #colEma 与动态行）走方格调色板 */
    'colEma',
    /* ZigZag 结构折线色槽（2026-12-25 加回）走方格调色板 */
    'colZigLine',
    /* BOS / CHoCH 的两个色槽（多头 / 空头）走方格调色板 */
    'colBosBull', 'colBosBear',
    'colBg', 'colCandleUp', 'colCandleDn', 'colBorderUp', 'colBorderDn', 'colWickUp', 'colWickDn'
  ];

  var favs = [];        /* 常用色，'#rrggbb' 小写数组 */
  var pop = null;       /* 弹层节点（index.html 里的 #palPop） */
  var curInput = null;  /* 正在编辑的那个取色控件 */
  var curAnchor = null; /* 触发弹层的色块（定位与「点外部关闭」用） */

  function $(id) { return doc ? doc.getElementById(id) : null; }

  /* ---------------- 颜色值 ---------------- */

  /* 归一化：认 #abc / #aabbcc / 不带 # 的写法，输出小写 #rrggbb；其它一律 null */
  function norm(v) {
    if (v == null) return null;
    var s = String(v).trim().toLowerCase();
    if (!s) return null;
    if (s.charAt(0) !== '#') s = '#' + s;
    if (s.length === 4) {
      s = '#' + s.charAt(1) + s.charAt(1) + s.charAt(2) + s.charAt(2) + s.charAt(3) + s.charAt(3);
    }
    return /^#[0-9a-f]{6}$/.test(s) ? s : null;
  }

  function baseSwatches() {
    var out = [];
    for (var r = 0; r < BASE_ROWS.length; r++) {
      for (var c = 0; c < BASE_ROWS[r].length; c++) out.push(BASE_ROWS[r][c]);
    }
    return out;
  }

  /* ---------------- 常用色存档 ---------------- */

  function normFavs(arr) {
    var out = [], seen = {};
    if (!arr || !arr.length) return out;
    for (var i = 0; i < arr.length && out.length < MAX_FAVS; i++) {
      var h = norm(arr[i]);
      if (!h || seen[h]) continue;
      seen[h] = 1;
      out.push(h);
    }
    return out;
  }

  function saveFavs() {
    try {
      global.localStorage.setItem(KEY, JSON.stringify({ favs: favs }));
    } catch (e) { /* 隐私模式 / 配额满：只在内存里生效，不打断操作 */ }
  }

  /* 只读不顺手回写：存档坏了就当没有，别把用户数组覆盖成空 */
  function loadFavs() {
    var raw = null;
    try { raw = global.localStorage.getItem(KEY); } catch (e) { raw = null; }
    if (!raw) { favs = []; return favs; }
    var o = null;
    try { o = JSON.parse(raw); } catch (e) { o = null; }
    favs = normFavs(o && o.favs);
    return favs;
  }

  function isFav(hex) {
    var h = norm(hex);
    return !!h && favs.indexOf(h) >= 0;
  }

  function doAdd(hex) {
    var h = norm(hex);
    if (!h) return false;
    if (favs.indexOf(h) >= 0) return false;
    if (favs.length >= MAX_FAVS) {
      notice('常用色最多 ' + MAX_FAVS + ' 个，先删几个再收藏', 'bad');
      return false;
    }
    favs.push(h);
    saveFavs();
    return true;
  }

  function doRemove(hex) {
    var h = norm(hex);
    if (!h) return false;
    var i = favs.indexOf(h);
    if (i < 0) return false;
    favs.splice(i, 1);
    saveFavs();
    return true;
  }

  function doToggle(hex) {
    var h = norm(hex);
    if (!h) return false;
    if (isFav(h)) { doRemove(h); return false; }
    doAdd(h);
    return isFav(h);
  }

  function clearFavs() {
    var n = favs.length;
    favs = [];
    saveFavs();
    refresh();
    return n;
  }

  /* 弹层底部那行提示：留在原地不自动消失（下次操作或重开面板才清），
   * 免得用户还没看清就没了。kind：'ok' 绿 / 'bad' 红 / 省略 = 常规灰。 */
  function notice(msg, kind) {
    var e = $('palErr');
    if (!e) return;
    e.textContent = msg ? String(msg) : '';
    if (e.classList) {
      e.classList.toggle('ok', kind === 'ok');
      e.classList.toggle('bad', kind === 'bad');
    }
  }

  /* ---------------- 写回控件 ---------------- */

  function fire(node, type) {
    if (!node) return;
    var ev = null;
    try {
      if (typeof global.Event === 'function') ev = new global.Event(type, { bubbles: true });
    } catch (e) { ev = null; }
    if (!ev) {
      ev = { type: type, bubbles: true, target: node };
      ev.preventDefault = function () { };
      ev.stopPropagation = function () { };
    }
    if (typeof node.dispatchEvent === 'function') node.dispatchEvent(ev);
    else if (typeof node.dispatch === 'function') node.dispatch(type, ev);
  }

  /* 把颜色写回当前控件，并让它自己那套监听器（app.js 里的 bindCol / colorPick）跑一遍 */
  function apply(hex) {
    var h = norm(hex);
    if (!h) return false;
    if (curInput) {
      curInput.value = h;
      fire(curInput, 'input');
    }
    syncCur();
    paint();
    return true;
  }

  /* ---------------- 弹层渲染 ---------------- */

  function mkSwatch(hex) {
    var b = doc.createElement('button');
    b.type = 'button';
    b.className = 'pal-sw';
    b.dataset.hex = hex;
    b.title = hex;
    b.style.background = hex;
    var s = doc.createElement('span');
    s.className = 'pal-star';
    s.textContent = '☆';
    b.appendChild(s);
    return b;
  }

  function renderFav() {
    var g = $('palFavGrid');
    if (!g) return;
    g.innerHTML = '';
    for (var i = 0; i < favs.length; i++) g.appendChild(mkSwatch(favs[i]));
    var em = $('palFavEmpty');
    if (em) em.hidden = favs.length > 0;
    var cl = $('palClearFav');
    if (cl) cl.disabled = favs.length === 0;
  }

  function renderBase() {
    var g = $('palBaseGrid');
    if (!g || g.__built) return;
    var all = baseSwatches();
    for (var i = 0; i < all.length; i++) g.appendChild(mkSwatch(all[i]));
    g.__built = true;
  }

  /* 两个网格里 80 个色块的状态一起刷：★ 是否常用、外圈是否等于当前色 */
  function paint() {
    if (!pop) return;
    var cur = curInput ? norm(curInput.value) : null;
    var grids = [$('palFavGrid'), $('palBaseGrid')];
    for (var g = 0; g < grids.length; g++) {
      var grid = grids[g];
      if (!grid) continue;
      var list = grid.querySelectorAll ? grid.querySelectorAll('.pal-sw') : [];
      for (var i = 0; i < list.length; i++) {
        var b = list[i];
        var h = b.dataset ? norm(b.dataset.hex) : null;
        var on = !!h && isFav(h);
        b.classList.toggle('on', on);
        b.classList.toggle('sel', !!h && h === cur);
        var st = b.querySelector ? b.querySelector('.pal-star') : null;
        if (st) st.textContent = on ? '★' : '☆';
      }
    }
  }

  /* 把当前控件的颜色同步到面板顶部那行读数、自定义输入框与取色器 */
  function syncCur() {
    var h = curInput ? (norm(curInput.value) || FALLBACK) : FALLBACK;
    var hex = $('palCurHex');
    if (hex) hex.textContent = h;
    var dot = $('palCurDot');
    if (dot) dot.style.background = h;
    var ti = $('palHex');
    if (ti) ti.value = h;
    var nt = $('palNative');
    if (nt) nt.value = h;
  }

  function refresh() {
    renderFav();
    renderBase();
    syncCur();
    paint();
  }

  /* ---------------- 定位 ---------------- */

  function place() {
    if (!pop || !curAnchor || pop.hidden) return;
    var r = null;
    if (typeof curAnchor.getBoundingClientRect === 'function') r = curAnchor.getBoundingClientRect();
    if (!r) return;
    var vw = global.innerWidth || 1200;
    var vh = global.innerHeight || 800;
    var w = pop.offsetWidth || 272;
    var h = pop.offsetHeight || 430;
    var gap = 6;
    var left = r.left;
    var top = r.bottom + gap;
    /* 右边 / 下边放不下就翻到另一侧，最后兜底夹进视口 */
    if (left + w > vw - 8) left = vw - 8 - w;
    if (left < 8) left = 8;
    if (top + h > vh - 8) {
      var up = r.top - gap - h;
      top = up >= 8 ? up : Math.max(8, vh - 8 - h);
    }
    pop.style.position = 'fixed';
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  /* ---------------- 开 / 关 ---------------- */

  function open(input, anchor) {
    if (!pop) buildPop();
    if (!pop || !input) return false;
    /* ★ 原生全屏时只有 fullscreen 元素（#chartWrap）的子树会被渲染，而 #palPop 挂在
     *   body 顶层 —— 不换挂过去的话，面板 hidden 已经是 false 却看不见，
     *   表现就是「全屏下点色块没反应，退出全屏后突然冒出来」。
     *   搬由 app 统一负责（它记着原父节点与原下标，退出全屏能原样插回）。 */
    if (global.__KLINE_APP__ && typeof global.__KLINE_APP__.syncFullscreenOverlays === 'function') {
      global.__KLINE_APP__.syncFullscreenOverlays();
    }
    curInput = input;
    curAnchor = anchor || input;
    loadFavs();
    refresh();
    notice('');
    pop.hidden = false;
    place();
    return true;
  }

  function close() {
    if (pop) pop.hidden = true;
    curInput = null;
    curAnchor = null;
  }

  function isOpen() { return !!(pop && !pop.hidden); }

  /* ---------------- 事件绑定 ---------------- */

  function pickHex(node) {
    if (!node) return null;
    if (node.dataset && node.dataset.hex) return norm(node.dataset.hex);
    return null;
  }

  function bindPop() {
    var cl = $('palClose');
    if (cl) cl.addEventListener('click', function (e) {
      if (e && e.preventDefault) e.preventDefault();
      close();
    });

    /* 两个网格共用一套委托：点★ = 收藏 / 取消收藏，点色块本体 = 立即生效 */
    var grids = [$('palFavGrid'), $('palBaseGrid')];
    for (var g = 0; g < grids.length; g++) {
      (function (grid) {
        if (!grid) return;
        grid.addEventListener('click', function (e) {
          var t = e && e.target;
          var sw = t && t.closest ? t.closest('.pal-sw') : null;
          if (!sw) return;
          var h = pickHex(sw);
          if (!h) return;
          if (e.preventDefault) e.preventDefault();
          var star = t.closest ? t.closest('.pal-star') : null;
          if (star) {
            var on = doToggle(h);
            notice(on ? '已加入常用色' : '已从常用色移除', on ? 'ok' : '');
          } else {
            notice('');
            apply(h);
          }
          refresh();
        });
      })(grids[g]);
    }

    var add = $('palAdd');
    if (add) add.addEventListener('click', function () {
      var h = norm($('palHex') ? $('palHex').value : null);
      if (!h) { notice('请填 6 位十六进制色值，例如 #f0a020', 'bad'); return; }
      if (isFav(h)) notice('这个颜色已经在常用色里了');
      else if (!doAdd(h)) return;
      else notice('已加入常用色', 'ok');
      apply(h);
      refresh();
    });

    /* 手填色值：输入时就预览（只动顶部读数与取色器，不写回控件），回车才生效 */
    var ti = $('palHex');
    if (ti) {
      ti.addEventListener('input', function () {
        var h = norm(this.value);
        if (!h) { notice('色值需为 # 加 6 位十六进制', 'bad'); return; }
        notice('');
        var dot = $('palCurDot');
        if (dot) dot.style.background = h;
        var nt = $('palNative');
        if (nt) nt.value = h;
        var lab = $('palCurHex');
        if (lab) lab.textContent = h;
      });
      ti.addEventListener('keydown', function (e) {
        if (!e) return;
        var k = e.key || e.keyCode;
        if (k !== 'Enter' && k !== 13) return;
        if (e.preventDefault) e.preventDefault();
        var h = norm(this.value);
        if (!h) { notice('色值需为 # 加 6 位十六进制', 'bad'); return; }
        notice('');
        apply(h);
      });
    }

    /* 系统取色器：拖一下就生效，适合「就是这个色，但我说不出色值」的场合 */
    var nt = $('palNative');
    if (nt) nt.addEventListener('input', function () {
      notice('');
      apply(this.value);
    });

    var cf = $('palClearFav');
    if (cf) cf.addEventListener('click', function () {
      if (!favs.length) { notice('常用色已经是空的'); return; }
      if (typeof global.confirm === 'function' && !global.confirm('清空全部常用色？')) return;
      clearFavs();
      notice('常用色已清空', 'ok');
    });

    /* 点面板外面关掉（用 mousedown，手感比 click 早半拍；捕获阶段确保先于画布处理） */
    doc.addEventListener('mousedown', function (e) {
      if (!pop || pop.hidden) return;
      var t = e && e.target;
      if (!t) return;
      if (pop.contains && pop.contains(t)) return;
      /* 再点一次触发它的色块时，交给那个色块自己的 click 去 toggle，别在这里先关 */
      if (curAnchor && (curAnchor === t || (curAnchor.contains && curAnchor.contains(t)))) return;
      close();
    }, true);

    /* 滚动 / 缩放窗口后弹层要跟着色块走，否则会飘在半空 */
    global.addEventListener('scroll', function () { if (isOpen()) place(); }, true);
    global.addEventListener('resize', function () { if (isOpen()) place(); });
  }

  function buildPop() {
    pop = $('palPop');
    if (!pop || pop.__bound) return pop;
    pop.__bound = true;
    bindPop();
    return pop;
  }

  /* ---------------- 把控件接进来 ---------------- */

  /* 包一层 .pal-wrap：原 input 仍是唯一的「当前颜色」显示源（值一变色块就跟着变），
   * 上面盖一层透明 .pal-hit 接点击 —— 这样系统取色器就不会再被唤起。 */
  function attach(input) {
    if (!input || input.__palBound) return false;
    var parent = input.parentNode;
    if (!parent) return false;
    input.__palBound = true;
    var wrap = doc.createElement('span');
    wrap.className = 'pal-wrap';
    parent.insertBefore(wrap, input);
    wrap.appendChild(input);
    var hit = doc.createElement('span');
    hit.className = 'pal-hit';
    hit.title = '点击选颜色（方格色卡 + 常用色 + 自定义）';
    wrap.appendChild(hit);
    hit.addEventListener('click', function (e) {
      if (e && e.preventDefault) e.preventDefault();
      if (e && e.stopPropagation) e.stopPropagation();
      /* 同一个色块再点一次 = 收起（切换手感） */
      if (curInput === input && isOpen()) { close(); return; }
      open(input, hit);
    });
    return true;
  }

  function init() {
    if (!doc) return false;
    loadFavs();
    var i, node;
    for (i = 0; i < TARGET_IDS.length; i++) {
      node = $(TARGET_IDS[i]);
      if (node) attach(node);
    }
    /* 兜底：真实浏览器里把没登记的取色控件也接上（弹层自己的取色器除外） */
    var all = typeof doc.querySelectorAll === 'function' ? doc.querySelectorAll('input[type=color]') : [];
    for (i = 0; i < all.length; i++) {
      node = all[i];
      if (!node || node.__palBound) continue;
      if (node.closest && node.closest('.pal-pop')) continue;
      if (String(node.type || '').toLowerCase() !== 'color') continue;
      attach(node);
    }
    buildPop();
    /* 先把色卡与常用色渲染好：这样第一次点开时不会闪一下空网格 */
    refresh();
    return true;
  }

  global.Palette = {
    init: init,
    attach: attach,
    open: open,
    close: close,
    isOpen: isOpen,
    key: KEY,
    maxFavs: MAX_FAVS,
    baseSwatches: baseSwatches,
    favs: function () { return favs.slice(); },
    isFav: isFav,
    addFav: function (h) { var r = doAdd(h); refresh(); return r; },
    removeFav: function (h) { var r = doRemove(h); refresh(); return r; },
    toggleFav: function (h) { var r = doToggle(h); refresh(); return r; },
    clearFavs: clearFavs,
    setFavs: function (arr) { favs = normFavs(arr); saveFavs(); refresh(); return favs.slice(); },
    applyHex: function (h) { return apply(h); },
    currentHex: function () { return curInput ? norm(curInput.value) : null; }
  };
})(typeof window !== 'undefined' ? window : this);
