'use strict';
/* Pump Radar server: scans Binance 24 hours with exactly the formula in radar.html
   (the //<rules> blocks are read from that file), records every call and its result.
   Public market data only. No API key, no orders. */
const fs = require('fs'), path = require('path'), http = require('http');
const WSock = globalThis.WebSocket || require('ws');
const PORT = +process.env.PORT || 8095, HOST = process.env.HOST || '127.0.0.1';
const DATA = process.env.RADAR_DATA || path.join(__dirname, 'data');
const WEIGHT_STOP = 1500;          // Binance allows 2400/min per IP; the rest stays free for TITAN on the same server
const KEEP_CALLS = 5000, FOLLOW = 60 * 60e3;

/* ---------- Binance REST with a guard for the shared IP ---------- */
let pauseUntil = 0, weight = 0;
async function guarded(url) {
  if (Date.now() < pauseUntil) throw new Error('Binance limit: रुका है');
  const r = await fetch(url, {signal: AbortSignal.timeout(15000)});
  weight = +r.headers.get('x-mbx-used-weight-1m') || weight;
  if (r.status === 418 || r.status === 429) pauseUntil = Date.now() + Math.max(120, +r.headers.get('retry-after') || 0) * 1000;
  else if (weight > WEIGHT_STOP) pauseUntil = Date.now() + 61000 - Date.now() % 60000;
  return r;
}

/* ---------- formula from radar.html ---------- */
function loadRules() {
  const html = fs.readFileSync(path.join(__dirname, 'radar.html'), 'utf8').replace(/\r\n/g, '\n');
  const parts = [...html.matchAll(/^\/\/<rules>.*\n([\s\S]*?)^\/\/<\/rules>/gm)].map(m => m[1]);
  let code = parts.join('\n');
  if (process.env.RADAR_API) code = code.replace("'https://fapi.binance.com'", JSON.stringify(process.env.RADAR_API));
  const head = 'let pinInfo = {}, liquid = new Set(); const SRV = false;\n';
  const tail = '\nreturn {scan, detect, confirmMove, j, AL, HOT, DOWN, PINS, HOT_ROWS, SCAN_MS, WS_URLS, pins: () => pinInfo, liq: () => liquid};';
  return new Function('fetch', head + code + tail)(guarded);
}
const R = loadRules(), {AL, HOT, DOWN, PINS} = R;

/* ---------- state ---------- */
const S = {ranked: [], scanAt: 0, nextAt: 0, err: '', entries: {}, started: Date.now()};
let calls = [], lastId = 0, first = true, dirty = false;
const FILE = path.join(DATA, 'calls.json');
fs.mkdirSync(DATA, {recursive: true});
if (fs.existsSync(FILE)) {
  try { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); calls = d.calls; lastId = d.lastId; }
  catch (e) { fs.renameSync(FILE, FILE + '.bad-' + Date.now()); console.error('calls.json unreadable, kept aside'); }
}
function save() {
  if (!dirty) return; dirty = false;
  fs.writeFileSync(FILE + '.tmp', JSON.stringify({lastId, calls})); fs.renameSync(FILE + '.tmp', FILE);
}
setInterval(save, 10000);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { save(); process.exit(0); });

const price = {}, hist = {}, cool = {}, lastTry = {}, lastCall = {}, active = new Map(), checking = new Set();
const day = t => new Date(t).toLocaleDateString('en-CA', {timeZone: 'Asia/Kolkata'});

/* one record per call; same coin + same side once per 15 min, as on the page */
function addCall(c) {
  const now = Date.now(), k = c.sym + c.dir;
  if (now - (lastCall[k] || 0) < AL.COOL) return null;
  lastCall[k] = now;
  const rec = {id: ++lastId, t: now, res: '', best: 0, worst: 0, open: true, ...c};
  calls.push(rec); if (calls.length > KEEP_CALLS) calls.splice(0, calls.length - KEEP_CALLS);
  dirty = true;
  return rec;
}
for (const c of calls) lastCall[c.sym + c.dir] = c.t;

/* result: same 1% in 15 min rule as the page, plus best / worst move for 60 min */
function follow(now) {
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i];
    if (now - c.t > FOLLOW + 600e3 && !c.open) break;
    if (!c.open) continue;
    const p = price[c.sym];
    if (p && now - p.t < 15000 && now - c.t <= FOLLOW) {
      const mv = (p.c / c.E - 1) * 100 * (c.dir === 'up' ? 1 : -1);
      if (mv > c.best) { c.best = mv; dirty = true; }
      if (mv < c.worst) { c.worst = mv; dirty = true; }
      if (!c.res && now - c.t <= AL.STAT_TIME) {
        if (mv >= AL.STAT_MOVE) c.res = 'win'; else if (mv <= -AL.STAT_MOVE) c.res = 'lose';
      }
    }
    if (!c.res && now - c.t > AL.STAT_TIME) { c.res = 'flat'; dirty = true; }
    if (now - c.t > FOLLOW) { c.open = false; dirty = true; }
  }
}
setInterval(() => follow(Date.now()), 1000);

