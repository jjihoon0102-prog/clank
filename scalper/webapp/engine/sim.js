// Trade simulator + strategy backtester (bar-by-bar on real 1m BID candles + spread).
// Conservative fills: if SL and TP are both inside one bar, SL is assumed first;
// stop adjustments (break-even / trailing) computed on bar j only apply from bar j+1.

export const SL_MODES = [1.5, 2.5, 4.0, 0]; // ATR multiples; 0 = structural stop (setup invalidation level)
export const COST_FLOOR = 6; // risk distance is never smaller than 6x the round-trip cost (spread + slippage)
export const RRS = [1.0, 1.5, 2.0, 3.0];
export const MGMT = [
  { name: 'fixed', beAt: 0, trailStart: 0, trailDist: 0 },
  { name: 'be', beAt: 0.8, trailStart: 0, trailDist: 0 },
  { name: 'trail', beAt: 0, trailStart: 1.0, trailDist: 0.75 },
];
export const CONFIGS = [];
for (const sl of SL_MODES) for (const rr of RRS) for (let m = 0; m < MGMT.length; m++) CONFIGS.push({ sl, rr, m });
export const K = CONFIGS.length;

export function cfgLabel(k) {
  const C = CONFIGS[k];
  const sl = C.sl === 0 ? '구조 SL' : `SL ${C.sl}ATR`;
  const mg = ['고정', '본전이동', '트레일링'][C.m];
  return `${sl} · 1:${C.rr} · ${mg}`;
}

// Cost profiles. spreadMult scales the hour-of-day spread model; slip is per side and includes commission.
export const COST_PROFILES = {
  ecn: { name: 'ECN/Raw 계좌 (스프레드×0.6 + 수수료 $0.07 + 슬리피지)', spreadMult: 0.6, slip: 0.065, maxHold: 180 },
  standard: { name: '일반 계좌 (보수적: 스프레드 모델 + 슬리피지 $0.05)', spreadMult: 1.0, slip: 0.05, maxHold: 180 },
};
export const DEFAULT_COST = COST_PROFILES.ecn;

/**
 * Simulate one trade. Decision at close of bar i, entry at open of bar i+1.
 * mg: {beAt, beOff, trailStart, trailDist} in R units. Returns null if no valid entry.
 */
export function simTrade(bars, i, d, R0atr, rr, mg, atrI, cost = DEFAULT_COST, out = {}) {
  const { t, o, h, l, c, n } = bars;
  const sp = bars.sp;
  const e = i + 1;
  if (e >= n || t[e] - t[i] > 5) return null;
  const slip = cost.slip, sm = cost.spreadMult ?? 1;
  const spE = (sp ? sp[e] : 0.3) * sm;
  const entry = d > 0 ? o[e] + spE + slip : o[e] - slip;
  const R0 = R0atr * atrI;
  if (!(R0 > 0)) return null;
  let sl = entry - d * R0;
  const tp = entry + d * rr * R0;
  let mfe = 0, mae = 0, exitP = NaN, exitJ = -1, reason = '';
  const beAt = mg.beAt || 0, beOff = mg.beOff ?? 0.1, tS = mg.trailStart || 0, tD = mg.trailDist || 0;
  const maxHold = cost.maxHold;
  const last = Math.min(n - 1, e + maxHold - 1);
  for (let j = e; j <= last; j++) {
    const s = (sp ? sp[j] : 0.3) * sm;
    if (d > 0) {
      if (l[j] <= sl) { exitP = Math.min(sl, o[j]) - slip; reason = sl >= entry ? (sl > entry + 0.01 ? 'trail' : 'be') : 'sl'; exitJ = j; break; }
      if (h[j] >= tp) { exitP = tp; reason = 'tp'; exitJ = j; break; }
      const fav = h[j] - entry, adv = entry - l[j];
      if (fav > mfe) mfe = fav; if (adv > mae) mae = adv;
    } else {
      const ah = h[j] + s, al = l[j] + s, ao = o[j] + s;
      if (ah >= sl) { exitP = Math.max(sl, ao) + slip; reason = sl <= entry ? (sl < entry - 0.01 ? 'trail' : 'be') : 'sl'; exitJ = j; break; }
      if (al <= tp) { exitP = tp; reason = 'tp'; exitJ = j; break; }
      const fav = entry - al, adv = ah - entry;
      if (fav > mfe) mfe = fav; if (adv > mae) mae = adv;
    }
    // management for next bar
    if (beAt > 0 && mfe >= beAt * R0) { const b = entry + d * beOff * R0; if (d > 0 ? b > sl : b < sl) sl = b; }
    if (tS > 0 && mfe >= tS * R0) { const tr = entry + d * (mfe - tD * R0); if (d > 0 ? tr > sl : tr < sl) sl = tr; }
    // flat before a market break (weekend / daily maintenance gap)
    if (j + 1 < n && t[j + 1] - t[j] > 30) { exitP = d > 0 ? c[j] - slip : c[j] + s + slip; reason = 'gap'; exitJ = j; break; }
    if (j === last) { exitP = d > 0 ? c[j] - slip : c[j] + s + slip; reason = 'time'; exitJ = j; }
  }
  if (exitJ < 0) return null;
  out.entry = entry; out.sl0 = entry - d * R0; out.tp = tp; out.slFinal = sl; out.exit = exitP; out.exitJ = exitJ;
  out.reason = reason; out.R0 = R0; out.mfe = mfe / R0; out.mae = mae / R0;
  out.r = (d * (exitP - entry)) / R0;
  return out;
}

