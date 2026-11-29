// Compute worker: real-data backtests and on-device learning (deep-model head fine-tuning + genetic evolution).
import { decodeXAU2, makeBars, applySpreadModel } from './engine/data.js';
import { analyze, NF, SETUPS, SETUP_KO } from './engine/features.js';
import { SMCNet, backboneId } from './engine/model.js';
import { backtest, stats, fitness, labelAll, K, COST_PROFILES, cfgLabel } from './engine/sim.js';
import { evolve, genomeToStrat } from './engine/evolve.js';

const DS = {}; // datasets: 'bundle' | 'live' -> {bars, A, cands, emb: Map(backbone->Float32Array), labels: Map(costKey->Float32Array), info}
const post = (type, data) => postMessage({ type, ...data });
const progress = (job, p, msg) => post('progress', { job, p, msg });

async function loadBundle(base) {
  const info = await (await fetch(base + 'data/info.json', { cache: 'no-cache' })).json();
  const buf = await (await fetch(base + 'data/' + info.file)).arrayBuffer();
  const bars = decodeXAU2(buf, info.spreadModel);
  const A = analyze(bars, info.engineParams);
  const D = { bars, A, cands: A.cands, emb: new Map(), labels: new Map(), info, atrScale: 1 };
  if (info.emb && A.cands.length === info.emb.nCand) {
    const eb = new Uint8Array(await (await fetch(base + 'data/' + info.emb.file)).arrayBuffer());
    const E = info.emb.dim, n = info.emb.nCand, sc = info.emb.scale;
    const emb = new Float32Array(n * E);
    for (let q = 0; q < n; q++) for (let j = 0; j < E; j++) emb[q * E + j] = (eb[q * E + j] / 255) * sc[j];
    D.emb.set(info.emb.backbone, emb);
  }
  DS.bundle = D;
  return D;
}

function setLive(rows, atrScale, spreadModel, engineParams) {
  const bars = makeBars(rows.length);
  rows.forEach((r, i) => { bars.t[i] = r.t; bars.o[i] = r.o; bars.h[i] = r.h; bars.l[i] = r.l; bars.c[i] = r.c; bars.v[i] = r.v; });
  applySpreadModel(bars, spreadModel);
  const A = analyze(bars, { ...engineParams, atrScale, warmup: Math.min(engineParams.warmup, 1000) });
  DS.live = { bars, A, cands: A.cands, emb: new Map(), labels: new Map(), info: { from: rows[0]?.t, to: rows[rows.length - 1]?.t }, atrScale };
  return DS.live;
}

function embeddings(D, strategy, job) {
  const bb = backboneId(strategy.model);
  if (D.emb.has(bb)) return D.emb.get(bb);
  const net = new SMCNet(strategy.model);
  const t0 = Date.now();
  const { emb } = net.predictAll(D.bars, D.A, D.cands, D.A.feat, (p) => progress(job, p * 0.9, `차트 패턴 임베딩 계산 중 ${(p * 100).toFixed(0)}%`));
  D.emb.set(bb, emb);
  post('log', { msg: `임베딩 ${D.cands.length}개 계산 ${(Date.now() - t0) / 1000}s` });
  return emb;
}

function preds(D, strategy, job) {
  const emb = embeddings(D, strategy, job);
  const net = new SMCNet(strategy.model);
  return net.headsFromEmb(emb, D.cands.length);
}

function stratOf(strategy, costKey, overrides = {}) {
  const S = { ...strategy.strategy, ...overrides };
  S.cfgMask = S.cfgMask ? Uint8Array.from(S.cfgMask) : null;
  return S;
}

function idxRange(D, from, to) {
  const t = D.bars.t;
  let a = 0, b = D.bars.n;
  if (from) { while (a < b && t[a] < from) a++; }
  if (to) { let lo = a; b = D.bars.n; while (b > lo && t[b - 1] >= to) b--; }
  return [a, b];
}

