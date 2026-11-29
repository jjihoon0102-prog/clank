// Deep model inference (same architecture as research/train.py) + on-device head fine-tuning.
// Inputs: 1m sequence (5x64), 5m sequence (4x48), engineered SMC features (NF).
// Outputs: expected R and win probability for each of K exit configs.
import { NF, SEQ1_C, SEQ1_L, SEQ5_C, SEQ5_L, fillSeq } from './features.js';

export function b64ToF32(s) {
  const bin = atob(s);
  const buf = new ArrayBuffer(bin.length);
  const u8 = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Float32Array(buf);
}
export function f32ToB64(f) {
  const u8 = new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}

function conv1d(x, C, L, W, b, O, Kk, S) {
  const Lo = Math.floor((L - Kk) / S) + 1;
  const y = new Float32Array(O * Lo);
  for (let oc = 0; oc < O; oc++) {
    const bo = b[oc];
    for (let p = 0; p < Lo; p++) {
      let s = bo;
      const st = p * S;
      for (let ic = 0; ic < C; ic++) {
        const wb = (oc * C + ic) * Kk, xb = ic * L + st;
        for (let k = 0; k < Kk; k++) s += W[wb + k] * x[xb + k];
      }
      y[oc * Lo + p] = s > 0 ? s : 0;
    }
  }
  return { y, Lo };
}
function dense(x, W, b, O, I, relu, out, off = 0) {
  for (let o = 0; o < O; o++) {
    let s = b[o];
    const wb = o * I;
    for (let i = 0; i < I; i++) s += W[wb + i] * x[i];
    out[off + o] = relu && s < 0 ? 0 : s;
  }
  return out;
}
function pool(y, C, L, out, off) {
  for (let c = 0; c < C; c++) {
    let s = 0, m = -Infinity;
    for (let p = 0; p < L; p++) { const v = y[c * L + p]; s += v; if (v > m) m = v; }
    out[off + c] = s / L; out[off + C + c] = m;
  }
}