/** Risk distance in ATR for a config given the candidate's structural stop. */
export function riskAtr(slMode, cand, bars, atrI, cost = DEFAULT_COST) {
  let m;
  if (slMode > 0) m = slMode;
  else {
    const dist = Math.abs(bars.c[cand.i] - cand.stopRef) / atrI + 0.25;
    m = Math.min(6, Math.max(1.2, dist));
  }
  const rt = ((bars.sp ? bars.sp[cand.i] : 0.3) * (cost.spreadMult ?? 1) + 2 * cost.slip) / atrI; // round-trip cost in ATR
  return Math.max(m, COST_FLOOR * rt);
}

/** R outcome of every exit config for every candidate -> Float32Array(nCand*K) (labels for learning). */
export function labelAll(bars, A, cands, cost = DEFAULT_COST) {
  const out = new Float32Array(cands.length * K);
  const tmp = {};
  for (let ci = 0; ci < cands.length; ci++) {
    const cd = cands[ci];
    const a = A.atr[cd.i];
    for (let k = 0; k < K; k++) {
      const C = CONFIGS[k];
      const r = simTrade(bars, cd.i, cd.d, riskAtr(C.sl, cd, bars, a, cost), C.rr, MGMT[C.m], a, cost, tmp);
      out[ci * K + k] = r ? tmp.r : NaN;
    }
  }
  return out;
}

export const DEFAULT_STRAT = {
  threshold: 0.15,      // min predicted expected R to take a trade
  minProb: 0.0,         // min predicted win probability
  sessions: [1, 1, 1],  // asia, london, ny
  setupMask: 0x7ff,     // allowed setups
  cfgMask: null,        // allowed config indices (null = all)
  beAt: null,           // override management (null = use config)
  trailStart: null, trailDist: null,
  maxHold: 180, cooldown: 0, dailyStopR: 4, maxSpreadAtr: 0.6,
  riskPct: 0.5,         // % equity risked per trade (for return figures)
};

function sessionOf(tmin) {
  const h = Math.floor((tmin % 1440) / 60);
  if (h >= 22 || h < 6) return 0;
  if (h < 12) return 1;
  return 2;
}

export function sessionOfT(tmin) { return sessionOf(tmin); }

/** Entry filters + exit-config choice shared by the backtester and the live signal engine. */
export function chooseTrade(cd, bars, A, preds, probs, off, S) {
  if (!(cd.flags & S.setupMask)) return null;
  const tm = bars.t[cd.i];
  if (!S.sessions[sessionOf(tm)]) return null;
  const a = A.atr[cd.i];
  if (bars.sp && (bars.sp[cd.i] * ((S.cost || DEFAULT_COST).spreadMult ?? 1)) / a > S.maxSpreadAtr) return null;
  let best = -1, bv = -Infinity;
  for (let k = 0; k < K; k++) {
    if (S.cfgMask && !S.cfgMask[k]) continue;
    const pv = preds[off + k];
    if (pv > bv) { bv = pv; best = k; }
  }
  if (best < 0 || bv - (S.predOffset || 0) < S.threshold) return null;
  const pw = probs ? probs[off + best] : NaN;
  if (probs && pw < S.minProb) return null;
  const C = CONFIGS[best];
  const mg = { ...MGMT[C.m] };
  if (S.beAt != null) mg.beAt = S.beAt;
  if (S.trailStart != null) { mg.trailStart = S.trailStart; mg.trailDist = S.trailDist; }
  return { k: best, pred: bv, prob: pw, mg, rr: C.rr, riskAtr: riskAtr(C.sl, cd, bars, a, S.cost || DEFAULT_COST), atr: a };
}