function summarize(D, trades, riskPct, elapsed) {
  const st = stats(trades, riskPct);
  const eq = [];
  let cum = 0, e = 1;
  for (const tr of trades) { cum += tr.r; e *= 1 + (riskPct / 100) * tr.r; eq.push([tr.exitT, +cum.toFixed(3), +((e - 1) * 100).toFixed(2)]); }
  const monthly = {};
  for (const tr of trades) {
    const d = new Date(tr.t * 60000), key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const m = (monthly[key] ||= { n: 0, r: 0, w: 0 }); m.n++; m.r += tr.r; if (tr.r > 0) m.w++;
  }
  const bySetup = SETUPS.map((s, b) => { const tt = trades.filter((x) => (x.flags >> b) & 1); const s2 = stats(tt, riskPct); return { setup: SETUP_KO[b], n: s2.trades, win: s2.winRate, avgR: s2.avgR }; }).filter((x) => x.n);
  const reasons = {};
  for (const tr of trades) reasons[tr.reason] = (reasons[tr.reason] || 0) + 1;
  const list = trades.slice(-400).map((tr) => ({ t: tr.t, exitT: tr.exitT, d: tr.d, entry: +tr.entry.toFixed(2), sl: +tr.sl.toFixed(2), tp: +tr.tp.toFixed(2), exit: +tr.exit.toFixed(2), r: +tr.r.toFixed(3), reason: tr.reason, cfg: cfgLabel(tr.k), prob: tr.prob, setups: SETUPS.map((s, b) => ((tr.flags >> b) & 1 ? SETUP_KO[b] : null)).filter(Boolean) }));
  return { stats: st, equity: eq, monthly, bySetup, reasons, trades: list, elapsed, nCand: D.cands.length };
}

function runBacktest({ strategy, dataset = 'bundle', from, to, costKey = 'ecn', riskPct = 0.5, job }) {
  const D = DS[dataset];
  if (!D) throw new Error('데이터가 아직 준비되지 않았습니다');
  const t0 = performance.now();
  const { pred, prob } = preds(D, strategy, job);
  const S = stratOf(strategy, costKey);
  const trades = backtest(D.bars, D.A, D.cands, pred, prob, S, COST_PROFILES[costKey], idxRange(D, from, to));
  return summarize(D, trades, riskPct, performance.now() - t0);
}

/**
 * One self-improvement round on real data:
 *  fit window  -> fine-tune the network heads on every trade record (48 exit variants per setup)
 *  evo window  -> genetic search of entry threshold / sessions / management on predictions the new heads did not train on
 *  hold window -> compare new vs current strategy on the most recent unseen weeks
 */