export class SMCNet {
  constructor(json) {
    this.json = json;
    this.K = json.K;
    this.L = {};
    for (const [name, ly] of Object.entries(json.layers)) this.L[name] = { ...ly, W: b64ToF32(ly.w), B: b64ToF32(ly.b) };
    this.mean = Float32Array.from(json.featMean);
    this.std = Float32Array.from(json.featStd);
    this.s1 = new Float32Array(SEQ1_C * SEQ1_L);
    this.s5 = new Float32Array(SEQ5_C * SEQ5_L);
  }
  /** returns 48-d embedding (fc2 output) */
  embed(feat, s1, s5) {
    const L = this.L;
    let a = conv1d(s1, SEQ1_C, SEQ1_L, L.c1a.W, L.c1a.B, L.c1a.shape[0], L.c1a.shape[2], L.c1a.stride);
    let b = conv1d(a.y, L.c1a.shape[0], a.Lo, L.c1b.W, L.c1b.B, L.c1b.shape[0], L.c1b.shape[2], L.c1b.stride);
    let c = conv1d(b.y, L.c1b.shape[0], b.Lo, L.c1c.W, L.c1c.B, L.c1c.shape[0], L.c1c.shape[2], L.c1c.stride);
    const n1 = L.c1c.shape[0] * 2, n5 = L.c5b.shape[0] * 2, nf = L.fs.shape[0];
    const cat = new Float32Array(n1 + n5 + nf);
    pool(c.y, L.c1c.shape[0], c.Lo, cat, 0);
    a = conv1d(s5, SEQ5_C, SEQ5_L, L.c5a.W, L.c5a.B, L.c5a.shape[0], L.c5a.shape[2], L.c5a.stride);
    b = conv1d(a.y, L.c5a.shape[0], a.Lo, L.c5b.W, L.c5b.B, L.c5b.shape[0], L.c5b.shape[2], L.c5b.stride);
    pool(b.y, L.c5b.shape[0], b.Lo, cat, n1);
    const z = new Float32Array(NF);
    for (let k = 0; k < NF; k++) { let v = (feat[k] - this.mean[k]) / this.std[k]; z[k] = v > 5 ? 5 : v < -5 ? -5 : v; }
    dense(z, L.fs.W, L.fs.B, nf, NF, true, cat, n1 + n5);
    const h1 = dense(cat, L.fc1.W, L.fc1.B, L.fc1.shape[0], L.fc1.shape[1], true, new Float32Array(L.fc1.shape[0]));
    return dense(h1, L.fc2.W, L.fc2.B, L.fc2.shape[0], L.fc2.shape[1], true, new Float32Array(L.fc2.shape[0]));
  }
  heads(e, outR, outP, off = 0) {
    const L = this.L, K = this.K, E = L.fc2.shape[0];
    for (let k = 0; k < K; k++) {
      let sr = L.headR.B[k], sp = L.headP.B[k];
      for (let j = 0; j < E; j++) { sr += L.headR.W[k * E + j] * e[j]; sp += L.headP.W[k * E + j] * e[j]; }
      outR[off + k] = sr; outP[off + k] = 1 / (1 + Math.exp(-sp));
    }
  }
  /** Predict for all candidates. Returns {pred, prob, emb}. */
  predictAll(bars, A, cands, featArr, onProgress) {
    const n = cands.length, K = this.K, E = this.L.fc2.shape[0];
    const pred = new Float32Array(n * K), prob = new Float32Array(n * K), emb = new Float32Array(n * E);
    for (let ci = 0; ci < n; ci++) {
      const cd = cands[ci];
      fillSeq(bars, A, cd.i, cd.d, this.s1, this.s5);
      const e = this.embed(featArr.subarray(ci * NF, (ci + 1) * NF), this.s1, this.s5);
      emb.set(e, ci * E);
      this.heads(e, pred, prob, ci * K);
      if (onProgress && ci % 500 === 0) onProgress(ci / n);
    }
    return { pred, prob, emb };
  }
  headsFromEmb(emb, n) {
    const K = this.K, E = this.L.fc2.shape[0];
    const pred = new Float32Array(n * K), prob = new Float32Array(n * K);
    for (let ci = 0; ci < n; ci++) this.heads(emb.subarray(ci * E, (ci + 1) * E), pred, prob, ci * K);
    return { pred, prob };
  }
  /**
   * On-device learning: fine-tune the output heads on fresh trade records (embeddings + realised R of every exit config).
   * Adam, Huber loss for R, BCE for win, L2 pull toward the original weights (keeps long-term knowledge).
   */
  fineTune(emb, labels, n, { epochs = 6, lr = 0.002, l2 = 0.02, weights = null, onProgress } = {}) {
    const K = this.K, E = this.L.fc2.shape[0];
    const R = this.L.headR, Pp = this.L.headP;
    const W0r = Float32Array.from(R.W), W0p = Float32Array.from(Pp.W);
    const params = [R.W, R.B, Pp.W, Pp.B];
    const m = params.map((p) => new Float32Array(p.length)), v = params.map((p) => new Float32Array(p.length));
    const g = params.map((p) => new Float32Array(p.length));
    const b1 = 0.9, b2 = 0.999, bs = 64;
    let step = 0;
    const idx = Array.from({ length: n }, (_, i) => i);
    let lastLoss = 0;
    for (let ep = 0; ep < epochs; ep++) {
      for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
      let tot = 0, cnt = 0;
      for (let s = 0; s < n; s += bs) {
        for (const gg of g) gg.fill(0);
        const be = Math.min(n, s + bs);
        for (let q = s; q < be; q++) {
          const ci = idx[q], wgt = weights ? weights[ci] : 1;
          const e = emb.subarray(ci * E, (ci + 1) * E);
          for (let k = 0; k < K; k++) {
            const y = labels[ci * K + k];
            if (!(y === y)) continue; // NaN
            let sr = R.B[k], sp = Pp.B[k];
            for (let j = 0; j < E; j++) { sr += R.W[k * E + j] * e[j]; sp += Pp.W[k * E + j] * e[j]; }
            const diff = sr - y;
            const gr = (Math.abs(diff) <= 1 ? diff : Math.sign(diff)) * wgt;
            const pr = 1 / (1 + Math.exp(-sp));
            const gp = (pr - (y > 0 ? 1 : 0)) * 0.5 * wgt;
            tot += Math.abs(diff) <= 1 ? 0.5 * diff * diff : Math.abs(diff) - 0.5; cnt++;
            for (let j = 0; j < E; j++) { g[0][k * E + j] += gr * e[j]; g[2][k * E + j] += gp * e[j]; }
            g[1][k] += gr; g[3][k] += gp;
          }
        }
        const scale = 1 / ((be - s) * K);
        step++;
        for (let pi = 0; pi < 4; pi++) {
          const p = params[pi], gg = g[pi], mm = m[pi], vv = v[pi];
          const anchor = pi === 0 ? W0r : pi === 2 ? W0p : null;
          for (let j = 0; j < p.length; j++) {
            let gj = gg[j] * scale;
            if (anchor) gj += l2 * (p[j] - anchor[j]);
            mm[j] = b1 * mm[j] + (1 - b1) * gj; vv[j] = b2 * vv[j] + (1 - b2) * gj * gj;
            const mh = mm[j] / (1 - b1 ** step), vh = vv[j] / (1 - b2 ** step);
            p[j] -= (lr * mh) / (Math.sqrt(vh) + 1e-8);
          }
        }
      }
      lastLoss = cnt ? tot / cnt : 0;
      if (onProgress) onProgress((ep + 1) / epochs, lastLoss);
    }
    return lastLoss;
  }
  toJSON() {
    const j = structuredClone(this.json);
    for (const [name, ly] of Object.entries(this.L)) { j.layers[name].w = f32ToB64(ly.W); j.layers[name].b = f32ToB64(ly.B); }
    return j;
  }
}

/** Stable id of the shared feature extractor (conv + dense layers, not the heads). */
export function backboneId(model) {
  let h = 2166136261 >>> 0;
  for (const name of ['c1a', 'c1b', 'c1c', 'c5a', 'c5b', 'fs', 'fc1', 'fc2']) {
    const s = model.layers[name].w;
    for (let i = 0; i < s.length; i += 7) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  }
  return h.toString(16);
}
