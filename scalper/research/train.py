"""Deep learning on XAUUSD trade records with walk-forward "generations" (self-improvement loop).

Every candidate (a detected SMC setup: sweep / FVG / OB / breakout / trendline / CHoCH / S-R ...) carries
  * engineered market-structure features (NF)
  * the raw chart movement before it: 64 x 1m bars and 48 x 5m bars (ATR-normalised, direction-mirrored)
  * the realised R of all K exit configs (SL size x R:R x break-even/trailing management) = trade records.
The network learns expected R and win probability for every exit config.

Walk-forward: generation g trains on everything before its validation window (warm-started from
generation g-1), validation = 3 months before the test half-year, test = the next half-year (never seen).
Trades the previous generation would have taken and lost get extra weight (learning from its mistakes).
Usage: python train.py [--quick]
"""
import json
import math
import os
import sys
import time
import base64

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

torch.set_num_threads(4)
torch.manual_seed(7)
np.random.seed(7)
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
DS = os.path.join(ROOT, "data", "ds")
WF = os.path.join(ROOT, "data", "wf")
os.makedirs(WF, exist_ok=True)
QUICK = "--quick" in sys.argv

meta = json.load(open(os.path.join(DS, "meta.json")))
K, NF, NB = meta["K"], meta["NF"], meta["bars"]
SQ = meta["seq"]


def load_bars():
    raw = np.fromfile(os.path.join(ROOT, "data", "xauusd_m1.bin"), dtype=np.uint8)
    n = int(np.frombuffer(raw[4:8], "<u4")[0])
    assert n == NB
    t = np.frombuffer(raw[8:8 + 4 * n], "<i4")
    arr = {}
    off = 8 + 4 * n
    for k in ("o", "h", "l", "c", "v", "sp"):
        arr[k] = np.frombuffer(raw[off:off + 4 * n], "<f4").astype(np.float64)
        off += 4 * n
    for k in ("o", "h", "l", "c"):
        arr[k] = np.floor(arr[k] * 1000 + 0.5) / 1000  # same rounding as the JS loader
    arr["t"] = t
    return arr


B = load_bars()
aux = np.fromfile(os.path.join(DS, "bars_aux.bin"), "<f4")
ATR, VOLE = aux[:NB].astype(np.float64), aux[NB:].astype(np.float64)
cands = np.fromfile(os.path.join(DS, "cands.bin"), "<i4").reshape(-1, 4)
CI, CD = cands[:, 0].astype(np.int64), cands[:, 1].astype(np.int64)
FEAT = np.fromfile(os.path.join(DS, "feat.bin"), "<f4").reshape(-1, NF)
LAB = np.fromfile(os.path.join(DS, "labels.bin"), "<f4").reshape(-1, K)
CT = B["t"][CI].astype(np.int64)
N = len(CI)
print(f"candidates {N}, features {NF}, configs {K}")


def build_seq(idx, d):
    """numpy port of engine/features.js fillSeq (verified against JS output below)."""
    o, h, l, c, v = B["o"], B["h"], B["l"], B["c"], B["v"]
    ref = c[idx][:, None]
    a = np.maximum(ATR[idx], 1e-6)[:, None]
    ve = np.maximum(VOLE[idx], 1e-9)[:, None]
    dd = d[:, None].astype(np.float64)
    L1 = SQ["SEQ1_L"]
    J = np.maximum(0, idx[:, None] - (L1 - 1) + np.arange(L1)[None, :])
    cc = dd * (c[J] - ref) / a
    hh = np.where(dd > 0, (h[J] - ref) / a, -(l[J] - ref) / a)
    ll = np.where(dd > 0, (l[J] - ref) / a, -(h[J] - ref) / a)
    body = np.clip(dd * (c[J] - o[J]) / a, -10, 10)
    vol = np.log(0.1 + np.minimum(v[J] / ve, 8))
    s1 = np.stack([np.clip(cc, -25, 25), np.clip(hh, -25, 25), np.clip(ll, -25, 25), body, vol], 1)
    L5 = SQ["SEQ5_L"]
    E = idx[:, None] - 5 * (L5 - 1 - np.arange(L5)[None, :])
    S = E - 4
    Jw = np.maximum(0, S[:, :, None] + np.arange(5)[None, None, :])
    bh, bl = h[Jw].max(2), l[Jw].min(2)
    bo, bc = o[np.maximum(0, S)], c[np.maximum(0, E)]
    cc = dd * (bc - ref) / a
    hh = np.where(dd > 0, (bh - ref) / a, -(bl - ref) / a)
    ll = np.where(dd > 0, (bl - ref) / a, -(bh - ref) / a)
    s5 = np.stack([np.clip(cc, -60, 60), np.clip(hh, -60, 60), np.clip(ll, -60, 60), np.clip(dd * (bc - bo) / a, -20, 20)], 1)
    return s1.astype(np.float32), s5.astype(np.float32)


