// Live signal engine: runs the exact same analyzer + model + trade selection as the backtester
// on the latest closed 1m bar, and manages the open (virtual) position with the same rules.
import { analyze, fillSeq, NF, SEQ1_C, SEQ1_L, SEQ5_C, SEQ5_L, SETUPS, SETUP_KO } from './features.js';
import { chooseTrade, K, CONFIGS, cfgLabel, DEFAULT_COST } from './sim.js';
import { sliceBars } from './data.js';

const WINDOW = 4200;

/** Evaluate the last closed bar. Returns {signals, analysis, window}. */
export function evaluateLatest(bars, strategy, net, { atrScale = 1, cost = DEFAULT_COST } = {}) {
  const n = bars.n;
  if (n < 1300) return { signals: [], reason: `데이터 부족 (${n}/1300봉)` };
  const from = Math.max(0, n - WINDOW);
  const W = sliceBars(bars, from, n);
  const P = { ...strategy.engineParams, atrScale };
  const A = analyze(W, P, { from: W.n - 1, live: true });
  const last = W.n - 1;
  const S = { ...strategy.strategy, cost, cfgMask: strategy.strategy.cfgMask ? Uint8Array.from(strategy.strategy.cfgMask) : null };
  const s1 = new Float32Array(SEQ1_C * SEQ1_L), s5 = new Float32Array(SEQ5_C * SEQ5_L);
  const pr = new Float32Array(K), pp = new Float32Array(K);
  const signals = [], considered = [];
  for (let q = 0; q < A.cands.length; q++) {
    const cd = A.cands[q];
    if (cd.i !== last) continue;
    fillSeq(W, A, cd.i, cd.d, s1, s5);
    const e = net.embed(A.feat.subarray(q * NF, (q + 1) * NF), s1, s5);
    net.heads(e, pr, pp, 0);
    let bestK = 0; for (let k = 1; k < K; k++) if (pr[k] > pr[bestK]) bestK = k;
    const setups = SETUPS.map((s, b) => ((cd.flags >> b) & 1 ? SETUP_KO[b] : null)).filter(Boolean);
    considered.push({ d: cd.d, setups, bestPred: pr[bestK], bestProb: pp[bestK], bestCfg: cfgLabel(bestK) });
    const ch = chooseTrade(cd, W, A, pr, pp, 0, S);
    if (!ch) continue;
    const a = A.atr[cd.i];
    const R0 = ch.riskAtr * a;
    const spread = W.sp[cd.i] * (cost.spreadMult ?? 1), slip = cost.slip;
    const ref = W.c[cd.i];
    const entry = cd.d > 0 ? ref + spread + slip : ref - slip;
    signals.push({
      t: W.t[cd.i], d: cd.d, setups, flags: cd.flags, k: ch.k, cfg: cfgLabel(ch.k), rr: ch.rr, pred: ch.pred, prob: ch.prob,
      entry, sl: entry - cd.d * R0, tp: entry + cd.d * ch.rr * R0, R0, atr: a, mg: ch.mg, riskAtr: ch.riskAtr,
      maxHold: S.maxHold, spread,
    });
  }
  return { signals, considered, analysis: A, window: W };
}

/** Virtual position that follows the strategy's management rules bar by bar. */
export class LivePosition {
  constructor(sig) {
    Object.assign(this, { ...sig });
    this.slNow = sig.sl; this.mfe = 0; this.bars = 0; this.open = true; this.events = [];
  }
  /** feed one CLOSED bar {t,o,h,l,c,sp}. Returns list of events (Korean messages). */
  onBar(b) {
    if (!this.open) return [];
    const ev = [];
    const d = this.d, s = b.sp ?? this.spread;
    this.bars++;
    const fav = d > 0 ? b.h - this.entry : this.entry - (b.l + s);
    const hitSL = d > 0 ? b.l <= this.slNow : b.h + s >= this.slNow;
    const hitTP = d > 0 ? b.h >= this.tp : b.l + s <= this.tp;
    if (hitSL) return this.close(this.slNow, this.slNow * d >= this.entry * d ? (this.slNow === this.sl ? 'SL' : '본전/트레일링 청산') : '손절(SL)', b.t);
    if (hitTP) return this.close(this.tp, '익절(TP)', b.t);
    if (fav > this.mfe) this.mfe = fav;
    const R0 = this.R0, mg = this.mg;
    if (mg.beAt > 0 && this.mfe >= mg.beAt * R0) {
      const be = this.entry + d * (mg.beOff ?? 0.1) * R0;
      if (d > 0 ? be > this.slNow + 1e-9 : be < this.slNow - 1e-9) { this.slNow = be; ev.push({ type: 'move', msg: `SL을 본전(+0.1R)으로 이동 → ${be.toFixed(2)}`, sl: be }); }
    }
    if (mg.trailStart > 0 && this.mfe >= mg.trailStart * R0) {
      const tr = this.entry + d * (this.mfe - mg.trailDist * R0);
      if (d > 0 ? tr > this.slNow + 0.01 : tr < this.slNow - 0.01) { this.slNow = tr; ev.push({ type: 'move', msg: `트레일링 SL 갱신 → ${tr.toFixed(2)}`, sl: tr }); }
    }
    if (this.bars >= this.maxHold) return [...ev, ...this.close(d > 0 ? b.c : b.c + s, '시간 청산', b.t)];
    return ev;
  }
  close(price, why, t) {
    this.open = false; this.exit = price; this.exitT = t;
    this.r = (this.d * (price - this.entry)) / this.R0;
    return [{ type: 'close', msg: `${why} · ${this.r >= 0 ? '+' : ''}${this.r.toFixed(2)}R`, r: this.r }];
  }
  toJSON() { const o = { ...this }; return o; }
}

export function marketStatus(nowMs = Date.now()) {
  // XAUUSD: Sun ~22:00/23:00 UTC open, Fri 21:00/22:00 UTC close, daily break 1h after NY 17:00
  const d = new Date(nowMs);
  const ny = new Date(d.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const dow = ny.getDay(), hr = ny.getHours() + ny.getMinutes() / 60;
  if (dow === 6 || (dow === 5 && hr >= 17) || (dow === 0 && hr < 18)) return { open: false, label: '주말 휴장' };
  if (hr >= 17 && hr < 18) return { open: false, label: '일일 정산 휴장 (NY 17-18시)' };
  return { open: true, label: '장중' };
}
