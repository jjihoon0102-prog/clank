// Build the learning dataset from real XAUUSD 1m bars:
//  1. run the market-structure engine over all history -> trade candidates + SMC feature vectors
//  2. simulate every candidate under every exit config (SL mode x R:R x management) -> trade-record labels
// Output: data/ds/{meta.json,cands.bin,feat.bin,labels.bin,bars_aux.bin}
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeXAU1 } from '../webapp/engine/data.js';
import { analyze, DEFAULT_PARAMS, NF, FEATURES, SETUPS, fillSeq, SEQ1_C, SEQ1_L, SEQ5_C, SEQ5_L } from '../webapp/engine/features.js';
import { labelAll, K, CONFIGS, cfgLabel, DEFAULT_COST } from '../webapp/engine/sim.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'data', 'ds');
fs.mkdirSync(OUT, { recursive: true });

const t0 = Date.now();
const buf = fs.readFileSync(path.join(ROOT, 'data', 'xauusd_m1.bin'));
const bars = decodeXAU1(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
console.log(`bars ${bars.n} loaded in ${(Date.now() - t0) / 1000}s`);

let t1 = Date.now();
const A = analyze(bars, DEFAULT_PARAMS);
const cands = A.cands;
console.log(`analyze: ${cands.length} candidates in ${(Date.now() - t1) / 1000}s`);

t1 = Date.now();
const labels = labelAll(bars, A, cands, DEFAULT_COST);
console.log(`labels: ${cands.length} x ${K} configs simulated in ${(Date.now() - t1) / 1000}s`);

// ---- write ----
const nC = cands.length;
const cb = Buffer.alloc(nC * 16);
for (let k = 0; k < nC; k++) {
  const c = cands[k];
  cb.writeInt32LE(c.i, k * 16); cb.writeInt32LE(c.d, k * 16 + 4); cb.writeInt32LE(c.flags, k * 16 + 8); cb.writeFloatLE(c.stopRef, k * 16 + 12);
}
fs.writeFileSync(path.join(OUT, 'cands.bin'), cb);
fs.writeFileSync(path.join(OUT, 'feat.bin'), Buffer.from(A.feat.buffer));
fs.writeFileSync(path.join(OUT, 'labels.bin'), Buffer.from(labels.buffer));
const aux = new Float32Array(bars.n * 2);
aux.set(Float32Array.from(A.atr), 0); aux.set(Float32Array.from(A.volE), bars.n);
fs.writeFileSync(path.join(OUT, 'bars_aux.bin'), Buffer.from(aux.buffer));

// parity sample of sequence tensors (python re-implements fillSeq; checked against this)
const S = 64, s1 = new Float32Array(SEQ1_C * SEQ1_L), s5 = new Float32Array(SEQ5_C * SEQ5_L);
const par = new Float32Array(S * (s1.length + s5.length));
const parIdx = [];
for (let q = 0; q < S; q++) {
  const ci = Math.floor(((q + 0.5) / S) * nC);
  parIdx.push(ci);
  fillSeq(bars, A, cands[ci].i, cands[ci].d, s1, s5);
  par.set(s1, q * (s1.length + s5.length)); par.set(s5, q * (s1.length + s5.length) + s1.length);
}
fs.writeFileSync(path.join(OUT, 'seq_parity.bin'), Buffer.from(par.buffer));

// ---- summary: setup frequency and raw edge per setup (reference config) ----
const ref = CONFIGS.findIndex((c) => c.sl === 2.5 && c.rr === 1.5 && c.m === 0);
const per = SETUPS.map(() => ({ n: 0, sum: 0, win: 0 }));
for (let k = 0; k < nC; k++) {
  const r = labels[k * K + ref];
  if (!(r === r)) continue;
  for (let b = 0; b < SETUPS.length; b++) if ((cands[k].flags >> b) & 1) { per[b].n++; per[b].sum += r; if (r > 0) per[b].win++; }
}
const years = {};
for (const c of cands) { const y = new Date(bars.t[c.i] * 60000).getUTCFullYear(); years[y] = (years[y] || 0) + 1; }
const meta = {
  created: new Date().toISOString(), bars: bars.n, from: bars.t[0], to: bars.t[bars.n - 1], nCand: nC, NF, K,
  features: FEATURES, setups: SETUPS, configs: CONFIGS.map((c, k) => ({ ...c, label: cfgLabel(k) })), params: DEFAULT_PARAMS, cost: DEFAULT_COST,
  seq: { SEQ1_C, SEQ1_L, SEQ5_C, SEQ5_L }, parityIdx: parIdx, candsPerYear: years,
  setupStats: SETUPS.map((s, b) => ({ setup: s, n: per[b].n, avgR: per[b].sum / Math.max(1, per[b].n), winRate: per[b].win / Math.max(1, per[b].n) })),
};
fs.writeFileSync(path.join(OUT, 'meta.json'), JSON.stringify(meta, null, 1));
console.log('candidates per year', years);
console.log(`raw edge per setup at reference config [${cfgLabel(ref)}] (before any learning):`);
for (const s of meta.setupStats) console.log(`  ${s.setup.padEnd(14)} n=${String(s.n).padStart(7)}  win=${(s.winRate * 100).toFixed(1)}%  avgR=${s.avgR.toFixed(3)}`);
console.log(`done in ${(Date.now() - t0) / 1000}s`);