# ---- parity check vs JS engine ----
par = np.fromfile(os.path.join(DS, "seq_parity.bin"), "<f4").reshape(len(meta["parityIdx"]), -1)
pi = np.array(meta["parityIdx"])
p1, p5 = build_seq(CI[pi], CD[pi])
mine = np.concatenate([p1.reshape(len(pi), -1), p5.reshape(len(pi), -1)], 1)
err = np.abs(mine - par).max()
print(f"sequence parity vs JS: max abs diff {err:.2e}")
assert err < 2e-3, "python sequence builder diverges from JS engine"

# ---- precompute all sequences (float16 cache) ----
cache = os.path.join(DS, "seq_cache.npz")
if os.path.exists(cache) and os.path.getmtime(cache) > os.path.getmtime(os.path.join(DS, "cands.bin")):
    z = np.load(cache)
    S1, S5 = z["s1"], z["s5"]
else:
    t0 = time.time()
    S1 = np.empty((N, SQ["SEQ1_C"], SQ["SEQ1_L"]), np.float16)
    S5 = np.empty((N, SQ["SEQ5_C"], SQ["SEQ5_L"]), np.float16)
    for s in range(0, N, 20000):
        a1, a5 = build_seq(CI[s:s + 20000], CD[s:s + 20000])
        S1[s:s + 20000], S5[s:s + 20000] = a1, a5
    np.savez(cache, s1=S1, s5=S5)
    print(f"sequences built in {time.time()-t0:.0f}s")


class Net(nn.Module):
    def __init__(self, mean, std):
        super().__init__()
        self.register_buffer("mean", torch.tensor(mean))
        self.register_buffer("std", torch.tensor(std))
        self.c1a = nn.Conv1d(5, 16, 5); self.c1b = nn.Conv1d(16, 24, 5, stride=2); self.c1c = nn.Conv1d(24, 32, 3, stride=2)
        self.c5a = nn.Conv1d(4, 12, 5); self.c5b = nn.Conv1d(12, 16, 3, stride=2)
        self.fs = nn.Linear(NF, 64)
        self.fc1 = nn.Linear(64 + 32 + 64, 96); self.fc2 = nn.Linear(96, 48)
        self.headR = nn.Linear(48, K); self.headP = nn.Linear(48, K)
        self.drop = nn.Dropout(0.15)

    def forward(self, f, x1, x5):
        a = F.relu(self.c1a(x1)); a = F.relu(self.c1b(a)); a = F.relu(self.c1c(a))
        a = torch.cat([a.mean(2), a.amax(2)], 1)
        b = F.relu(self.c5a(x5)); b = F.relu(self.c5b(b))
        b = torch.cat([b.mean(2), b.amax(2)], 1)
        z = ((f - self.mean) / self.std).clamp(-5, 5)
        z = F.relu(self.fs(z))
        h = self.drop(F.relu(self.fc1(torch.cat([a, b, z], 1))))
        e = F.relu(self.fc2(h))
        return self.headR(e), self.headP(e)


