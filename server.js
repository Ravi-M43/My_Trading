'use strict';
/* My Trading Console - server
   Run:  npm install && npm start      (Node 18+)
   Settings live in appsettings.json next to this file (override path with APPSETTINGS_PATH). */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
let WS;
try { WS = require('ws'); } catch (e) { console.error('Missing dependency. Please run:  npm install'); process.exit(1); }

const SETTINGS_PATH = process.env.APPSETTINGS_PATH || path.join(__dirname, 'appsettings.json');
const DHAN_API = process.env.DHAN_API_BASE || 'https://api.dhan.co/v2';
const FEED_URL = process.env.DHAN_FEED_URL || 'wss://api-feed.dhan.co';
const YAHOO_HOSTS = process.env.YAHOO_BASE ? [process.env.YAHOO_BASE] : ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const SCRIP_URL = process.env.SCRIP_URL || 'https://images.dhan.co/api-data/api-scrip-master.csv';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const PUB = path.join(__dirname, 'public');

/* ================= appsettings.json ================= */
const DEFAULTS = { appName: 'My Trading', userName: '', port: 3000, defaultChart: 'line', theme: 'light', dhanClientId: '', dhanAccessToken: '', passwordHash: '', sessionSecret: '', watchlist: [] };
const hashPw = pw => { const salt = crypto.randomBytes(16).toString('hex'); return 'scrypt$' + salt + '$' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
const checkPw = (pw, h) => {
  const [a, salt, hex] = String(h || '').split('$');
  if (a !== 'scrypt' || !salt || !hex) return false;
  const want = Buffer.from(hex, 'hex'), got = crypto.scryptSync(String(pw), salt, 64);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
};
let persisted = true;
function loadSettings() {
  let o = {};
  try { o = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')); } catch (e) { /* first run */ }
  const s = { ...DEFAULTS, ...o };
  if (!s.dhanClientId && process.env.DHAN_CLIENT_ID) s.dhanClientId = process.env.DHAN_CLIENT_ID;
  if (!s.dhanAccessToken && process.env.DHAN_ACCESS_TOKEN) s.dhanAccessToken = process.env.DHAN_ACCESS_TOKEN;
  if (!s.passwordHash && process.env.APP_PASSWORD) s.passwordHash = hashPw(process.env.APP_PASSWORD);
  if (!s.sessionSecret) s.sessionSecret = crypto.randomBytes(32).toString('hex');
  if (!Array.isArray(s.watchlist)) s.watchlist = [];
  return s;
}
function saveSettings() {
  const tmp = SETTINGS_PATH + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(S, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, SETTINGS_PATH);
    persisted = true;
  } catch (e) {
    persisted = false;
    console.error('Could not write ' + SETTINGS_PATH + ': ' + e.message + ' (settings kept in memory only)');
  }
  return persisted;
}
let S = loadSettings();
saveSettings();
const PORT = +process.env.PORT || +S.port || 3000;
const displayName = () => (S.userName ? S.userName + "'s Trading" : S.appName || 'My Trading');

/* ================= helpers ================= */
const httpErr = (status, message) => { const e = new Error(message); e.status = status; return e; };
const json = (res, code, obj, headers = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};
async function readBody(req, limit = 1e6) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw httpErr(413, 'Request too large'); chunks.push(c); }
  const t = Buffer.concat(chunks).toString('utf8');
  if (!t) return {};
  try { return JSON.parse(t); } catch (e) { throw httpErr(400, 'Invalid JSON'); }
}
const clean = (v, max) => String(v == null ? '' : v).replace(/[<>"'`]/g, '').trim().slice(0, max);

/* ================= sessions ================= */
const sign = v => crypto.createHmac('sha256', S.sessionSecret).update(v).digest('hex');
function sessionCookie(req) {
  const exp = String(Date.now() + 7 * 864e5);
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
  return 'sid=' + exp + '.' + sign(exp) + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800' + secure;
}
function authed(req) {
  const m = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const [v, sig] = m[1].split('.');
  if (!v || !sig || !/^\d+$/.test(v)) return false;
  const good = sign(v);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return false;
  return +v > Date.now();
}
const attempts = new Map();
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function tooMany(ip) { const a = attempts.get(ip); return a && a.n >= 5 && a.until > Date.now(); }
function failed(ip) { const a = attempts.get(ip) || { n: 0, until: 0 }; a.n++; a.until = Date.now() + 5 * 60000; attempts.set(ip, a); }

/* ================= Dhan REST ================= */
const dhanCache = new Map();
async function dhan(method, pth, body) {
  if (!S.dhanAccessToken || !S.dhanClientId) throw httpErr(400, 'Add your Dhan Client ID and Access Token in Settings first.');
  let r;
  try {
    r = await fetch(DHAN_API + pth, {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'access-token': S.dhanAccessToken, 'client-id': S.dhanClientId },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) { throw httpErr(502, 'Could not reach Dhan: ' + e.message); }
  const t = await r.text();
  let j; try { j = t ? JSON.parse(t) : {}; } catch (e) { j = { raw: t.slice(0, 200) }; }
  return { status: r.status, json: j };
}
function dhanMsg(r) {
  const j = r.json || {};
  let m = j.errorMessage || j.message || (j.remarks && (j.remarks.error_message || (typeof j.remarks === 'string' ? j.remarks : ''))) ||
    (j.data && typeof j.data === 'object' ? Object.values(j.data).join('; ') : '') || j.raw || ('HTTP ' + r.status);
  const code = j.errorCode || j.errorType;
  let s = (code ? '[' + code + '] ' : '') + String(m).slice(0, 300);
  if (r.status === 401 || /DH-901|invalid.?token|token.*expired/i.test(s)) s += ' - your access token looks invalid or expired. Generate a new one in Dhan and paste it in Settings.';
  else if (/\bip\b/i.test(s) && /(whitelist|static|allowed|not)/i.test(s)) s += " - Dhan requires your server's static IP to be added in your Dhan API settings before orders can be placed.";
  return s;
}
const ok2xx = r => r.status >= 200 && r.status < 300;

const ORDER_ENUM = {
  transactionType: ['BUY', 'SELL'],
  exchangeSegment: ['NSE_EQ', 'BSE_EQ', 'NSE_FNO', 'BSE_FNO', 'NSE_CURRENCY', 'BSE_CURRENCY', 'MCX_COMM'],
  productType: ['INTRADAY', 'CNC', 'MARGIN'],
  orderType: ['MARKET', 'LIMIT', 'STOP_LOSS', 'STOP_LOSS_MARKET'],
  validity: ['DAY', 'IOC'],
};
function buildOrder(b) {
  for (const k in ORDER_ENUM) if (!ORDER_ENUM[k].includes(b[k])) throw httpErr(400, 'Invalid ' + k + '.');
  const id = String(b.securityId || '').trim();
  if (!/^\d+$/.test(id)) throw httpErr(400, 'Invalid security ID. Pick the stock using the search box.');
  const quantity = Math.floor(+b.quantity);
  if (!(quantity >= 1)) throw httpErr(400, 'Quantity must be at least 1.');
  const price = +b.price || 0, triggerPrice = +b.triggerPrice || 0;
  if ((b.orderType === 'LIMIT' || b.orderType === 'STOP_LOSS') && !(price > 0)) throw httpErr(400, 'Enter a price for this order type.');
  if ((b.orderType === 'STOP_LOSS' || b.orderType === 'STOP_LOSS_MARKET') && !(triggerPrice > 0)) throw httpErr(400, 'Enter a trigger price for stop-loss orders.');
  return {
    dhanClientId: String(S.dhanClientId), correlationId: ('web' + Date.now().toString(36)).slice(0, 30),
    transactionType: b.transactionType, exchangeSegment: b.exchangeSegment, productType: b.productType, orderType: b.orderType,
    validity: b.validity, securityId: id, quantity, disclosedQuantity: 0, price: b.orderType === 'MARKET' || b.orderType === 'STOP_LOSS_MARKET' ? 0 : price,
    triggerPrice: b.orderType.startsWith('STOP') ? triggerPrice : 0, afterMarketOrder: false,
  };
}
async function apiProxy(req, res, m, pth) {
  if (!/^\/(fundlimit|positions|holdings|trades|profile|orders(\/[\w-]+)?)$/.test(pth)) throw httpErr(404, 'Unknown API path');
  if (m === 'GET') {
    const c = dhanCache.get(pth), ttl = pth === '/profile' ? 30000 : 3000;
    if (c && Date.now() - c.t < ttl) return json(res, 200, c.v);
    const r = await dhan('GET', pth);
    if (!ok2xx(r)) throw httpErr(502, dhanMsg(r));
    dhanCache.set(pth, { t: Date.now(), v: r.json });
    return json(res, 200, r.json);
  }
  if (m === 'POST' && pth === '/orders') {
    const r = await dhan('POST', '/orders', buildOrder(await readBody(req)));
    dhanCache.clear();
    if (!ok2xx(r)) throw httpErr(502, dhanMsg(r));
    return json(res, 200, r.json);
  }
  if (m === 'DELETE' && pth.startsWith('/orders/')) {
    const r = await dhan('DELETE', pth);
    dhanCache.clear();
    if (!ok2xx(r)) throw httpErr(502, dhanMsg(r));
    return json(res, 200, r.json);
  }
  throw httpErr(405, 'Method not allowed');
}

/* ================= instrument search ================= */
let scrips = null, scripLoading = null;
const SEG = { 'NSE:E': 'NSE_EQ', 'BSE:E': 'BSE_EQ', 'NSE:D': 'NSE_FNO', 'BSE:D': 'BSE_FNO', 'MCX:M': 'MCX_COMM', 'NSE:C': 'NSE_CURRENCY', 'BSE:C': 'BSE_CURRENCY', 'NSE:I': 'IDX_I', 'BSE:I': 'IDX_I' };
function loadScrips() {
  if (scrips) return Promise.resolve(scrips);
  if (!scripLoading) scripLoading = (async () => {
    const r = await fetch(SCRIP_URL, { signal: AbortSignal.timeout(90000) });
    if (!r.ok) throw new Error('Instrument list download failed (HTTP ' + r.status + ')');
    const lines = (await r.text()).split('\n');
    const h = lines[0].trim().split(',');
    const ix = n => h.indexOf(n);
    const [iE, iS, iId, iIn, iSym, iName, iSer, iExp] = ['SEM_EXM_EXCH_ID', 'SEM_SEGMENT', 'SEM_SMST_SECURITY_ID', 'SEM_INSTRUMENT_NAME', 'SEM_TRADING_SYMBOL', 'SEM_SYMBOL_NAME', 'SEM_SERIES', 'SEM_EXPIRY_DATE'].map(ix);
    if ([iE, iS, iId, iIn, iSym].some(i => i < 0)) throw new Error('Unexpected instrument list format');
    const keep = new Set(['EQUITY', 'INDEX', 'FUTIDX', 'FUTSTK', 'FUTCOM']), out = [];
    for (let i = 1; i < lines.length; i++) {
      const c = lines[i].split(',');
      if (!keep.has(c[iIn])) continue;
      if (c[iIn] === 'EQUITY' && c[iSer] && c[iSer] !== 'EQ') continue;
      const seg = SEG[c[iE] + ':' + c[iS]];
      if (!seg) continue;
      out.push({ seg, id: c[iId], sym: c[iSym], name: (c[iName] || '').trim(), type: c[iIn], exp: (c[iExp] || '').slice(0, 10) });
    }
    scrips = out; return out;
  })().catch(e => { scripLoading = null; throw e; });
  return scripLoading;
}
async function search(q) {
  q = q.toUpperCase().trim();
  if (!q) return [];
  const all = await loadScrips(), hits = [];
  for (const s of all) {
    const sy = s.sym.toUpperCase(), nm = s.name.toUpperCase();
    const score = sy === q ? 0 : sy.startsWith(q) ? 1 : nm.startsWith(q) ? 2 : (sy.includes(q) || nm.includes(q)) ? 3 : 9;
    if (score < 9) hits.push([score + (s.type === 'EQUITY' || s.type === 'INDEX' ? 0 : 0.5) + (s.seg === 'BSE_EQ' ? 0.2 : 0), s]);
  }
  hits.sort((a, b) => a[0] - b[0]);
  return hits.slice(0, 12).map(h => h[1]);
}

/* ================= Yahoo Finance (fallback prices + charts) ================= */
const IDXY = { 'NIFTY 50': '^NSEI', NIFTY: '^NSEI', 'BANK NIFTY': '^NSEBANK', BANKNIFTY: '^NSEBANK', 'NIFTY BANK': '^NSEBANK', SENSEX: '^BSESN', 'INDIA VIX': '^INDIAVIX', FINNIFTY: 'NIFTY_FIN_SERVICE.NS', 'NIFTY IT': '^CNXIT' };
function ysym(seg, sym) {
  sym = String(sym || '').toUpperCase().replace(/-EQ$/, '');
  if (!sym) return null;
  if (seg === 'IDX_I') return IDXY[sym] || null;
  if (seg === 'NSE_EQ') return sym + '.NS';
  if (seg === 'BSE_EQ') return sym + '.BO';
  return null;
}
const yCache = new Map();
async function yahoo(sym, range, interval) {
  const key = sym + '|' + range + '|' + interval, hit = yCache.get(key);
  const ttl = range === '1d' && interval === '5m' ? 8000 : 20000;
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  let j, err;
  for (const host of YAHOO_HOSTS) {
    try {
      const r = await fetch(`${host}/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}&includePrePost=false`, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      j = await r.json(); break;
    } catch (e) { err = e; }
  }
  if (!j) throw new Error('could not reach Yahoo (' + (err && err.message) + ')');
  const res = j.chart && j.chart.result && j.chart.result[0];
  if (!res) throw new Error((j.chart && j.chart.error && j.chart.error.description) || 'no data');
  if (yCache.size > 300) yCache.clear();
  yCache.set(key, { t: Date.now(), v: res });
  return res;
}
const firstNum = a => (a || []).find(x => x != null);
async function yQuotes(symbols) {
  const out = {};
  await Promise.all(symbols.map(async s => {
    try {
      const r = await yahoo(s, '1d', '5m'), m = r.meta, q = (r.indicators.quote || [{}])[0];
      out[s] = { p: m.regularMarketPrice, pc: m.chartPreviousClose || m.previousClose, o: firstNum(q.open), h: m.regularMarketDayHigh, l: m.regularMarketDayLow, v: m.regularMarketVolume };
    } catch (e) { /* skip */ }
  }));
  return out;
}
const RK = {
  '1D': { r: '1d', i: '1m', days: 5, intra: true, di: '1' }, '1W': { r: '5d', i: '5m', days: 8, intra: true, di: '5' },
  '1M': { r: '1mo', i: '15m', days: 32, intra: true, di: '15' }, '6M': { r: '6mo', i: '1d', days: 183 },
  '1Y': { r: '1y', i: '1d', days: 366 }, '5Y': { r: '5y', i: '1wk', days: 1830 },
};
const istStr = d => new Date(d.getTime() + 19800000).toISOString().slice(0, 19).replace('T', ' ');
function pushCandle(c, time, o, h, l, cl, v) {
  if (o == null || cl == null || h == null || l == null) return;
  if (c.length && time <= c[c.length - 1].time) return;
  c.push({ time, open: o, high: h, low: l, close: cl, volume: v || 0 });
}
async function yahooCandles(seg, sym, rk) {
  const ys = ysym(seg, sym);
  if (!ys) throw new Error('no Yahoo symbol for this instrument');
  const R = RK[rk], r = await yahoo(ys, R.r, R.i), off = r.meta.gmtoffset || 19800, ts = r.timestamp || [], q = r.indicators.quote[0], c = [];
  ts.forEach((t, i) => pushCandle(c, t + off, q.open[i], q.high[i], q.low[i], q.close[i], q.volume[i]));
  if (!c.length) throw new Error('no candles returned');
  return c;
}
async function dhanCandles(seg, id, rk) {
  const inst = seg === 'IDX_I' ? 'INDEX' : /_EQ$/.test(seg) ? 'EQUITY' : null;
  if (!inst) throw new Error('unsupported segment');
  const R = RK[rk], now = new Date(), from = new Date(now.getTime() - R.days * 864e5);
  const base = { securityId: String(id), exchangeSegment: seg, instrument: inst, oi: false };
  const r = R.intra
    ? await dhan('POST', '/charts/intraday', { ...base, interval: R.di, fromDate: istStr(from), toDate: istStr(now) })
    : await dhan('POST', '/charts/historical', { ...base, expiryCode: 0, fromDate: istStr(from).slice(0, 10), toDate: istStr(new Date(now.getTime() + 864e5)).slice(0, 10) });
  const j = r.json;
  if (!ok2xx(r) || !j || !Array.isArray(j.timestamp) || !j.timestamp.length) throw new Error(ok2xx(r) ? 'no data returned' : dhanMsg(r));
  let c = [];
  j.timestamp.forEach((t, i) => pushCandle(c, Math.round(t) + 19800, j.open[i], j.high[i], j.low[i], j.close[i], j.volume && j.volume[i]));
  if (rk === '1D' && c.length) { const day = Math.floor(c[c.length - 1].time / 86400); c = c.filter(x => Math.floor(x.time / 86400) === day); }
  if (!c.length) throw new Error('no candles returned');
  return c;
}
const chartCache = new Map();
async function getChart(seg, id, sym, rk) {
  if (!RK[rk]) throw httpErr(400, 'Bad range');
  const key = [seg, id, sym, rk].join('|'), hit = chartCache.get(key);
  if (hit && Date.now() - hit.t < 20000) return hit.v;
  const errors = []; let v = null;
  if (S.dhanAccessToken && S.dhanClientId && /^\d+$/.test(id)) {
    try { v = { c: await dhanCandles(seg, id, rk), src: 'Dhan' }; } catch (e) { errors.push('Dhan: ' + e.message); }
  }
  if (!v) { try { v = { c: await yahooCandles(seg, sym, rk), src: 'Yahoo Finance' }; } catch (e) { errors.push('Yahoo: ' + e.message); } }
  if (!v) throw httpErr(502, errors.join('  |  '));
  if (chartCache.size > 200) chartCache.clear();
  chartCache.set(key, { t: Date.now(), v });
  return v;
}

/* ================= live feed relay (Dhan websocket -> browsers via SSE) ================= */
const SEGN = { 0: 'IDX_I', 1: 'NSE_EQ', 2: 'NSE_FNO', 3: 'NSE_CURRENCY', 4: 'BSE_EQ', 5: 'MCX_COMM', 7: 'BSE_CURRENCY', 8: 'BSE_FNO' };
const subs = new Map(), ticks = new Map(), clients = new Set(), dirty = new Set(), sentUp = new Set();
let up = null, upOpen = false, upFails = 0, upMsg = 'Not connected', upTimer = null;
const feedStatus = () => ({ live: upOpen, msg: upMsg, creds: !!(S.dhanAccessToken && S.dhanClientId) });
function sse(event, data) {
  const s = (event ? 'event: ' + event + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n';
  for (const c of clients) { try { c.write(s); } catch (e) { clients.delete(c); } }
}
function setTick(k, o, src) {
  let t = ticks.get(k); if (!t) { t = {}; ticks.set(k, t); }
  for (const f of ['close', 'open', 'high', 'low', 'vol']) if (o[f] > 0) t[f] = o[f];
  if (o.ltp > 0) { t.ltp = o.ltp; t.src = src; t.ts = Date.now(); }
  dirty.add(k);
}
function pushSubs() {
  if (!upOpen) return;
  const fresh = [...subs.entries()].filter(([k, s]) => /^\d+$/.test(s.id) && !sentUp.has(k));
  for (let i = 0; i < fresh.length; i += 100) {
    const part = fresh.slice(i, i + 100);
    try { up.send(JSON.stringify({ RequestCode: 17, InstrumentCount: part.length, InstrumentList: part.map(([, s]) => ({ ExchangeSegment: s.seg, SecurityId: String(s.id) })) })); part.forEach(([k]) => sentUp.add(k)); } catch (e) { /* retry on reconnect */ }
  }
}
function parsePacket(b) {
  if (b.length < 8) return;
  const code = b.readUInt8(0), seg = SEGN[b.readUInt8(3)], id = b.readInt32LE(4);
  if (code === 50) { upMsg = 'Dhan closed the feed (code ' + (b.length >= 10 ? b.readInt16LE(8) : '?') + ')'; broadcastStatus(); return; }
  if (!seg) return;
  const k = seg + ':' + id;
  if (code === 2 && b.length >= 12) setTick(k, { ltp: b.readFloatLE(8) }, 'dhan');
  else if (code === 4 && b.length >= 50) setTick(k, { ltp: b.readFloatLE(8), vol: b.readInt32LE(22), open: b.readFloatLE(34), close: b.readFloatLE(38), high: b.readFloatLE(42), low: b.readFloatLE(46) }, 'dhan');
  else if (code === 6 && b.length >= 12) setTick(k, { close: b.readFloatLE(8) }, 'dhan');
}
function broadcastStatus() { sse('status', feedStatus()); }
function connectUp() {
  clearTimeout(upTimer);
  if (up) { const o = up; up = null; o.removeAllListeners(); o.on('error', () => {}); try { o.terminate(); } catch (e) { /* ignore */ } }
  upOpen = false; sentUp.clear();
  if (!S.dhanAccessToken || !S.dhanClientId) { upMsg = 'Add your Dhan credentials in Settings'; broadcastStatus(); return; }
  let w;
  try { w = new WS(`${FEED_URL}?version=2&token=${encodeURIComponent(S.dhanAccessToken)}&clientId=${encodeURIComponent(S.dhanClientId)}&authType=2`); }
  catch (e) { upMsg = 'Feed error: ' + e.message; upTimer = setTimeout(connectUp, 30000); return; }
  up = w;
  w.on('open', () => { upOpen = true; upFails = 0; upMsg = 'Live'; pushSubs(); broadcastStatus(); });
  w.on('message', buf => { try { parsePacket(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)); } catch (e) { /* ignore bad packet */ } });
  w.on('error', e => { upMsg = 'Dhan live feed unavailable: ' + e.message; });
  w.on('close', () => {
    if (up !== w) return;
    upOpen = false; upFails++;
    if (!/unavailable|closed/i.test(upMsg)) upMsg = 'Dhan live feed disconnected';
    broadcastStatus();
    upTimer = setTimeout(connectUp, Math.min(120000, 5000 * 2 ** Math.min(upFails, 5)));
  });
}
let yBusy = false;
const yNext = new Map();
async function yahooOnce() {
  if (yBusy || !clients.size) return;
  yBusy = true;
  try {
    const now = Date.now(), need = [];
    for (const [k, s] of subs) {
      const y = ysym(s.seg, s.sym); if (!y) continue;
      const t = ticks.get(k);
      if (t && t.src === 'dhan' && now - t.ts < 20000) continue;
      if ((yNext.get(k) || 0) > now) continue;
      need.push([k, y]);
    }
    const batch = need.slice(0, 30);
    if (batch.length) {
      const res = await yQuotes([...new Set(batch.map(x => x[1]))]);
      for (const [k, y] of batch) {
        const q = res[y];
        if (!q || !(q.p > 0)) { yNext.set(k, Date.now() + 30000); continue; }
        const t = ticks.get(k), same = t && t.src === 'yahoo' && t.ltp === q.p;
        setTick(k, { ltp: q.p, close: q.pc, open: q.o, high: q.h, low: q.l, vol: q.v }, 'yahoo');
        yNext.set(k, Date.now() + (same ? 60000 : 10000));
      }
    }
  } catch (e) { /* try again later */ } finally { yBusy = false; }
}
setInterval(yahooOnce, 5000);
setInterval(() => {
  if (!clients.size) { dirty.clear(); return; }
  if (dirty.size) { sse(null, { t: [...dirty].map(k => ({ k, ...ticks.get(k) })) }); dirty.clear(); }
}, 500);
setInterval(() => { for (const c of clients) { try { c.write(': ping\n\n'); } catch (e) { clients.delete(c); } } }, 20000);

function cleanInst(x) {
  const seg = String(x && x.seg || ''), id = String(x && x.id || ''), sym = clean(x && x.sym, 40);
  if (!ORDER_ENUM.exchangeSegment.includes(seg) && seg !== 'IDX_I') return null;
  if (!/^[A-Za-z0-9]{1,12}$/.test(id)) return null;
  return { seg, id, sym };
}

/* ================= static files ================= */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon' };
const fileCache = new Map();
function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { rel = '/'; }
  if (rel === '/') rel = '/index.html';
  let file = path.normalize(path.join(PUB, rel));
  if (!file.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  if (!path.extname(file)) file += '.html';
  let ent = fileCache.get(file);
  if (!ent) {
    let raw;
    try { raw = fs.readFileSync(file); } catch (e) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    ent = { raw, gz: zlib.gzipSync(raw, { level: 6 }), type: MIME[path.extname(file)] || 'application/octet-stream', etag: '"' + crypto.createHash('md5').update(raw).digest('hex') + '"' };
    fileCache.set(file, ent);
  }
  const h = { 'Content-Type': ent.type, ETag: ent.etag, 'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=3600' : 'no-cache', Vary: 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff' };
  if (req.headers['if-none-match'] === ent.etag) { res.writeHead(304, h); return res.end(); }
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.writeHead(200, { ...h, 'Content-Encoding': 'gzip', 'Content-Length': ent.gz.length }); return res.end(ent.gz); }
  res.writeHead(200, { ...h, 'Content-Length': ent.raw.length }); res.end(ent.raw);
}

/* ================= router ================= */
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), p = u.pathname, m = req.method;
    if (p === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }

    if (p === '/auth/status' && m === 'GET') return json(res, 200, { authed: authed(req), setupRequired: !S.passwordHash, name: displayName() });
    if (p === '/auth/login' && m === 'POST') {
      const ip = clientIp(req);
      if (tooMany(ip)) throw httpErr(429, 'Too many wrong attempts. Please wait 5 minutes and try again.');
      const b = await readBody(req);
      if (!S.passwordHash || !checkPw(b.password, S.passwordHash)) { failed(ip); throw httpErr(401, 'Wrong password.'); }
      attempts.delete(ip);
      return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req) });
    }
    if (p === '/auth/setup' && m === 'POST') {
      if (S.passwordHash) throw httpErr(403, 'A password is already set.');
      const b = await readBody(req), pw = String(b.password || '');
      if (pw.length < 8) throw httpErr(400, 'Password must be at least 8 characters.');
      S.passwordHash = hashPw(pw); saveSettings();
      return json(res, 200, { ok: true, persisted }, { 'Set-Cookie': sessionCookie(req) });
    }
    if (p === '/auth/logout' && m === 'POST') return json(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });

    const isPublic = p.startsWith('/assets/') || p === '/login.html' || p === '/login' || p === '/favicon.svg';
    if (!isPublic && !authed(req)) {
      if (m === 'GET' && (p === '/' || p.endsWith('.html') || (req.headers.accept || '').includes('text/html'))) {
        res.writeHead(302, { Location: '/login.html?next=' + encodeURIComponent(p + u.search) }); return res.end();
      }
      throw httpErr(401, 'Please sign in.');
    }

    if (p === '/settings' && m === 'GET') {
      const t = S.dhanAccessToken || '';
      return json(res, 200, { name: S.userName, brand: displayName(), clientId: S.dhanClientId, tokenSet: !!t, tokenHint: t ? '••••' + t.slice(-4) : '', defaultChart: S.defaultChart, theme: S.theme, persisted });
    }
    if (p === '/settings' && m === 'POST') {
      const b = await readBody(req); let reconnect = false;
      if (b.userName !== undefined) S.userName = clean(b.userName, 40);
      if (b.dhanClientId !== undefined) {
        const v = String(b.dhanClientId).trim();
        if (v && !/^\d{4,20}$/.test(v)) throw httpErr(400, 'Client ID should be the numeric ID shown in your Dhan profile.');
        if (v !== S.dhanClientId) { S.dhanClientId = v; reconnect = true; }
      }
      if (b.dhanAccessToken) {
        const v = String(b.dhanAccessToken).trim();
        if (/\s/.test(v) || v.length < 20) throw httpErr(400, 'That does not look like a valid access token (no spaces, usually a long text).');
        if (v !== S.dhanAccessToken) { S.dhanAccessToken = v; reconnect = true; }
      }
      if (b.clearToken) { S.dhanAccessToken = ''; reconnect = true; }
      if (b.defaultChart !== undefined) { if (!['line', 'candle'].includes(b.defaultChart)) throw httpErr(400, 'Bad chart type'); S.defaultChart = b.defaultChart; }
      if (b.theme !== undefined) { if (!['light', 'dark'].includes(b.theme)) throw httpErr(400, 'Bad theme'); S.theme = b.theme; }
      if (reconnect) { dhanCache.clear(); chartCache.clear(); ticks.clear(); connectUp(); }
      return json(res, 200, { ok: true, persisted: saveSettings(), brand: displayName() });
    }
    if (p === '/settings/password' && m === 'POST') {
      const b = await readBody(req), ip = clientIp(req);
      if (tooMany(ip)) throw httpErr(429, 'Too many wrong attempts. Please wait 5 minutes.');
      if (!checkPw(b.current, S.passwordHash)) { failed(ip); throw httpErr(401, 'Current password is wrong.'); }
      if (String(b.next || '').length < 8) throw httpErr(400, 'New password must be at least 8 characters.');
      S.passwordHash = hashPw(String(b.next)); S.sessionSecret = crypto.randomBytes(32).toString('hex');
      const saved = saveSettings();
      return json(res, 200, { ok: true, persisted: saved }, { 'Set-Cookie': sessionCookie(req) });
    }
    if (p === '/watchlist' && m === 'GET') return json(res, 200, S.watchlist);
    if (p === '/watchlist' && m === 'POST') {
      const b = await readBody(req);
      if (!Array.isArray(b.list)) throw httpErr(400, 'Bad list');
      S.watchlist = b.list.map(cleanInst).filter(Boolean).slice(0, 100);
      return json(res, 200, { ok: true, persisted: saveSettings() });
    }
    if (p === '/search' && m === 'GET') {
      try { return json(res, 200, await search(u.searchParams.get('q') || '')); }
      catch (e) { throw httpErr(502, 'Search unavailable: ' + e.message); }
    }
    if (p === '/chart' && m === 'GET') {
      const seg = u.searchParams.get('seg') || '', id = u.searchParams.get('id') || '', sym = clean(u.searchParams.get('sym'), 40);
      if (!cleanInst({ seg, id, sym })) throw httpErr(400, 'Bad instrument');
      return json(res, 200, await getChart(seg, id, sym, u.searchParams.get('r') || '1D'));
    }
    if (p === '/feed/stream' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 3000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      res.write('event: status\ndata: ' + JSON.stringify(feedStatus()) + '\n\n');
      if (ticks.size) res.write('data: ' + JSON.stringify({ t: [...ticks.entries()].map(([k, v]) => ({ k, ...v })) }) + '\n\n');
      return;
    }
    if (p === '/feed/sub' && m === 'POST') {
      const b = await readBody(req);
      if (!Array.isArray(b.list)) throw httpErr(400, 'Bad list');
      for (const x of b.list.slice(0, 200)) {
        const i = cleanInst(x); if (!i) continue;
        const k = i.seg + ':' + i.id;
        if (!subs.has(k) && subs.size >= 600) continue;
        subs.set(k, i); yNext.delete(k);
        if (ticks.has(k)) dirty.add(k);
      }
      pushSubs(); setTimeout(yahooOnce, 50);
      return json(res, 200, { ok: true });
    }
    if (p.startsWith('/api/')) return await apiProxy(req, res, m, p.slice(4));
    if (m !== 'GET' && m !== 'HEAD') throw httpErr(405, 'Method not allowed');
    return serveStatic(req, res, p);
  } catch (e) {
    if (res.headersSent) { try { res.end(); } catch (_) { /* ignore */ } return; }
    json(res, e.status || 500, { errorMessage: e.status ? e.message : 'Server error: ' + e.message });
  }
});
server.listen(PORT, () => {
  console.log('My Trading Console running on port ' + PORT);
  console.log('Settings file: ' + SETTINGS_PATH + (S.passwordHash ? '' : '   (no password yet: open the site to create one)'));
  connectUp();
});
process.on('unhandledRejection', e => console.error('Unhandled:', e && e.message));
process.on('uncaughtException', e => console.error('Uncaught:', e && e.message));
