// End-to-end API test against a mock Dhan. Run: npm test
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os');
const MOCK = 4001, APP = 4000, SF = path.join(os.tmpdir(), 'mytrading-test-settings.json');
const TOKEN = 'TESTTOKEN_' + 'x'.repeat(30), base = 'http://127.0.0.1:' + APP, mock = 'http://127.0.0.1:' + MOCK;
try { fs.unlinkSync(SF); } catch (e) { /* none */ }
let pass = 0, fail = 0, cookie = '', procs = [];
const t = (name, cond, extra) => { if (cond) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (extra ? '  -> ' + extra : '')); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(p, o = {}) {
  const r = await fetch(base + p, { method: o.method || 'GET', redirect: 'manual', headers: { ...(o.body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: o.body ? JSON.stringify(o.body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc && /sid=\S/.test(sc) && !/Max-Age=0/.test(sc)) cookie = sc.split(';')[0];
  let j = null; try { j = await r.clone().json(); } catch (e) { /* not json */ }
  return { s: r.status, j, r };
}
function start(file, env) { const p = spawn('node', [path.join(__dirname, file)], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); p.stderr.on('data', d => process.stderr.write(d)); procs.push(p); return p; }
async function waitUp(url) { for (let i = 0; i < 60; i++) { try { const r = await fetch(url); if (r.ok) return; } catch (e) { /* retry */ } await sleep(150); } throw new Error('not up: ' + url); }
const appEnv = { PORT: String(APP), APPSETTINGS_PATH: SF, DHAN_API_BASE: mock + '/v2', DHAN_FEED_URL: 'ws://127.0.0.1:' + MOCK + '/feed', YAHOO_BASE: mock, SCRIP_URL: mock + '/scrips.csv', MOCK_PORT: String(MOCK) };
async function readSSE(ms, want) {
  const ac = new AbortController(), r = await fetch(base + '/feed/stream', { headers: { Cookie: cookie }, signal: ac.signal });
  const out = { events: [], ticks: {} }; let buf = '';
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    for await (const chunk of r.body) {
      buf += Buffer.from(chunk).toString();
      let i; while ((i = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /event: (\w+)/.exec(raw), d = /data: (.*)/.exec(raw); if (!d) continue;
        const j = JSON.parse(d[1]); out.events.push([ev ? ev[1] : 'tick', j]);
        if (j.t) for (const x of j.t) out.ticks[x.k] = x;
        if (want(out)) { ac.abort(); }
      }
    }
  } catch (e) { /* aborted */ }
  clearTimeout(timer); return out;
}
(async () => {
  start('mock.js', { MOCK_PORT: String(MOCK) }); await waitUp(mock + '/__state');
  let app = start('../server.js', appEnv); await waitUp(base + '/health');

  console.log('Security');
  let r = await call('/'); t('home redirects to login when signed out', r.s === 302 && /login\.html/.test(r.r.headers.get('location')));
  r = await call('/holdings.html'); t('inner page protected', r.s === 302);
  r = await call('/api/holdings'); t('API protected (401)', r.s === 401);
  r = await call('/feed/stream'); t('feed protected', r.s === 401);
  r = await call('/assets/app.css'); t('assets public', r.s === 200);
  r = await call('/%2e%2e/appsettings.json'); t('appsettings.json not downloadable', r.s !== 200);
  r = await call('/auth/status'); t('first run asks to create password', r.j.setupRequired === true && r.j.authed === false);
  r = await call('/auth/setup', { method: 'POST', body: { password: 'short' } }); t('short password rejected', r.s === 400);
  r = await call('/auth/setup', { method: 'POST', body: { password: 'MyStrongPass1' } }); t('password created + signed in', r.s === 200 && !!cookie);
  r = await call('/auth/setup', { method: 'POST', body: { password: 'Another12345' } }); t('setup cannot be repeated', r.s === 403);
  const file = JSON.parse(fs.readFileSync(SF, 'utf8'));
  t('password stored hashed in appsettings.json', file.passwordHash.startsWith('scrypt$') && !JSON.stringify(file).includes('MyStrongPass1'));
  r = await call('/'); t('index served after login', r.s === 200 && (await r.r.text()).includes('home') || r.s === 200);
  await call('/auth/logout', { method: 'POST', body: {} }); cookie = '';
  r = await call('/auth/login', { method: 'POST', body: { password: 'wrong-pass' } }); t('wrong password rejected', r.s === 401);
  r = await call('/auth/login', { method: 'POST', body: { password: 'MyStrongPass1' } }); t('login works', r.s === 200 && !!cookie);

  console.log('Settings file');
  r = await call('/settings', { method: 'POST', body: { dhanAccessToken: 'bad token' } }); t('bad token rejected', r.s === 400);
  r = await call('/settings', { method: 'POST', body: { dhanClientId: 'abc' } }); t('bad client id rejected', r.s === 400);
  r = await call('/settings', { method: 'POST', body: { userName: 'Rahul', dhanClientId: '1100123456', dhanAccessToken: TOKEN, defaultChart: 'candle', theme: 'dark' } });
  t('settings saved + persisted', r.s === 200 && r.j.persisted === true && r.j.brand === "Rahul's Trading");
  const f2 = JSON.parse(fs.readFileSync(SF, 'utf8'));
  t('values written to appsettings.json', f2.userName === 'Rahul' && f2.dhanClientId === '1100123456' && f2.dhanAccessToken === TOKEN && f2.defaultChart === 'candle' && f2.theme === 'dark');
  r = await call('/settings'); t('token never sent back to browser', !JSON.stringify(r.j).includes(TOKEN) && r.j.tokenSet && r.j.tokenHint.endsWith('xxxx'));
  r = await call('/watchlist', { method: 'POST', body: { list: [{ seg: 'NSE_EQ', id: '1333', sym: 'HDFCBANK' }, { seg: 'EVIL', id: '<x>', sym: 'a' }] } }); t('watchlist saved (junk dropped)', r.s === 200);
  r = await call('/watchlist'); t('watchlist stored', r.j.length === 1 && r.j[0].sym === 'HDFCBANK');

  console.log('Dhan proxy');
  r = await call('/api/profile'); t('profile via proxy', r.s === 200 && r.j.dhanClientId === '1100123456');
  r = await call('/api/holdings'); t('holdings via proxy', Array.isArray(r.j) && r.j[0].tradingSymbol === 'MONEYVIEW');
  r = await call('/api/trades'); t('Dhan "no trades" error comes through as message', r.s === 502 && /No trades/.test(r.j.errorMessage), JSON.stringify(r.j));
  r = await call('/api/secrets'); t('unknown API path blocked', r.s === 404);
  const hdr = (await (await fetch(mock + '/__state')).json()).headers.pop(); t('server adds token + client-id headers', hdr.token === TOKEN && hdr.client === '1100123456');

  console.log('Orders');
  r = await call('/api/orders', { method: 'POST', body: { transactionType: 'BUY', exchangeSegment: 'NSE_EQ', productType: 'CNC', orderType: 'MARKET', validity: 'DAY', securityId: 'abc', quantity: 1 } }); t('non-numeric security id rejected', r.s === 400 && /security ID/.test(r.j.errorMessage));
  r = await call('/api/orders', { method: 'POST', body: { transactionType: 'BUY', exchangeSegment: 'NSE_EQ', productType: 'CNC', orderType: 'LIMIT', validity: 'DAY', securityId: '1333', quantity: 1, price: 0 } }); t('limit order needs price', r.s === 400);
  r = await call('/api/orders', { method: 'POST', body: { transactionType: 'BUY', exchangeSegment: 'NSE_EQ', productType: 'CNC', orderType: 'MARKET', validity: 'DAY', securityId: '777', quantity: 1, dhanClientId: 'HACK' } }); t('Dhan error shown with code', r.s === 502 && /DH-905/.test(r.j.errorMessage) && /Invalid SecurityId/.test(r.j.errorMessage), JSON.stringify(r.j));
  r = await call('/api/orders', { method: 'POST', body: { transactionType: 'SELL', exchangeSegment: 'NSE_EQ', productType: 'CNC', orderType: 'LIMIT', validity: 'DAY', securityId: '1333', quantity: 5, price: 1500.5, dhanClientId: 'HACK' } }); t('valid order placed', r.s === 200 && r.j.orderId);
  const lo = (await (await fetch(mock + '/__state')).json()).lastOrder;
  t('order uses client id from appsettings (not browser)', lo.dhanClientId === '1100123456' && lo.securityId === '1333' && lo.quantity === 5 && lo.price === 1500.5 && lo.triggerPrice === 0 && typeof lo.correlationId === 'string');
  r = await call('/api/orders/1000', { method: 'DELETE' }); t('cancel order', r.s === 200);

  console.log('Search + charts + live feed');
  r = await call('/search?q=money'); t('search finds stock', r.j.length === 1 && r.j[0].sym === 'MONEYVIEW' && r.j[0].id === '4721' && r.j[0].seg === 'NSE_EQ');
  r = await call('/search?q=junk'); t('non-EQ series filtered out', r.j.length === 0);
  r = await call('/chart?seg=NSE_EQ&id=4721&sym=MONEYVIEW&r=1D'); t('chart from Dhan', r.s === 200 && r.j.src === 'Dhan' && r.j.c.length > 50 && r.j.c[0].open != null);
  const asc = r.j.c.every((c, i) => i === 0 || c.time > r.j.c[i - 1].time); t('candles strictly ascending', asc);
  await fetch(mock + '/__mode', { method: 'POST', body: JSON.stringify({ chartsFail: true }) });
  r = await call('/chart?seg=NSE_EQ&id=4721&sym=MONEYVIEW&r=1W'); t('chart falls back to Yahoo when Dhan fails', r.s === 200 && r.j.src === 'Yahoo Finance' && r.j.c.length > 50, JSON.stringify(r.j).slice(0, 200));
  r = await call('/chart?seg=NSE_FNO&id=55&sym=XYZ&r=1D'); t('unsupported instrument -> clear error', r.s === 502 && /Dhan:/.test(r.j.errorMessage) && /Yahoo:/.test(r.j.errorMessage));
  r = await call('/chart?seg=NSE_EQ&id=4721&sym=MONEYVIEW&r=9Y'); t('bad range rejected', r.s === 400);
  r = await call('/feed/sub', { method: 'POST', body: { list: [{ seg: 'NSE_EQ', id: '4721', sym: 'MONEYVIEW' }, { seg: 'IDX_I', id: '13', sym: 'NIFTY 50' }, { seg: 'IDX_I', id: 'VIX', sym: 'INDIA VIX' }] } }); t('subscribe', r.s === 200);
  const sse = await readSSE(9000, o => o.ticks['NSE_EQ:4721'] && o.ticks['IDX_I:13'] && o.ticks['IDX_I:VIX']);
  const st = sse.events.find(e => e[0] === 'status'); t('feed status event', !!st && st[1].creds === true);
  const a = sse.ticks['NSE_EQ:4721'] || {};
  t('live Dhan quote packet decoded', a.src === 'dhan' && Math.abs(a.ltp - 51.81) < 0.01 && Math.abs(a.open - 52.5) < 0.01 && Math.abs(a.close - 52.6) < 0.01 && Math.abs(a.high - 53) < 0.01 && Math.abs(a.low - 51.2) < 0.01 && a.vol === 123456, JSON.stringify(a));
  const ix = sse.ticks['IDX_I:13'] || {}; t('index ticker + prev close packet', Math.abs(ix.ltp - 25000.5) < 0.01 && Math.abs(ix.close - 24900) < 0.01, JSON.stringify(ix));
  const vx = sse.ticks['IDX_I:VIX'] || {}; t('Yahoo fallback fills instruments Dhan lacks', vx.src === 'yahoo' && vx.ltp === 50, JSON.stringify(vx));

  console.log('Password change + restart persistence');
  const oldCookie = cookie;
  r = await call('/settings/password', { method: 'POST', body: { current: 'nope', next: 'BrandNewPass9' } }); t('wrong current password rejected', r.s === 401);
  r = await call('/settings/password', { method: 'POST', body: { current: 'MyStrongPass1', next: 'BrandNewPass9' } }); t('password changed', r.s === 200 && r.j.persisted);
  cookie = oldCookie; r = await call('/settings'); t('old sessions invalidated', r.s === 401);
  cookie = ''; r = await call('/auth/login', { method: 'POST', body: { password: 'BrandNewPass9' } }); t('login with new password', r.s === 200);
  app.kill(); await sleep(400); cookie = '';
  app = start('../server.js', appEnv); await waitUp(base + '/health');
  r = await call('/auth/login', { method: 'POST', body: { password: 'BrandNewPass9' } }); t('after restart: new password still works', r.s === 200);
  r = await call('/settings'); t('after restart: name/client id/token remembered', r.j.name === 'Rahul' && r.j.clientId === '1100123456' && r.j.tokenSet === true && r.j.defaultChart === 'candle');
  r = await call('/watchlist'); t('after restart: watchlist remembered', r.j.length === 1);
  for (let i = 0; i < 6; i++) await call('/auth/login', { method: 'POST', body: { password: 'bad' + i } });
  r = await call('/auth/login', { method: 'POST', body: { password: 'BrandNewPass9' } }); t('brute-force lockout after repeated failures', r.s === 429);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  procs.forEach(p => p.kill()); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('Test crashed:', e); procs.forEach(p => p.kill()); process.exit(1); });
