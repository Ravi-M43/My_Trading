(function () {
  'use strict';
  const $ = (s, r) => (r || document).querySelector(s), $$ = (s, r) => [...(r || document).querySelectorAll(s)];
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num2 = n => (+n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const inr = n => (n < 0 ? '-' : '') + '₹' + Math.abs(+n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sgn = n => (n > 0 ? '+' : n < 0 ? '-' : '');
  const pct = n => sgn(n) + Math.abs(+n || 0).toFixed(2) + '%';
  const cl = n => (n > 0 ? 'up' : n < 0 ? 'down' : '');
  const LS = { g: k => { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }, s: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } } };

  function toast(msg, type, ms) {
    let box = $('#toast'); if (!box) { box = document.createElement('div'); box.id = 'toast'; document.body.append(box); }
    const d = document.createElement('div'); d.className = 't ' + (type || ''); d.textContent = msg; box.append(d);
    setTimeout(() => d.remove(), ms || (type === 'err' ? 7000 : 3800));
  }
  async function api(path, opt) {
    opt = opt || {};
    let r;
    try {
      r = await fetch(path, { method: opt.method || 'GET', headers: opt.body ? { 'Content-Type': 'application/json' } : undefined, body: opt.body ? JSON.stringify(opt.body) : undefined, credentials: 'same-origin' });
    } catch (e) { throw new Error('Cannot reach the server. Check your connection.'); }
    let j = null; try { j = await r.json(); } catch (e) { /* not json */ }
    if (r.status === 401 && !path.startsWith('/auth/') && !path.startsWith('/settings/password')) {
      location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search); throw new Error('Signed out');
    }
    if (!r.ok) throw new Error((j && j.errorMessage) || ('Request failed (' + r.status + ')'));
    return j;
  }

  /* ---------- live prices (server-sent events) ---------- */
  const T = {}, listeners = new Set(), want = new Map();
  let es = null, srv = { live: false, msg: 'Connecting…', creds: true }, fireTimer = null, subTimer = null;
  const K = (s, i) => s + ':' + i;
  function ingest(arr) {
    const now = Date.now();
    for (const x of arr) {
      const t = T[x.k] || (T[x.k] = { hist: [] }), prev = t.ltp;
      Object.assign(t, x); delete t.k; t.rx = now;
      if (x.ltp && x.ltp !== prev) { t.hist.push(x.ltp); if (t.hist.length > 60) t.hist.shift(); }
    }
  }
  function fire() { if (fireTimer) return; fireTimer = setTimeout(() => { fireTimer = null; paintStatus(); listeners.forEach(f => { try { f(); } catch (e) { console.error(e); } }); }, 800); }
  function startFeed() {
    if (es) return;
    es = new EventSource('/feed/stream');
    es.onopen = () => resend();
    es.onmessage = e => { try { ingest((JSON.parse(e.data).t) || []); fire(); } catch (_) { /* ignore */ } };
    es.addEventListener('status', e => { try { srv = JSON.parse(e.data); paintStatus(); } catch (_) { /* ignore */ } });
    es.onerror = () => {
      if (es.readyState === 2) { es = null; fetch('/auth/status').then(r => r.json()).then(s => { if (!s.authed) location.href = '/login.html'; else setTimeout(startFeed, 3000); }).catch(() => setTimeout(startFeed, 5000)); }
    };
  }
  function postSubs(list) { if (list.length) fetch('/feed/sub', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ list }) }).catch(() => {}); }
  function resend() { postSubs([...want.values()]); }
  function watch(list) {
    const fresh = [];
    for (const x of list) { if (!x || !x.id) continue; const k = K(x.seg, x.id); if (!want.has(k)) { const i = { seg: x.seg, id: String(x.id), sym: x.sym || '' }; want.set(k, i); fresh.push(i); } }
    if (fresh.length) { clearTimeout(subTimer); subTimer = setTimeout(resend, 150); }
  }
  function paintStatus() {
    const dot = $('#live .dot'), st = $('#st'); if (!dot) return;
    const now = Date.now(); let d = 0, y = 0;
    for (const k in T) { const t = T[k]; if (t.src === 'dhan') d = Math.max(d, t.rx || 0); else if (t.src === 'yahoo') y = Math.max(y, t.rx || 0); }
    let c, txt;
    if (!srv.creds) { c = 'bad'; txt = 'Add Dhan keys in Settings'; }
    else if (now - d < 30000) { c = 'ok'; txt = 'Live · Dhan'; }
    else if (y && now - y < 120000) { c = 'warn'; txt = 'Delayed · Yahoo'; }
    else if (srv.live) { c = 'ok'; txt = 'Dhan connected'; }
    else { c = 'bad'; txt = 'No price feed'; }
    dot.className = 'dot ' + c; st.textContent = txt; $('#live').title = srv.msg || '';
  }

  /* ---------- data + maths ---------- */
  const D = { funds: null, holdings: [], positions: [], orders: [], trades: [] };
  const PATH = { funds: 'fundlimit', holdings: 'holdings', positions: 'positions', orders: 'orders', trades: 'trades' };
  const EMPTYMSG = /no (holdings|positions|orders|trades|data)|not available|no records/i;
  async function loadData(keys) {
    const res = await Promise.allSettled(keys.map(k => api('/api/' + PATH[k])));
    let okc = 0, err = null;
    res.forEach((r, i) => {
      const k = keys[i];
      if (r.status === 'fulfilled') { okc++; D[k] = k === 'funds' ? (r.value || null) : (Array.isArray(r.value) ? r.value : []); }
      else if (EMPTYMSG.test(r.reason.message) && k !== 'funds') { okc++; D[k] = []; }
      else err = err || r.reason;
    });
    D.err = err ? err.message : null;
    if (!okc && err) throw err;
    watch([...D.holdings.map(h => ({ seg: hseg(h), id: h.securityId, sym: h.tradingSymbol })), ...D.positions.map(p => ({ seg: p.exchangeSegment, id: p.securityId, sym: p.tradingSymbol }))]);
    return D;
  }
  const hseg = h => (h.exchange === 'BSE' ? 'BSE_EQ' : 'NSE_EQ');
  const px = (s, i) => (T[K(s, i)] || {}).ltp;
  const chg = (s, i) => { const t = T[K(s, i)]; if (!t || !t.ltp || !t.close) return null; return { abs: t.ltp - t.close, p: (t.ltp - t.close) / t.close * 100 }; };
  function holdRows() {
    return D.holdings.map(h => {
      const seg = hseg(h), l = px(seg, h.securityId) || 0, q = +h.totalQty, avg = +h.avgCostPrice, inv = q * avg, c = chg(seg, h.securityId);
      return { ...h, seg, ltp: l, q, inv, cur: l ? q * l : null, pl: l ? q * (l - avg) : null, plp: l && avg ? (l - avg) / avg * 100 : null, day: c ? c.abs * q : null };
    });
  }
  function holdSum(H) {
    const pr = H.filter(h => h.ltp), inv = H.reduce((a, h) => a + h.inv, 0), invP = pr.reduce((a, h) => a + h.inv, 0), cur = pr.reduce((a, h) => a + h.cur, 0), day = pr.reduce((a, h) => a + (h.day || 0), 0);
    return { inv, cur, pl: cur - invP, plp: invP ? (cur - invP) / invP * 100 : 0, day, missing: H.length - pr.length, n: H.length, priced: pr.length };
  }
  function posRows() {
    return D.positions.map(p => {
      const q = +p.netQty, cost = +(p.costPrice || (q >= 0 ? p.buyAvg : p.sellAvg)) || 0, l = px(p.exchangeSegment, p.securityId), mul = +p.multiplier || 1;
      const un = l && q ? (l - cost) * q * mul : (+p.unrealizedProfit || 0);
      return { ...p, q, cost, ltp: l, tot: un + (+p.realizedProfit || 0) };
    });
  }
  const availBal = () => (D.funds ? (D.funds.availabelBalance != null ? D.funds.availabelBalance : D.funds.availableBalance) : null);

  /* ---------- rendering helpers ---------- */
  const stockUrl = i => '/stock.html?seg=' + encodeURIComponent(i.seg) + '&id=' + encodeURIComponent(i.id) + '&sym=' + encodeURIComponent(i.sym || '');
  function spark(s, i, w, h) {
    w = w || 90; h = h || 34; const t = T[K(s, i)];
    if (!t || t.hist.length < 2) return `<svg width="${w}" height="${h}"></svg>`;
    const a = t.hist, mn = Math.min(...a), mx = Math.max(...a), rg = mx - mn || 1, up = a[a.length - 1] >= a[0];
    return `<svg width="${w}" height="${h}"><polyline fill="none" stroke="${up ? 'var(--up)' : 'var(--down)'}" stroke-width="1.8" stroke-linejoin="round" points="${a.map((v, n) => (n / (a.length - 1) * w).toFixed(1) + ',' + (h - 3 - (v - mn) / rg * (h - 6)).toFixed(1)).join(' ')}"/></svg>`;
  }
  function quote(s, i) {
    const p = px(s, i), c = chg(s, i);
    return `<span class="num"><b class="sym">${p ? inr(p) : '—'}</b>${c ? `<div class="sub ${cl(c.abs)}">${sgn(c.abs)}${Math.abs(c.abs).toFixed(2)} (${pct(c.p)})</div>` : ''}</span>`;
  }
  function tbl(cols, rows, empty, attr) {
    if (!rows.length) return `<div class="card empty"><h3>${empty[0]}</h3>${empty[1]}</div>`;
    return `<div class="wrap"><table><thead><tr>${cols.map(c => `<th class="${c.r ? 'r' : ''}">${c.h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr ${attr ? attr(r) : ''}>${cols.map(c => `<td class="${c.r ? 'r num' : ''}">${c.f(r)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  const nm = (r, seg) => `<div class="sym">${esc(r.tradingSymbol || r.securityId)}</div><div class="sub">${esc(seg || r.exchangeSegment || '')}</div>`;
  const side = r => `<span class="chip ${r.transactionType === 'BUY' ? 'g' : 'r'}">${esc(r.transactionType)}</span>`;
  const stat = s => `<span class="chip ${s === 'TRADED' ? 'g' : ['REJECTED', 'CANCELLED', 'EXPIRED'].includes(s) ? 'r' : 'y'}">${esc(s)}</span>`;
  const plc = (v, p) => `<span class="${cl(v)}">${sgn(v)}${inr(Math.abs(v))}${p != null ? `<div class="sub ${cl(v)}">${pct(p)}</div>` : ''}</span>`;
  const goAttr = (seg, id, sym) => `data-go="${esc(stockUrl({ seg, id, sym }))}"`;
  document.addEventListener('click', e => {
    const g = e.target.closest('[data-go]');
    if (g && !e.target.closest('button,a,input,select')) location.href = g.dataset.go;
  });

  function confirmDialog(o) {
    return new Promise(res => {
      const m = document.createElement('div'); m.className = 'modal';
      m.innerHTML = `<div class="sheet" role="dialog" aria-modal="true"><h3>${esc(o.title)}</h3>${(o.lines || []).map(l => `<div class="ln"><span class="mute">${esc(l[0])}</span><b>${esc(l[1])}</b></div>`).join('')}${o.note ? `<p class="note">${esc(o.note)}</p>` : ''}<div class="act"><button class="btn gh" data-v="0">Cancel</button><button class="btn ${o.cls || ''}" data-v="1">${esc(o.ok || 'Confirm')}</button></div></div>`;
      const done = v => { m.remove(); document.removeEventListener('keydown', key); res(v); };
      const key = e => { if (e.key === 'Escape') done(false); };
      m.onclick = e => { if (e.target === m) done(false); const b = e.target.closest('[data-v]'); if (b) done(b.dataset.v === '1'); };
      document.addEventListener('keydown', key); document.body.append(m); const b = $('[data-v="1"]', m); if (b) b.focus();
    });
  }

  /* ---------- page shell ---------- */
  const NAV = [['/', 'Explore', 'home'], ['/holdings.html', 'Holdings', 'holdings'], ['/positions.html', 'Positions', 'positions'], ['/orders.html', 'Orders', 'orders'], ['/trades.html', 'Trades', 'trades'], ['/settings.html', 'Settings', 'settings']];
  const TICK = [{ seg: 'IDX_I', id: '13', sym: 'NIFTY 50' }, { seg: 'IDX_I', id: '25', sym: 'BANK NIFTY' }, { seg: 'IDX_I', id: '51', sym: 'SENSEX' }, { seg: 'IDX_I', id: 'VIX', sym: 'INDIA VIX' }];
  function renderTicker() {
    const el = $('#tick'); if (!el) return;
    el.innerHTML = TICK.map(x => { const c = chg(x.seg, x.id), p = px(x.seg, x.id); return `<span><b>${esc(x.sym)}</b><span class="num">${p ? num2(p) : '—'}</span> <span class="num ${cl(c && c.abs)}">${c ? (c.abs >= 0 ? '▲ ' : '▼ ') + Math.abs(c.abs).toFixed(2) + ' (' + pct(c.p) + ')' : ''}</span></span>`; }).join('');
  }
  function applyBrand(b) { b = b || 'My Trading'; const n = $('.bn'), l = $('.logo'); if (n) n.textContent = b; if (l) l.textContent = b[0].toUpperCase(); document.title = b; }
  function setTheme(t) { document.documentElement.dataset.theme = t; LS.s('theme', t); const b = $('#theme'); if (b) b.textContent = t === 'dark' ? '☀' : '☾'; }
  function mountShell(active) {
    const brand = LS.g('brand') || 'My Trading';
    document.body.insertAdjacentHTML('afterbegin', `<header class="nav"><a class="brand" href="/"><span class="logo">${esc(brand[0].toUpperCase())}</span><span class="bn">${esc(brand)}</span></a>
      <div class="sw"><input id="q" placeholder="Search stocks, indices, futures…  ( / )" autocomplete="off" aria-label="Search instruments"><div class="dd" id="dd"></div></div>
      <nav class="tabs">${NAV.map(n => `<a href="${n[0]}" class="${n[2] === active ? 'on' : ''}">${n[1]}</a>`).join('')}</nav>
      <div class="live" id="live"><span class="dot"></span><span id="st">Connecting…</span></div>
      <button class="ib" id="theme" aria-label="Toggle theme"></button><button class="ib" id="logout" title="Sign out" aria-label="Sign out">⎋</button></header><div class="ticker" id="tick"></div>`);
    setTheme(document.documentElement.dataset.theme || 'light');
    $('#theme').onclick = () => { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; setTheme(t); api('/settings', { method: 'POST', body: { theme: t } }).catch(() => {}); };
    $('#logout').onclick = async () => { try { await api('/auth/logout', { method: 'POST', body: {} }); } catch (e) { /* ignore */ } location.href = '/login.html'; };
    const q = $('#q'), dd = $('#dd'); let st, seq = 0, hits = [];
    q.oninput = () => {
      clearTimeout(st); const v = q.value.trim(); if (!v) { dd.classList.remove('on'); return; }
      st = setTimeout(async () => {
        const my = ++seq; dd.classList.add('on'); dd.innerHTML = '<div class="hit mute">Searching… (the first search can take a few seconds)</div>';
        try {
          const r = await api('/search?q=' + encodeURIComponent(v)); if (my !== seq) return; hits = r;
          dd.innerHTML = r.length ? r.map((s, i) => `<div class="hit" data-i="${i}"><div><b>${esc(s.sym)}</b><small>${esc(s.name)}${s.exp ? ' · exp ' + esc(s.exp) : ''}</small></div><span class="chip">${esc(s.seg)}</span></div>`).join('') : '<div class="hit mute">No matches</div>';
        } catch (e) { if (my === seq) dd.innerHTML = `<div class="hit mute">${esc(e.message)}</div>`; }
      }, 250);
    };
    dd.onclick = e => { const h = e.target.closest('[data-i]'); if (!h) return; const s = hits[+h.dataset.i]; location.href = stockUrl({ seg: s.seg, id: s.id, sym: s.sym }); };
    q.onkeydown = e => { if (e.key === 'Enter') { const f = $('.hit[data-i]', dd); if (f) f.click(); } if (e.key === 'Escape') { dd.classList.remove('on'); q.blur(); } };
    document.addEventListener('click', e => { if (!e.target.closest('.sw')) dd.classList.remove('on'); });
    document.addEventListener('keydown', e => { if ((e.key === '/' || (e.key === 'k' && (e.ctrlKey || e.metaKey))) && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); q.focus(); } });
  }
  const ready = {};
  function init(active) {
    document.documentElement.dataset.theme = LS.g('theme') || 'light';
    mountShell(active);
    watch(TICK);
    startFeed(); listeners.add(renderTicker); renderTicker(); paintStatus();
    ready.settings = api('/settings').then(s => { LS.s('brand', s.brand); applyBrand(s.brand); if (s.theme && s.theme !== document.documentElement.dataset.theme) setTheme(s.theme); return s; }).catch(() => ({ defaultChart: 'line' }));
    return ready.settings;
  }
  let down = false;
  document.addEventListener('mousedown', () => { down = true; }); document.addEventListener('mouseup', () => { down = false; });
  const busy = () => down || document.hidden;
  function every(fn, ms) { setInterval(() => { if (!document.hidden) fn(); }, ms); }
  function onTick(fn) { listeners.add(() => { if (!busy()) fn(); }); }

  window.App = { $, $$, esc, num2, inr, sgn, pct, cl, LS, toast, api, T, K, D, loadData, holdRows, holdSum, posRows, availBal, px, chg, hseg, stockUrl, spark, quote, tbl, nm, side, stat, plc, goAttr, confirmDialog, init, watch, onTick, every, busy, setTheme, renderTicker, ready, applyBrand };
})();
