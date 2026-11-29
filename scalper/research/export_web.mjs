// Export the iPhone app bundle: recent real XAUUSD 1m bars (compact XAU2) + precomputed chart embeddings
// of the champion's feature extractor, so on-device backtests and learning rounds run in about a second.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeXAU1, decodeXAU2, encodeXAU2, sliceBars } from '../webapp/engine/data.js';
import { analyze } from '../webapp/engine/features.js';
import { SMCNet, backboneId } from '../webapp/engine/model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEB = path.join(ROOT, 'scalper', 'webapp');
const FROM = Date.UTC(2026, 1, 20) / 60000; // 2026-02-20 (first ~1000 bars are indicator warm-up)

const buf = fs.readFileSync(path.join(ROOT, 'data', 'xauusd_m1.bin'));
const all = decodeXAU1(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
let a = 0; while (all.t[a] < FROM) a++;
const B0 = sliceBars(all, a, all.n);
const bin = encodeXAU2(B0);
const file = `xauusd_m1_${new Date(B0.t[0] * 60000).toISOString().slice(0, 10)}_${new Date(B0.t[B0.n - 1] * 60000).toISOString().slice(0, 10)}.xau2`;
fs.mkdirSync(path.join(WEB, 'data'), { recursive: true });
for (const f of fs.readdirSync(path.join(WEB, 'data'))) if (f.endsWith('.xau2') || f.endsWith('.emb')) fs.unlinkSync(path.join(WEB, 'data', f));
fs.writeFileSync(path.join(WEB, 'data', file), bin);

const champ = JSON.parse(fs.readFileSync(path.join(WEB, 'strategies', 'champion.json')));
const B = decodeXAU2(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength), champ.spreadModel);
let maxDiff = 0; for (let i = 0; i < B.n; i += 97) maxDiff = Math.max(maxDiff, Math.abs(B.c[i] - B0.c[i]));
const A = analyze(B, champ.engineParams);
const net = new SMCNet(champ.model);
const t0 = Date.now();
const { emb, pred } = net.predictAll(B, A, A.cands, A.feat);
const E = champ.model.layers.fc2.shape[0], n = A.cands.length;
const scale = new Array(E).fill(1e-6);
for (let q = 0; q < n; q++) for (let j = 0; j < E; j++) scale[j] = Math.max(scale[j], emb[q * E + j]);
const u8 = new Uint8Array(n * E);
for (let q = 0; q < n; q++) for (let j = 0; j < E; j++) u8[q * E + j] = Math.round((emb[q * E + j] / scale[j]) * 255);
const deq = new Float32Array(n * E);
for (let q = 0; q < n; q++) for (let j = 0; j < E; j++) deq[q * E + j] = (u8[q * E + j] / 255) * scale[j];
const back = net.headsFromEmb(deq, n);
let qd = 0; for (let x = 0; x < pred.length; x++) qd = Math.max(qd, Math.abs(back.pred[x] - pred[x]));
const bb = backboneId(champ.model);
const embFile = `emb_${bb}.emb`;
fs.writeFileSync(path.join(WEB, 'data', embFile), u8);
const info = {
  file, bars: B.n, from: B.t[0], to: B.t[B.n - 1], source: 'OANDA XAUUSD 1m (public archive) + Dukascopy XAUUSD 1m', spreadModel: champ.spreadModel, engineParams: champ.engineParams,
  emb: { file: embFile, nCand: n, dim: E, scale, backbone: bb, strategyId: champ.id },
  modelTrainEnd: champ.model.trainEnd, holdoutFrom: Date.UTC(2026, 8, 1) / 60000, created: new Date().toISOString(),
};
fs.writeFileSync(path.join(WEB, 'data', 'info.json'), JSON.stringify(info));
console.log(`bars ${B.n} (${file}, ${(bin.length / 1e6).toFixed(2)} MB, max price diff after compaction ${maxDiff.toFixed(4)})`);
console.log(`candidates ${n}, embeddings ${(u8.length / 1e6).toFixed(2)} MB in ${(Date.now() - t0) / 1000}s, quantisation max pred diff ${qd.toExponential(2)}`);
