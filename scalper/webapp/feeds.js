// Live XAU/USD 1-minute data sources usable directly from iPhone Safari (CORS enabled).
//  - Hyperliquid xyz:GOLD perpetual (no key, 24/7, REST history + WebSocket). Tracks spot gold closely
//    (15m move correlation 0.989 vs real XAUUSD), ~+$2 basis, 1m ranges ~0.71x -> ATR calibration 1.4.
//  - Twelve Data XAU/USD spot (free API key, 8 req/min, 800/day) -> polled every 2 minutes.
//  - gold-api.com spot price (no key) -> used to show the feed-vs-spot basis.

const HL_INFO = 'https://api.hyperliquid.xyz/info';
const HL_WS = 'wss://api.hyperliquid.xyz/ws';

export const SOURCES = {
  hyperliquid: { name: 'Hyperliquid xyz:GOLD (키 불필요, 실시간)', atrScale: 1.4 },
  twelvedata: { name: 'Twelve Data XAU/USD 현물 (무료 API 키)', atrScale: 1.0 },
};

const minute = () => Math.floor(Date.now() / 60000);

export class HyperliquidFeed {
  constructor(coin = 'xyz:GOLD') { this.coin = coin; this.ws = null; this.timer = null; this.cur = null; this.lastMsg = 0; this.closedT = 0; }
  async snapshot(startMin, endMin) {
    const r = await fetch(HL_INFO, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin: this.coin, interval: '1m', startTime: startMin * 60000, endTime: endMin * 60000 } }),
    });
    if (!r.ok) throw new Error(`Hyperliquid HTTP ${r.status}`);
    const rows = await r.json();
    return rows.map((x) => ({ t: Math.floor(x.t / 60000), o: +x.o, h: +x.h, l: +x.l, c: +x.c, v: +x.n }));
  }
  async history(n = 5000) {
    const end = minute() + 1;
    const rows = await this.snapshot(end - n - 5, end);
    const now = minute();
    return rows.filter((b) => b.t < now); // closed bars only
  }
  /** onClosed(bar) for each newly closed 1m bar; onTick(partialBar) for the forming bar */
  start(onClosed, onTick, onStatus) {
    this.onClosed = onClosed; this.onTick = onTick; this.onStatus = onStatus || (() => {});
    this.connect();
    this.timer = setInterval(() => this.poll(), 10000);
  }
  connect() {
    try {
      const ws = new WebSocket(HL_WS);
      this.ws = ws;
      ws.onopen = () => { ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'candle', coin: this.coin, interval: '1m' } })); this.onStatus('ws'); };
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.channel !== 'candle' || !m.data) return;
        const x = m.data;
        this.lastMsg = Date.now();
        this.ingest({ t: Math.floor(x.t / 60000), o: +x.o, h: +x.h, l: +x.l, c: +x.c, v: +x.n });
      };
      ws.onclose = () => { this.onStatus('poll'); if (this.timer) setTimeout(() => this.timer && this.connect(), 5000); };
      ws.onerror = () => { try { ws.close(); } catch {} };
    } catch { this.onStatus('poll'); }
  }
  ingest(b) {
    if (this.cur && b.t > this.cur.t) {
      if (this.cur.t > this.closedT) { this.closedT = this.cur.t; this.onClosed({ ...this.cur }); }
    }
    if (!this.cur || b.t >= this.cur.t) this.cur = b;
    this.onTick({ ...this.cur });
  }
  async poll() {
    if (Date.now() - this.lastMsg < 15000) return; // websocket is alive
    try {
      const now = minute();
      const rows = await this.snapshot(now - 4, now + 1);
      for (const b of rows) {
        if (b.t < now && b.t > this.closedT) { this.closedT = b.t; this.onClosed(b); }
      }
      const last = rows[rows.length - 1];
      if (last) { this.cur = last; this.onTick({ ...last }); }
    } catch (e) { this.onStatus('error', e.message); }
  }
  stop() { clearInterval(this.timer); this.timer = null; try { this.ws && this.ws.close(); } catch {} }
}

export class TwelveDataFeed {
  constructor(key) { this.key = key; this.timer = null; this.closedT = 0; }
  async fetchBars(n) {
    const u = `https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=1min&outputsize=${n}&timezone=UTC&order=ASC&apikey=${encodeURIComponent(this.key)}`;
    const r = await fetch(u);
    const j = await r.json();
    if (j.status === 'error' || !j.values) throw new Error(j.message || 'Twelve Data 오류');
    return j.values.map((x) => {
      const t = Math.floor(Date.parse(x.datetime.replace(' ', 'T') + 'Z') / 60000);
      const o = +x.open, h = +x.high, l = +x.low, c = +x.close;
      return { t, o, h, l, c, v: Math.max(1, Math.round((h - l) * 40)) }; // no volume for spot FX: range-based activity proxy
    });
  }
  async history(n = 5000) { const now = minute(); return (await this.fetchBars(Math.min(n, 5000))).filter((b) => b.t < now); }
  start(onClosed, onTick, onStatus) {
    this.onClosed = onClosed; this.onTick = onTick; this.onStatus = onStatus || (() => {});
    const run = async () => {
      try {
        const now = minute();
        const rows = await this.fetchBars(4);
        for (const b of rows) if (b.t < now && b.t > this.closedT) { this.closedT = b.t; this.onClosed(b); }
        if (rows.length) this.onTick(rows[rows.length - 1]);
        this.onStatus('poll');
      } catch (e) { this.onStatus('error', e.message); }
    };
    run();
    this.timer = setInterval(run, 120000);
  }
  stop() { clearInterval(this.timer); this.timer = null; }
}

export async function spotPrice() {
  const r = await fetch('https://api.gold-api.com/price/XAU');
  const j = await r.json();
  return { price: +j.price, at: j.updatedAt };
}

export function makeFeed(source, settings) {
  if (source === 'twelvedata') return new TwelveDataFeed(settings.tdKey || '');
  return new HyperliquidFeed();
}