/**
 * Sequential strategy backtest: one position at a time.
 * preds: Float32Array(nCand*K) expected R per config; probs: optional Float32Array(nCand*K) win prob.
 */
export function backtest(bars, A, cands, preds, probs, S = DEFAULT_STRAT, cost = DEFAULT_COST, range = null) {
  const trades = [];
  const tmp = {};
  const c2 = { ...cost, maxHold: S.maxHold ?? cost.maxHold };
  S = { ...S, cost: c2 };
  let busy = -1, lastExit = -1e9, day = -1, dayR = 0;
  const lo = range ? range[0] : 0, hi = range ? range[1] : Infinity;
  for (let ci = 0; ci < cands.length; ci++) {
    const cd = cands[ci];
    const i = cd.i;
    if (i < lo || i >= hi) continue;
    if (i <= busy || i - lastExit < S.cooldown) continue;
    const dd = Math.floor((bars.t[i] + 120) / 1440);
    if (dd !== day) { day = dd; dayR = 0; }
    if (dayR <= -S.dailyStopR) continue;
    const ch = chooseTrade(cd, bars, A, preds, probs, ci * K, S);
    if (!ch) continue;
    const r = simTrade(bars, i, cd.d, ch.riskAtr, ch.rr, ch.mg, ch.atr, c2, tmp);
    if (!r) continue;
    trades.push({ ci, i, t: bars.t[i], d: cd.d, flags: cd.flags, k: ch.k, pred: ch.pred, prob: ch.prob, entry: tmp.entry, sl: tmp.sl0, tp: tmp.tp,
      exit: tmp.exit, exitJ: tmp.exitJ, exitT: bars.t[tmp.exitJ], r: tmp.r, reason: tmp.reason, mfe: tmp.mfe, mae: tmp.mae, riskAtr: ch.riskAtr });
    busy = tmp.exitJ; lastExit = tmp.exitJ; dayR += tmp.r;
  }
  return trades;
}

export function stats(trades, riskPct = 0.5) {
  const n = trades.length;
  let wins = 0, sumR = 0, gp = 0, gl = 0, peak = 0, eqR = 0, maxDD = 0, eq = 1, peakEq = 1, maxDDp = 0;
  const daily = new Map();
  for (const tr of trades) {
    sumR += tr.r; if (tr.r > 0) { wins++; gp += tr.r; } else gl -= tr.r;
    eqR += tr.r; if (eqR > peak) peak = eqR; if (peak - eqR > maxDD) maxDD = peak - eqR;
    eq *= 1 + (riskPct / 100) * tr.r; if (eq > peakEq) peakEq = eq; const ddp = 1 - eq / peakEq; if (ddp > maxDDp) maxDDp = ddp;
    const dk = Math.floor((tr.t + 120) / 1440); daily.set(dk, (daily.get(dk) || 0) + tr.r);
  }
  const dv = [...daily.values()];
  const mean = dv.reduce((a, b) => a + b, 0) / Math.max(1, dv.length);
  const sd = Math.sqrt(dv.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, dv.length - 1));
  const spanDays = n ? (trades[n - 1].t - trades[0].t) / 1440 : 0;
  return {
    trades: n, winRate: n ? wins / n : 0, avgR: n ? sumR / n : 0, totalR: sumR,
    pf: gl > 0 ? gp / gl : gp > 0 ? 99 : 0, maxDDR: maxDD, returnPct: (eq - 1) * 100, maxDDPct: maxDDp * 100,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(252) : 0, tradesPerDay: spanDays > 0 ? n / (spanDays * 5 / 7) : 0, days: dv.length,
  };
}

/** Fitness used by the self-improvement loop: rewards return, win rate and smooth equity, punishes drawdown. */
export function fitness(st, minTrades = 60) {
  if (st.trades < minTrades) return -1e3 + st.trades;
  const conf = Math.sqrt(st.trades);
  return st.avgR * conf * (0.6 + st.winRate) / (1 + st.maxDDR / 15) + 0.02 * st.sharpe;
}