function learn({ strategy, costKey = 'ecn', holdDays = 35, evoDays = 45, epochs = 6, gens = 18, job }) {
  const D = DS.bundle;
  const t0 = performance.now();
  const end = D.bars.t[D.bars.n - 1];
  const holdFrom = end - holdDays * 1440, evoFrom = holdFrom - evoDays * 1440;
  const emb = embeddings(D, strategy, job);
  progress(job, 0.1, '매매 기록 생성: 모든 셋업 × 48가지 손절/익절/관리 방식 시뮬레이션');
  if (!D.labels.has(costKey)) D.labels.set(costKey, labelAll(D.bars, D.A, D.cands, COST_PROFILES[costKey]));
  const labels = D.labels.get(costKey);
  const n = D.cands.length, E = 48;
  const ct = (q) => D.bars.t[D.cands[q].i];
  const fitIdx = [], evoIdx = [], holdIdx = [];
  for (let q = 0; q < n; q++) { const tm = ct(q); (tm < evoFrom ? fitIdx : tm < holdFrom ? evoIdx : holdIdx).push(q); }
  const gather = (idx, src, w) => { const o = new Float32Array(idx.length * w); idx.forEach((q, j) => o.set(src.subarray(q * w, (q + 1) * w), j * w)); return o; };
  const embFit = gather(fitIdx, emb, E), labFit = gather(fitIdx, labels, K);
  // recent records matter more (time-decay weights, half-life 60 days)
  const wts = new Float32Array(fitIdx.length);
  fitIdx.forEach((q, j) => { wts[j] = Math.pow(0.5, (evoFrom - ct(q)) / (60 * 1440)); });
  const net = new SMCNet(strategy.model);
  const lossCurve = [];
  progress(job, 0.15, `딥러닝 미세조정 시작 (매매기록 ${fitIdx.length}건 × ${K}가지 청산)`);
  net.fineTune(embFit, labFit, fitIdx.length, { epochs, lr: 0.0015, l2: 0.01, weights: wts, onProgress: (p, loss) => { lossCurve.push(+loss.toFixed(4)); progress(job, 0.15 + 0.4 * p, `딥러닝 학습 epoch ${lossCurve.length}/${epochs} · loss ${loss.toFixed(4)}`); } });
  const newP = net.headsFromEmb(emb, n);
  const oldP = new SMCNet(strategy.model).headsFromEmb(emb, n);
  const subset = (idx, P) => ({ c: idx.map((q) => D.cands[q]), pr: gather(idx, P.pred, K), pp: gather(idx, P.prob, K) });
  const evoNew = subset(evoIdx, newP);
  let off = 0; { for (let j = 0; j < evoIdx.length; j++) { let m = -Infinity; for (let k = 0; k < K; k++) m = Math.max(m, evoNew.pr[j * K + k]); off += m; } off /= Math.max(1, evoIdx.length); }
  const fitCurve = [];
  const months = evoDays / 30;
  const ev = evolve(D.bars, D.A, evoNew.c, evoNew.pr, evoNew.pp, {
    pop: 32, gens, minTrades: Math.max(15, Math.round(8 * months)), seed: strategy.genome ? [strategy.genome] : [], extra: { predOffset: off }, cost: COST_PROFILES[costKey],
    onGen: (g, f, st) => { fitCurve.push(+f.toFixed(3)); progress(job, 0.55 + 0.4 * ((g + 1) / gens), `유전 알고리즘 진화 ${g + 1}/${gens}세대 · 적합도 ${f.toFixed(2)} · 승률 ${(st.winRate * 100).toFixed(0)}%`); },
  });
  const Snew = genomeToStrat(ev.best, 0.5, { predOffset: off });
  const Sold = stratOf(strategy, costKey);
  const cost = COST_PROFILES[costKey];
  const H = subset(holdIdx, newP), Ho = subset(holdIdx, oldP);
  const holdNew = stats(backtest(D.bars, D.A, H.c, H.pr, H.pp, Snew, cost));
  const holdOld = stats(backtest(D.bars, D.A, Ho.c, Ho.pr, Ho.pp, Sold, cost));
  const evoOld = subset(evoIdx, oldP);
  const evoOldSt = stats(backtest(D.bars, D.A, evoOld.c, evoOld.pr, evoOld.pp, Sold, cost));
  const fNew = 0.6 * fitness(holdNew, 8) + 0.4 * ev.bestFit, fOld = 0.6 * fitness(holdOld, 8) + 0.4 * fitness(evoOldSt, Math.max(15, Math.round(8 * months)));
  const now = new Date();
  const child = {
    ...strategy, id: 'dev-' + now.toISOString().slice(0, 16).replace(/[-:T]/g, ''), parent: strategy.id, source: 'device',
    name: `기기 학습 ${now.toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
    created: now.toISOString(), model: net.toJSON(), genome: ev.best, strategy: { ...Snew, cfgMask: Array.from(Snew.cfgMask) },
    metrics: { ...strategy.metrics, device: { holdout: holdNew, evo: ev.bestStats, holdRange: [holdFrom, end], evoRange: [evoFrom, holdFrom], costKey, parentHoldout: holdOld } },
  };
  return { child, better: fNew > fOld, fNew, fOld, holdNew, holdOld, evoNew: ev.bestStats, evoOld: evoOldSt, lossCurve, fitCurve, elapsed: performance.now() - t0, nFit: fitIdx.length, nEvo: evoIdx.length, nHold: holdIdx.length, holdFrom, evoFrom, end };
}

onmessage = async (e) => {
  const { cmd, id } = e.data;
  try {
    if (cmd === 'init') {
      const D = await loadBundle(e.data.base);
      post('ready', { id, bars: D.bars.n, from: D.bars.t[0], to: D.bars.t[D.bars.n - 1], nCand: D.cands.length, info: D.info, hasEmb: D.emb.size > 0 });
    } else if (cmd === 'setLive') {
      const L = setLive(e.data.rows, e.data.atrScale, e.data.spreadModel, e.data.engineParams);
      post('done', { id, result: { bars: L.bars.n, nCand: L.cands.length } });
    } else if (cmd === 'backtest') {
      post('done', { id, result: runBacktest({ ...e.data, job: id }) });
    } else if (cmd === 'learn') {
      post('done', { id, result: learn({ ...e.data, job: id }) });
    }
  } catch (err) {
    post('error', { id, msg: err.message || String(err) });
  }
};