function stats() {
  const d = day(Date.now()), st = {n: 0, win: 0, lose: 0, flat: 0};
  for (let i = calls.length - 1; i >= 0 && day(calls[i].t) === d; i--) { st.n++; if (calls[i].res) st[calls[i].res]++; }
  return st;
}

/* ---------- Hot List scan, every 2 min ---------- */
async function cycle() {
  try {
    const ranked = await R.scan();
    if (Date.now() < pauseUntil) throw new Error('Binance limit: रुका है');   // half a scan must not reset the calls
    if (!ranked.length) throw new Error('scan खाली आया');
    const pins = R.pins(), all = [...ranked, ...Object.values(pins)], now = new Set(), fresh = [];
    for (const r of all) {
      if (!HOT.has(r.cls)) continue;
      const dir = DOWN.has(r.cls) ? 'S' : 'L';
      now.add(r.s);
      if (!S.entries[r.s] || S.entries[r.s].dir !== dir) { S.entries[r.s] = {dir, E: price[r.s]?.c || r.last}; fresh.push(r); }
    }
    for (const s in S.entries) if (!now.has(s)) delete S.entries[s];
    const shown = new Set([...ranked.filter(r => HOT.has(r.cls)).sort((a, b) => b.shown - a.shown).slice(0, R.HOT_ROWS).map(r => r.s), ...PINS]);
    if (!first) for (const r of fresh) if (shown.has(r.s)) {
      const up = !DOWN.has(r.cls);
      addCall({sym: r.s, dir: up ? 'up' : 'dn', kind: 'hot', tag: r.tag, E: S.entries[r.s].E, score: r.shown, before: up ? r.up4h : r.dn4h});
    }
    S.ranked = ranked; S.scanAt = Date.now(); S.err = ''; first = false;
  } catch (e) { S.err = e.message; console.error(new Date().toISOString(), 'scan:', e.message); }
  S.nextAt = Date.now() + (first ? 20000 : R.SCAN_MS);
  setTimeout(cycle, S.nextAt - Date.now());
}

/* ---------- live prices -> EARLY / READY alerts ---------- */
async function before4h(sym, dir, c) {
  const k = await R.j(`/fapi/v1/klines?symbol=${sym}&interval=5m&limit=48`);
  return dir === 'up' ? (c / Math.min(...k.map(x => +x[3])) - 1) * 100 : (1 - c / Math.max(...k.map(x => +x[2]))) * 100;
}
function onArr(arr) {
  const now = Date.now(), liquid = R.liq();
  for (const [s, until] of active) if (now >= until) active.delete(s);
  for (const x of arr) {
    price[x.s] = {c: +x.c, o: +x.o, q: +x.q, t: now};
    if (!liquid.has(x.s)) { delete hist[x.s]; continue; }
    const h = hist[x.s] || (hist[x.s] = []);
    h.push([now, +x.c, +x.q]);
    while (h.length && now - h[0][0] > 200e3) h.shift();
    if (first || active.has(x.s) || active.size >= AL.MAX || checking.size >= 3 || now < (cool[x.s] || 0) || now - (lastTry[x.s] || 0) < AL.RETRY || now < pauseUntil) continue;
    const d = R.detect(h, x, now); if (!d) continue;
    lastTry[x.s] = now; checking.add(x.s);
    R.confirmMove(x.s, d.dir, d.early).then(async r => {
      if (!r || active.size >= AL.MAX) return;
      active.set(x.s, Date.now() + AL.LIFE); cool[x.s] = Date.now() + AL.COOL;
      const rec = addCall({sym: x.s, dir: d.dir, kind: 'alert', tag: (r.early ? 'EARLY ' : '') + (d.dir === 'up' ? 'Ready to Pump' : 'Ready to Dump'), E: r.E, r});
      if (rec) { rec.before = await before4h(x.s, d.dir, r.E).catch(() => null); dirty = true; }
    }).catch(() => {}).finally(() => checking.delete(x.s));
  }
}
let sock = null, wsAt = 0, wsI = 0;
const WSU = process.env.RADAR_WS ? [process.env.RADAR_WS] : R.WS_URLS;
function connect() {
  let got = false, gone = false;
  const s = sock = new WSock(WSU[wsI % WSU.length]);
  wsAt = Date.now();
  const again = () => { if (gone) return; gone = true; if (!got) wsI++; try { s.close(); } catch (e) {} setTimeout(connect, 3000); };
  s.retry = again;
  s.onopen = () => s.send(JSON.stringify({method: 'SUBSCRIBE', params: ['!miniTicker@arr'], id: 1}));
  s.onmessage = e => { if (gone) return; let m; try { m = JSON.parse(e.data); } catch (x) { return; } if (Array.isArray(m)) { got = true; wsAt = Date.now(); onArr(m); } };
  s.onclose = again; s.onerror = again;
}
setInterval(() => { if (sock && Date.now() - wsAt > 30000) sock.retry(); }, 5000);

