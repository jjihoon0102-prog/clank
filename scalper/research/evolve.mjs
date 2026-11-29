// Walk-forward strategy evolution + champion selection.
// For every training generation: evolve strategy params on its validation window (past data only),
// then trade the following half-year out-of-sample. Stitch all OOS trades -> honest performance.
// The production generation is evaluated on the final holdout and saved as a strategy file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeXAU1 } from '../webapp/engine/data.js';
import { analyze, DEFAULT_PARAMS, NF, SETUPS } from '../webapp/engine/features.js';
import { backtest, stats, fitness, CONFIGS, K, cfgLabel, DEFAULT_STRAT, DEFAULT_COST, COST_FLOOR, COST_PROFILES } from '../webapp/engine/sim.js';
import { evolve, genomeToStrat } from '../webapp/engine/evolve.js';
import { SMCNet } from '../webapp/engine/model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WF = path.join(ROOT, 'data', 'wf');
const STRAT_DIR = path.join(ROOT, 'scalper', 'strategies');
const fmtD = (tm) => new Date(tm * 60000).toISOString().slice(0, 10);
const pct = (x) => (x * 100).toFixed(1) + '%';
const line = (name, s) => `${name.padEnd(34)} trades ${String(s.trades).padStart(5)} | win ${pct(s.winRate).padStart(6)} | avgR ${s.avgR.toFixed(3).padStart(6)} | totalR ${s.totalR.toFixed(1).padStart(7)} | PF ${s.pf.toFixed(2)} | maxDD ${s.maxDDR.toFixed(1)}R | ret@0.5% ${s.returnPct.toFixed(1)}%`;

const buf = fs.readFileSync(path.join(ROOT, 'data', 'xauusd_m1.bin'));
const bars = decodeXAU1(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const A = analyze(bars, DEFAULT_PARAMS);
const cands = A.cands;
const meta = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'ds', 'meta.json')));
if (cands.length !== meta.nCand) throw new Error(`candidate mismatch ${cands.length} vs ${meta.nCand}`);
console.log(`engine: ${bars.n} bars, ${cands.length} candidates`);

function loadGen(file) {
  const b = fs.readFileSync(file);
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  const h = new Int32Array(ab, 0, 7);
  const [n, nval, k, a, bb, va0, prod] = h;
  let off = 28;
  const sel = new Int32Array(ab.slice(off, off + 4 * n)); off += 4 * n;
  const pr = new Float32Array(ab.slice(off, off + 4 * n * k)); off += 4 * n * k;
  const pp = new Float32Array(ab.slice(off, off + 4 * n * k));
  return { n, nval, a, b: bb, va0, prod: !!prod, sel, pr, pp };
}
const sub = (G, from, to) => ({ c: Array.from(G.sel.subarray(from, to), (ci) => cands[ci]), pr: G.pr.subarray(from * K, to * K), pp: G.pp.subarray(from * K, to * K) });

// rule-based baseline: every candidate, one fixed exit config (no learning)
function baselineTrades(c, from, to) {
  const k0 = CONFIGS.findIndex((x) => x.sl === 2.5 && x.rr === 1.5 && x.m === 0);
  const sel = cands.filter((cd) => bars.t[cd.i] >= from && bars.t[cd.i] < to);
  const pr = new Float32Array(sel.length * K).fill(-1); for (let q = 0; q < sel.length; q++) pr[q * K + k0] = 1;
  return backtest(bars, A, sel, pr, null, { ...DEFAULT_STRAT, threshold: 0 });
}