def export(net, path, extra):
    def b64(t):
        return base64.b64encode(t.detach().cpu().numpy().astype("<f4").tobytes()).decode()
    layers = {}
    for name, stride in (("c1a", 1), ("c1b", 2), ("c1c", 2), ("c5a", 1), ("c5b", 2)):
        m = getattr(net, name)
        layers[name] = {"w": b64(m.weight), "b": b64(m.bias), "shape": list(m.weight.shape), "stride": stride}
    for name in ("fs", "fc1", "fc2", "headR", "headP"):
        m = getattr(net, name)
        layers[name] = {"w": b64(m.weight), "b": b64(m.bias), "shape": list(m.weight.shape)}
    j = {"arch": "smc-cnn-v1", "K": K, "NF": NF, "featMean": net.mean.tolist(), "featStd": net.std.tolist(), "layers": layers, **extra}
    json.dump(j, open(path, "w"))


def predict(net, sel):
    net.eval()
    outR, outP = [], []
    with torch.no_grad():
        for s in range(0, len(sel), 8192):
            ix = sel[s:s + 8192]
            r, p = net(torch.from_numpy(FEAT[ix]), torch.from_numpy(S1[ix].astype(np.float32)), torch.from_numpy(S5[ix].astype(np.float32)))
            outR.append(r.numpy()); outP.append(torch.sigmoid(p).numpy())
    return np.concatenate(outR), np.concatenate(outP)


def topk_quality(predR, sel):
    """avg realised R of the best-predicted config among the top 2% most confident candidates"""
    best = predR.argmax(1)
    score = predR.max(1)
    q = np.quantile(score, 0.98)
    m = score >= q
    real = LAB[sel[m], best[m]]
    return float(np.nanmean(real)), int(m.sum())


def train_epochs(net, opt, tr_idx, weights, epochs, bs=1024, max_samples=None, val_idx=None):
    yR = np.nan_to_num(LAB, nan=0.0).clip(-2, 4)
    mask_all = ~np.isnan(LAB)
    best_state, best_score = None, -1e9
    for ep in range(epochs):
        net.train()
        t0 = time.time()
        if max_samples and len(tr_idx) > max_samples:
            pr = weights / weights.sum()
            order = np.random.choice(tr_idx, size=max_samples, replace=False, p=pr)
            wts = np.ones(len(order), np.float32)
        else:
            perm = np.random.permutation(len(tr_idx))
            order, wts = tr_idx[perm], weights[perm]
        tot, nb = 0.0, 0
        for s in range(0, len(order), bs):
            ix = order[s:s + bs]
            f = torch.from_numpy(FEAT[ix]); x1 = torch.from_numpy(S1[ix].astype(np.float32)); x5 = torch.from_numpy(S5[ix].astype(np.float32))
            y = torch.from_numpy(yR[ix]); m = torch.from_numpy(mask_all[ix].astype(np.float32))
            w = torch.from_numpy(wts[s:s + bs]).unsqueeze(1)
            pr, pp = net(f, x1, x5)
            lr_ = F.huber_loss(pr, y, reduction="none", delta=1.0)
            lp_ = F.binary_cross_entropy_with_logits(pp, (y > 0).float(), reduction="none")
            loss = (((lr_ + 0.3 * lp_) * m * w).sum()) / (m * w).sum().clamp(min=1)
            opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(net.parameters(), 2.0); opt.step()
            tot += loss.item(); nb += 1
        msg = f"    epoch {ep+1}/{epochs} loss {tot/max(nb,1):.4f} ({time.time()-t0:.0f}s, {len(order)} samples)"
        if val_idx is not None and len(val_idx):
            pr, _ = predict(net, val_idx)
            q, n = topk_quality(pr, val_idx)
            msg += f" | val top2% realised avgR {q:+.3f} (n={n})"
            if q > best_score:
                best_score, best_state = q, {k: v.clone() for k, v in net.state_dict().items()}
        print(msg, flush=True)
    if best_state is not None:
        net.load_state_dict(best_state)
    return best_score


