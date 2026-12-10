// Fake Dhan REST + websocket feed + Yahoo + instrument list, used by smoke tests.
const http = require('http');
const { WebSocketServer } = require('ws');
const PORT = +process.env.MOCK_PORT || 4001;
const state = { orders: [], chartsFail: false, headers: [] };
const TOKEN = 'TESTTOKEN_' + 'x'.repeat(30);
const CSV = ['SEM_EXM_EXCH_ID,SEM_SEGMENT,SEM_SMST_SECURITY_ID,SEM_INSTRUMENT_NAME,SEM_EXPIRY_CODE,SEM_TRADING_SYMBOL,SEM_LOT_UNITS,SEM_CUSTOM_SYMBOL,SEM_EXPIRY_DATE,SEM_STRIKE_PRICE,SEM_OPTION_TYPE,SEM_TICK_SIZE,SEM_EXPIRY_FLAG,SEM_EXCH_INSTRUMENT_TYPE,SEM_SERIES,SEM_SYMBOL_NAME',
  'NSE,E,4721,EQUITY,0,MONEYVIEW,1,MoneyView,,,,,,ES,EQ,MONEYVIEW LIMITED', 'NSE,E,1333,EQUITY,0,HDFCBANK,1,HDFC Bank,,,,,,ES,EQ,HDFC BANK LIMITED',
  'NSE,I,13,INDEX,0,NIFTY,1,Nifty 50,,,,,,,,Nifty 50', 'NSE,E,9999,EQUITY,0,JUNKBE,1,Junk,,,,,,ES,BE,JUNK LIMITED'].join('\n');
const jb = (r) => new Promise(res => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b || '{}')); } catch (e) { res({}); } }); });
const send = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
const now = Math.floor(Date.now() / 1000);
const series = n => Array.from({ length: n }, (_, i) => now - (n - i) * 60);
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  if (p === '/__state') return send(res, 200, state);
  if (p === '/__mode') { Object.assign(state, await jb(req)); return send(res, 200, state); }
  if (p === '/scrips.csv') { res.writeHead(200, { 'Content-Type': 'text/csv' }); return res.end(CSV); }
  if (p.startsWith('/v8/finance/chart/')) {
    const ts = series(80), base = 50;
    return send(res, 200, { chart: { result: [{ meta: { regularMarketPrice: base, chartPreviousClose: 52.6, regularMarketDayHigh: 53, regularMarketDayLow: 49.5, regularMarketVolume: 1000, gmtoffset: 19800 }, timestamp: ts,
      indicators: { quote: [{ open: ts.map((_, i) => base + Math.sin(i / 5)), high: ts.map((_, i) => base + Math.sin(i / 5) + 0.5), low: ts.map((_, i) => base + Math.sin(i / 5) - 0.5), close: ts.map((_, i) => base + Math.cos(i / 5)), volume: ts.map(() => 100) }] } }] } });
  }
  if (p.startsWith('/v2/')) {
    state.headers.push({ path: p, token: req.headers['access-token'], client: req.headers['client-id'] });
    if (req.headers['access-token'] !== TOKEN) return send(res, 401, { errorType: 'Invalid_Authentication', errorCode: 'DH-901', errorMessage: 'Client ID or user generated access token is invalid or expired.' });
    const a = p.slice(3);
    if (a === '/profile') return send(res, 200, { dhanClientId: '1100123456', tokenValidity: '10/12/2026 20:00', activeSegment: 'Equity, Derivative', dataPlan: 'Active' });
    if (a === '/fundlimit') return send(res, 200, { availabelBalance: 12500.5, sodLimit: 20000, utilizedAmount: 100 });
    if (a === '/holdings') return send(res, 200, [{ exchange: 'ALL', tradingSymbol: 'MONEYVIEW', securityId: '4721', isin: 'INE0', totalQty: 705, availableQty: 705, avgCostPrice: 52.92 }]);
    if (a === '/positions') return send(res, 200, []);
    if (a === '/trades') return send(res, 400, { errorType: 'Data_API_Error', errorCode: 'DH-1111', errorMessage: 'No trades available' });
    if (a === '/orders' && req.method === 'GET') return send(res, 200, state.orders);
    if (a === '/orders' && req.method === 'POST') { const b = await jb(req); if (b.securityId === '777') return send(res, 400, { errorType: 'Input_Exception', errorCode: 'DH-905', errorMessage: 'Invalid SecurityId' }); state.lastOrder = b; const o = { orderId: String(1000 + state.orders.length), orderStatus: 'TRANSIT', ...b }; state.orders.push(o); return send(res, 200, { orderId: o.orderId, orderStatus: 'TRANSIT' }); }
    if (a.startsWith('/orders/') && req.method === 'DELETE') return send(res, 202, { orderId: a.slice(8), orderStatus: 'CANCELLED' });
    if (a === '/charts/intraday' || a === '/charts/historical') {
      if (state.chartsFail) return send(res, 400, { errorType: 'Data_API_Error', errorCode: '800', errorMessage: 'Data APIs not subscribed' });
      const ts = series(120);
      return send(res, 200, { timestamp: ts, open: ts.map((_, i) => 51 + Math.sin(i / 8)), high: ts.map((_, i) => 51.6 + Math.sin(i / 8)), low: ts.map((_, i) => 50.4 + Math.sin(i / 8)), close: ts.map((_, i) => 51 + Math.cos(i / 8)), volume: ts.map(() => 500) });
    }
    return send(res, 404, { errorMessage: 'nope' });
  }
  send(res, 404, {});
});
const wss = new WebSocketServer({ server, path: '/feed' });
wss.on('connection', (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  if (q.get('token') !== TOKEN || q.get('clientId') !== '1100123456') { ws.close(); return; }
  ws.on('message', m => {
    const j = JSON.parse(m.toString());
    for (const i of j.InstrumentList || []) {
      const segNum = { IDX_I: 0, NSE_EQ: 1 }[i.ExchangeSegment], id = +i.SecurityId;
      const b = Buffer.alloc(50); b.writeUInt8(4, 0); b.writeInt16LE(50, 1); b.writeUInt8(segNum, 3); b.writeInt32LE(id, 4);
      b.writeFloatLE(51.81, 8); b.writeInt16LE(10, 12); b.writeInt32LE(now, 14); b.writeFloatLE(51.5, 18); b.writeInt32LE(123456, 22);
      b.writeFloatLE(52.5, 34); b.writeFloatLE(52.6, 38); b.writeFloatLE(53, 42); b.writeFloatLE(51.2, 46);
      ws.send(i.ExchangeSegment === 'IDX_I' ? (() => { const t = Buffer.alloc(16); t.writeUInt8(2, 0); t.writeInt16LE(16, 1); t.writeUInt8(0, 3); t.writeInt32LE(id, 4); t.writeFloatLE(25000.5, 8); return t; })() : b);
      const pc = Buffer.alloc(16); pc.writeUInt8(6, 0); pc.writeInt16LE(16, 1); pc.writeUInt8(segNum, 3); pc.writeInt32LE(id, 4); pc.writeFloatLE(i.ExchangeSegment === 'IDX_I' ? 24900 : 52.6, 8); ws.send(pc);
    }
  });
});
server.listen(PORT, () => console.log('mock on ' + PORT));
module.exports = { TOKEN };