const files = fs.readdirSync(WF).filter((f) => /^gen\d+\.bin$/.test(f)).sort();
const oos = [], oosBase = [], oosDefault = [], oosStd = [], perGen = [];
let prodRes = null, seed = [];
// honest prediction bank: for each candidate, the prediction of the latest model that had NOT trained on it
const bankR = new Float32Array(cands.length * K).fill(NaN), bankP = new Float32Array(cands.length * K).fill(NaN);
const EVO_MONTHS = 12;
// calibration offset of a generation's model: mean of its best-config prediction on its own validation window
function genOffset(G) {
  let s = 0;
  for (let q = 0; q < G.nval; q++) { let m = -Infinity; for (let k = 0; k < K; k++) m = Math.max(m, G.pr[q * K + k]); s += m; }
  return G.nval ? s / G.nval : 0;
}
function bankPut(G, q, off) { const ci = G.sel[q]; for (let k = 0; k < K; k++) bankR[ci * K + k] = G.pr[q * K + k] - off; bankP.set(G.pp.subarray(q * K, (q + 1) * K), ci * K); }
function evoSet(G) {
  for (let q = 0; q < G.nval; q++) bankPut(G, q, G.off);
  const from = G.a - EVO_MONTHS * 43200;
  const c = [], idx = [];
  for (let ci = 0; ci < cands.length; ci++) { const tm = bars.t[cands[ci].i]; if (tm >= from && tm < G.a && bankR[ci * K] === bankR[ci * K]) { c.push(cands[ci]); idx.push(ci); } }
  const pr = new Float32Array(idx.length * K), pp = new Float32Array(idx.length * K);
  idx.forEach((ci, q) => { pr.set(bankR.subarray(ci * K, (ci + 1) * K), q * K); pp.set(bankP.subarray(ci * K, (ci + 1) * K), q * K); });
  return { c, pr, pp, months: Math.min(EVO_MONTHS, (G.a - bars.t[c[0]?.i ?? 0]) / 43200) };
}
function bankTest(G) { for (let q = G.nval; q < G.n; q++) bankPut(G, q, G.off); }
for (const f of files) {
  const G = loadGen(path.join(WF, f));
  G.off = genOffset(G);
  const T = sub(G, G.nval, G.n);
  const V = evoSet(G);
  const ev = evolve(bars, A, V.c, V.pr, V.pp, { pop: 40, gens: 24, minTrades: Math.round(10 * V.months), seed });
  bankTest(G);
  seed = [ev.best];
  const S = genomeToStrat(ev.best, 0.5, { predOffset: G.off });
  const trades = backtest(bars, A, T.c, T.pr, T.pp, S);
  const st = stats(trades);
  const def = backtest(bars, A, T.c, T.pr, T.pp, { ...DEFAULT_STRAT, threshold: 0.0, minProb: 0, predOffset: 0 });
  const base = baselineTrades(null, G.a, G.b);
  const row = { file: f, test: `${fmtD(G.a)}..${fmtD(G.b)}`, prod: G.prod, val: ev.bestStats, oos: st, oosDefault: stats(def), base: stats(base), genome: ev.best };
  perGen.push(row);
  console.log(`\n[${f}] ${G.prod ? 'PRODUCTION holdout' : 'OOS'} ${row.test}  (evolved on val: fit ${ev.bestFit.toFixed(2)}, ${ev.bestStats.trades} trades, avgR ${ev.bestStats.avgR.toFixed(3)})`);
  console.log('  ' + line('DL + evolved params', st));
  console.log('  ' + line('DL, default params', row.oosDefault));
  console.log('  ' + line('rules only (no learning)', row.base));
  if (G.prod) prodRes = { G, ev, S, trades, st };
  else { oos.push(...trades); oosDefault.push(...def); oosBase.push(...base); oosStd.push(...backtest(bars, A, T.c, T.pr, T.pp, S, COST_PROFILES.standard)); }
}

const wf = stats(oos), wfD = stats(oosDefault), wfB = stats(oosBase);
console.log('\n=== stitched walk-forward OUT-OF-SAMPLE ===');
console.log(line('DL + evolved params', wf));
console.log(line('DL, default params', wfD));
console.log(line('rules only (no learning)', wfB));
const wfS = stats(oosStd);
console.log(line('DL + evolved, STANDARD-account cost', wfS));

// per-setup and per-exit breakdown of OOS trades
const bySetup = SETUPS.map((s, b) => { const tr = oos.filter((t) => (t.flags >> b) & 1); return { setup: s, ...stats(tr) }; });
const byCfg = {};
for (const t of oos) { (byCfg[t.k] ||= []).push(t); }
console.log('\nOOS by setup:'); for (const s of bySetup) if (s.trades) console.log('  ' + line(s.setup, s));
console.log('OOS by exit config (top 8 by use):');
Object.entries(byCfg).sort((a, b) => b[1].length - a[1].length).slice(0, 8).forEach(([k, tr]) => console.log('  ' + line(cfgLabel(+k), stats(tr))));

