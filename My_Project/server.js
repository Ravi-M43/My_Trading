// Run: node server.js   (Node 18+)  ->  open http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 3000;
const SCRIP_URL = 'https://images.dhan.co/api-data/api-scrip-master.csv';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36';

/* ---------- instrument search (Dhan scrip master) ---------- */
let scrips = null, loading = null;
const SEG = { 'NSE:E': 'NSE_EQ', 'BSE:E': 'BSE_EQ', 'NSE:D': 'NSE_FNO', 'BSE:D': 'BSE_FNO', 'MCX:M': 'MCX_COMM', 'NSE:C': 'NSE_CURRENCY', 'BSE:C': 'BSE_CURRENCY', 'NSE:I': 'IDX_I', 'BSE:I': 'IDX_I' };
async function loadScrips() {
  if (scrips) return scrips;
  if (!loading) loading = (async () => {
    const text = await (await fetch(SCRIP_URL)).text();
    const lines = text.split('\n');
    const h = lines[0].trim().split(',');
    const ix = n => h.indexOf(n);
    const [iE, iS, iId, iIn, iSym, iName, iSer, iExp] = ['SEM_EXM_EXCH_ID', 'SEM_SEGMENT', 'SEM_SMST_SECURITY_ID', 'SEM_INSTRUMENT_NAME', 'SEM_TRADING_SYMBOL', 'SEM_SYMBOL_NAME', 'SEM_SERIES', 'SEM_EXPIRY_DATE'].map(ix);
    const keep = new Set(['EQUITY', 'INDEX', 'FUTIDX', 'FUTSTK', 'FUTCOM']);
    const out = [];
    for (let i = 1; i < lines.length; i++) {
      const c = lines[i].split(',');
      if (!keep.has(c[iIn])) continue;
      if (c[iIn] === 'EQUITY' && c[iSer] && c[iSer] !== 'EQ') continue;
      const seg = SEG[c[iE] + ':' + c[iS]];
      if (!seg) continue;
      out.push({ seg, id: c[iId], sym: c[iSym], name: (c[iName] || '').trim(), type: c[iIn], exp: (c[iExp] || '').slice(0, 10) });
    }
    scrips = out; return out;
  })();
  return loading;
}

/* ---------- Yahoo Finance (fallback prices + chart candles) ---------- */
const cache = new Map();
async function yahoo(sym, range, interval) {
  const key = sym + '|' + range + '|' + interval;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < (range === '1d' && interval === '5m' ? 8000 : 15000)) return hit.v;
  let j, err;
  for (const host of ['query1', 'query2']) {
    try {
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}&includePrePost=false`, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      j = await r.json(); break;
    } catch (e) { err = e; }
  }
  if (!j) throw new Error('could not reach Yahoo (' + (err && err.message) + ')');
  const res = j.chart && j.chart.result && j.chart.result[0];
  if (!res) throw new Error((j.chart && j.chart.error && j.chart.error.description) || 'No data');
  cache.set(key, { t: Date.now(), v: res });
  return res;
}
const first = a => (a || []).find(x => x != null);

async function quotes(list) {
  const out = {};
  await Promise.all(list.slice(0, 40).map(async s => {
    try {
      const r = await yahoo(s, '1d', '5m'), m = r.meta, q = (r.indicators.quote || [{}])[0];
      out[s] = { p: m.regularMarketPrice, pc: m.chartPreviousClose || m.previousClose, o: first(q.open), h: m.regularMarketDayHigh, l: m.regularMarketDayLow, v: m.regularMarketVolume, t: m.regularMarketTime };
    } catch (e) { /* skip symbol */ }
  }));
  return out;
}
async function candles(s, range, interval) {
  const r = await yahoo(s, range, interval);
  const off = r.meta.gmtoffset || 19800, ts = r.timestamp || [], q = r.indicators.quote[0];
  const c = []; let last = 0;
  ts.forEach((t, i) => {
    if (q.close[i] == null || q.open[i] == null) return;
    const time = t + off;
    if (time <= last) return;
    last = time;
    c.push({ time, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] || 0 });
  });
  return c;
}

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/search') {
      const q = (u.searchParams.get('q') || '').toUpperCase().trim();
      const all = await loadScrips(), hits = [];
      if (q) for (const s of all) {
        const sy = s.sym.toUpperCase(), nm = s.name.toUpperCase();
        const score = sy === q ? 0 : sy.startsWith(q) ? 1 : nm.startsWith(q) ? 2 : (sy.includes(q) || nm.includes(q)) ? 3 : 9;
        if (score < 9) hits.push([score + (s.type === 'EQUITY' || s.type === 'INDEX' ? 0 : 0.5) + (s.seg === 'BSE_EQ' ? 0.2 : 0), s]);
      }
      hits.sort((a, b) => a[0] - b[0]);
      return send(res, 200, hits.slice(0, 12).map(h => h[1]));
    }
    if (u.pathname === '/quotes') return send(res, 200, await quotes((u.searchParams.get('s') || '').split(',').filter(Boolean)));
    if (u.pathname === '/chart') return send(res, 200, { c: await candles(u.searchParams.get('s'), u.searchParams.get('range') || '1d', u.searchParams.get('interval') || '5m') });
    if (u.pathname.startsWith('/api/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const r = await fetch('https://api.dhan.co/v2/' + req.url.slice(5), {
        method: req.method,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'access-token': req.headers['access-token'] || '', 'client-id': req.headers['client-id'] || '' },
        body: ['GET', 'HEAD', 'DELETE'].includes(req.method) ? undefined : Buffer.concat(chunks),
      });
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      return res.end(await r.text());
    }
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(500); return res.end('index.html missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } catch (e) { send(res, 502, { errorMessage: e.message }); }
}).listen(PORT, () => { console.log('Dhan Console running at http://localhost:' + PORT); loadScrips().catch(() => {}); });