/* ---------- candles / order book for browsers that cannot reach Binance ----------
   Only coins of the radar, only fixed sizes, cached, and at most 300 weight a minute,
   so nobody can use up TITAN's Binance limit through this page. */
const IV = new Set(['1m', '3m', '5m', '15m', '1h', '1d']), cache = new Map();
let spend = 0;
setInterval(() => { spend = 0; }, 60000);
setInterval(() => { const n = Date.now(); for (const [k, v] of cache) if (n - v.t > 60000) cache.delete(k); }, 30000);
function relay(u) {
  const q = u.searchParams, s = q.get('symbol'), lim = q.get('limit');
  let p, cost, ttl;
  if (!R.liq().has(s)) return null;
  if (u.pathname === '/api/b/fapi/v1/klines' && IV.has(q.get('interval')) && (lim === '300' || lim === '2')) {
    p = `/fapi/v1/klines?symbol=${s}&interval=${q.get('interval')}&limit=${lim}`; cost = lim === '2' ? 1 : 2; ttl = lim === '2' ? 3000 : 5000;
  } else if (u.pathname === '/api/b/fapi/v1/depth' && lim === '100') { p = `/fapi/v1/depth?symbol=${s}&limit=100`; cost = 5; ttl = 10000; }
  else return null;
  const c = cache.get(p);
  if (c && Date.now() - c.t < ttl) return c.d;
  if (spend + cost > 300) return Promise.reject(new Error('busy'));
  spend += cost;
  const d = R.j(p).then(x => JSON.stringify(x));
  cache.set(p, {t: Date.now(), d}); d.catch(() => cache.delete(p));
  return d;
}

/* ---------- web ---------- */
const TYPES = {'index.html': 'text/html', 'radar.html': 'text/html', 'calls.html': 'text/html', 'lightweight-charts.js': 'text/javascript'};
http.createServer((q, a) => {
  const u = q.url.split('?')[0];
  const send = (code, type, body) => { a.writeHead(code, {'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}); a.end(body); };
  if (q.method !== 'GET' && q.method !== 'HEAD') return send(405, 'text/plain', 'GET only');
  if (u === '/api/state') {
    const t = Date.now() - AL.LIFE;
    return send(200, 'application/json', JSON.stringify({ranked: S.ranked, pinInfo: R.pins(), liquid: [...R.liq()], entries: S.entries, scanAt: S.scanAt, nextAt: S.nextAt, err: S.err, lastId, calls: calls.slice(-60).filter(c => c.t > t), stats: stats()}));
  }
  if (u === '/api/calls') return send(200, 'application/json', JSON.stringify({since: calls.length ? calls[0].t : null, calls: calls.slice(-1000).reverse().map(({r, ...c}) => c)}));
  if (u === '/api/prices') {
    const now = Date.now(), out = [];
    for (const s of R.liq()) { const p = price[s]; if (p && now - p.t < 10000) out.push({s, c: p.c, o: p.o, q: p.q}); }
    return send(200, 'application/json', JSON.stringify(out));
  }
  if (u.startsWith('/api/b/')) {
    const d = relay(new URL(q.url, 'http://x'));
    return d ? d.then(x => send(200, 'application/json', x), () => send(503, 'text/plain', 'try again')) : send(404, 'text/plain', 'not found');
  }
  if (u === '/health') {
    const ws = Date.now() - wsAt < 30000, scan = Date.now() - S.scanAt < 400e3;
    return send(ws && scan ? 200 : 503, 'application/json', JSON.stringify({ok: ws && scan, livePrices: ws, scan, coins: S.ranked.length, weight, err: S.err, calls: calls.length}));
  }
  const f = u === '/' ? 'index.html' : u === '/calls' ? 'calls.html' : u.slice(1);
  if (!Object.hasOwn(TYPES, f)) return send(404, 'text/plain', 'not found');
  send(200, TYPES[f], fs.readFileSync(path.join(__dirname, f)));
}).listen(PORT, HOST, () => console.log(`Pump Radar on ${HOST}:${PORT}, ${calls.length} old calls`));

connect(); cycle();