// ---- JS inference parity vs PyTorch on the production model ----
const genNo = files.length;
const modelJson = JSON.parse(fs.readFileSync(path.join(WF, `model_gen${String(genNo).padStart(2, '0')}.json`)));
const net = new SMCNet(modelJson);
{
  const G = prodRes.G, n = 200, cs = [], fs_ = new Float32Array(n * NF);
  for (let q = 0; q < n; q++) { const ci = G.sel[Math.floor((q / n) * G.n)]; cs.push(cands[ci]); fs_.set(A.feat.subarray(ci * NF, (ci + 1) * NF), q * NF); }
  const { pred } = net.predictAll(bars, A, cs, fs_);
  let mx = 0;
  for (let q = 0; q < n; q++) { const gi = Math.floor((q / n) * G.n); for (let k = 0; k < K; k++) mx = Math.max(mx, Math.abs(pred[q * K + k] - G.pr[gi * K + k])); }
  console.log(`\nJS model inference parity vs PyTorch: max |diff| = ${mx.toExponential(2)}`);
  if (mx > 1e-3) throw new Error('JS inference diverges from PyTorch');
}

// ---- champion selection (self-growth across runs) ----
fs.mkdirSync(path.join(STRAT_DIR, 'history'), { recursive: true });
const champPath = path.join(STRAT_DIR, 'champion.json');
const holdFit = fitness(prodRes.st, 15);
let keepOld = false;
if (fs.existsSync(champPath)) {
  const old = JSON.parse(fs.readFileSync(champPath));
  try {
    const oldNet = new SMCNet(old.model);
    const G = prodRes.G, H = sub(G, G.nval, G.n);
    const fsub = new Float32Array(H.c.length * NF);
    for (let q = 0; q < H.c.length; q++) fsub.set(A.feat.subarray(G.sel[G.nval + q] * NF, (G.sel[G.nval + q] + 1) * NF), q * NF);
    const { pred, prob } = oldNet.predictAll(bars, A, H.c, fsub);
    const oldSt = stats(backtest(bars, A, H.c, pred, prob, old.strategy));
    const oldFit = fitness(oldSt, 15);
    console.log(`previous champion ${old.id} on same holdout: fit ${oldFit.toFixed(2)} vs new ${holdFit.toFixed(2)}`);
    keepOld = oldFit > holdFit;
  } catch (e) { console.log('previous champion not comparable:', e.message); }
}

const equity = []; { let eq = 0; for (const t of oos) { eq += t.r; equity.push([t.t, +eq.toFixed(3)]); } }
const step = Math.max(1, Math.floor(equity.length / 400));
const id = 'xau-smc-' + new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
const strategy = {
  id, name: `SMC 딥러닝 스캘퍼 ${new Date().toISOString().slice(0, 10)}`, created: new Date().toISOString(), symbol: 'XAUUSD', timeframe: '1m',
  engineParams: DEFAULT_PARAMS, cost: DEFAULT_COST, costProfile: 'ecn', costFloor: COST_FLOOR, spreadModel: [0.40, 0.40, 0.40, 0.38, 0.38, 0.36, 0.33, 0.30, 0.30, 0.30, 0.30, 0.30, 0.30, 0.30, 0.30, 0.30, 0.30, 0.32, 0.34, 0.36, 0.45, 0.80, 0.90, 0.55],
  genome: prodRes.ev.best, strategy: { ...prodRes.S, cfgMask: Array.from(prodRes.S.cfgMask), cost: undefined },
  metrics: {
    walkForwardOOS: wf, walkForwardDefault: wfD, rulesOnly: wfB, walkForwardStandardCost: wfS, holdout: prodRes.st, holdoutRange: `${fmtD(prodRes.G.a)}..${fmtD(prodRes.G.b)}`,
    perGen: perGen.map((r) => ({ test: r.test, prod: r.prod, oos: r.oos, base: r.base, oosDefault: r.oosDefault, val: r.val })),
    bySetup, oosRange: `${perGen[0].test.slice(0, 10)}..${perGen[perGen.length - 2].test.slice(12)}`,
  },
  equityOOS: equity.filter((_, i) => i % step === 0 || i === equity.length - 1),
  model: modelJson,
};
fs.writeFileSync(path.join(STRAT_DIR, 'history', `${id}.json`), JSON.stringify(strategy));
if (!keepOld) {
  fs.writeFileSync(champPath, JSON.stringify(strategy));
  fs.mkdirSync(path.join(ROOT, 'scalper', 'webapp', 'strategies'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'scalper', 'webapp', 'strategies', 'champion.json'), JSON.stringify(strategy));
  console.log(`\nNEW CHAMPION saved: ${id}`);
} else console.log(`\nprevious champion kept; candidate archived as ${id}`);
fs.writeFileSync(path.join(STRAT_DIR, 'last_report.json'), JSON.stringify({ id, perGen, wf, wfD, wfB, holdout: prodRes.st, bySetup }, null, 1));
console.log('\n' + line('HOLDOUT ' + strategy.metrics.holdoutRange, prodRes.st));