def save_gen(path, sel, nval, pr, pp, a, b, va0, prod):
    """binary for the JS evolution stage: i32 header [n, nval, K, a, b, va0, prod], i32 sel[n], f32 predR[n*K], f32 predP[n*K]"""
    with open(path, "wb") as f:
        f.write(np.array([len(sel), nval, K, a, b, va0, int(prod)], "<i4").tobytes())
        f.write(np.asarray(sel, "<i4").tobytes())
        f.write(np.asarray(pr, "<f4").tobytes())
        f.write(np.asarray(pp, "<f4").tobytes())


def ts(y, m=1, d=1):
    import datetime as dt
    return int(dt.datetime(y, m, d, tzinfo=dt.timezone.utc).timestamp()) // 60


def main():
    end = int(CT.max()) + 1
    tests = []
    for y in range(2020, 2027):
        for h in (1, 7):
            a = ts(y, h)
            b = ts(y, h + 6) if h == 1 else ts(y + 1, 1)
            if a < end:
                tests.append((a, min(b, end)))
    if QUICK:
        tests = tests[-3:]
    # production generation: train to 2026-09-01, holdout 2026-09-01 .. end
    tests.append((ts(2026, 9, 1), end, "prod"))
    tr0 = (CT < tests[0][0] - 92 * 1440)
    mean = FEAT[tr0].mean(0); std = FEAT[tr0].std(0) + 1e-3
    net = Net(mean.astype(np.float32), std.astype(np.float32))
    opt = torch.optim.AdamW(net.parameters(), lr=2e-3, weight_decay=1e-4)
    hard = np.zeros(N, np.float32)
    log = []
    for g, tw in enumerate(tests):
        a, b = tw[0], tw[1]
        prod = len(tw) > 2
        va0 = a - 92 * 1440
        tr = np.where(CT < va0)[0]
        va = np.where((CT >= va0) & (CT < a))[0]
        te = np.where((CT >= a) & (CT < b))[0]
        age_years = (va0 - CT[tr]) / 525600.0
        w = (0.5 ** (age_years / 2.0)).astype(np.float32) * (1 + hard[tr])
        print(f"gen {g+1}/{len(tests)} {'PROD ' if prod else ''}train<{time.strftime('%Y-%m-%d', time.gmtime(va0*60))} "
              f"val {len(va)} test {time.strftime('%Y-%m-%d', time.gmtime(a*60))}..{time.strftime('%Y-%m-%d', time.gmtime(b*60))} ({len(te)})", flush=True)
        for pg in opt.param_groups:
            pg["lr"] = 2e-3 if g == 0 else 7e-4
        epochs = (4 if not QUICK else 2) if g == 0 else 2
        vscore = train_epochs(net, opt, tr, w, epochs, max_samples=None if g == 0 else 300000, val_idx=va)
        sel = np.concatenate([va, te])
        pr, pp = predict(net, sel)
        save_gen(os.path.join(WF, f"gen{g+1:02d}.bin"), sel, len(va), pr, pp, a, b, va0, prod)
        tq, tn = topk_quality(pr[len(va):], te) if len(te) else (float("nan"), 0)
        print(f"  -> OOS test top2% realised avgR {tq:+.3f} (n={tn})", flush=True)
        log.append({"gen": g + 1, "prod": prod, "trainEnd": va0, "testFrom": a, "testTo": b, "valTop2": vscore, "testTop2": tq, "nTest": int(len(te))})
        # learn from mistakes: candidates this generation would have traded (top 5% confidence) and lost
        if len(te):
            prt = pr[len(va):]
            sc = prt.max(1); q = np.quantile(sc, 0.95)
            k = prt.argmax(1)
            lost = (sc >= q) & (LAB[te, k] < 0)
            hard[te[lost]] = 1.0
        export(net, os.path.join(WF, f"model_gen{g+1:02d}.json"), {"gen": g + 1, "trainEnd": int(va0)})
        json.dump(log, open(os.path.join(WF, "train_log.json"), "w"), indent=1)
    print("done")


if __name__ == "__main__":
    main()
