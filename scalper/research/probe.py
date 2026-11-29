"""Probe: train once on 2020-2023 (modern regime), test 2024-2026. Measures raw ranking power of the deep model."""
import sys, numpy as np, torch
sys.argv = ["train.py"]
import train as T
ts = T.ts
tr = np.where((T.CT >= ts(2020)) & (T.CT < ts(2023, 10)))[0]
va = np.where((T.CT >= ts(2023, 10)) & (T.CT < ts(2024)))[0]
te = np.where(T.CT >= ts(2024))[0]
mean = T.FEAT[tr].mean(0); std = T.FEAT[tr].std(0) + 1e-3
net = T.Net(mean.astype(np.float32), std.astype(np.float32))
opt = torch.optim.AdamW(net.parameters(), lr=1e-3, weight_decay=3e-4)
T.train_epochs(net, opt, tr, np.ones(len(tr), np.float32), int(sys.argv[1]) if len(sys.argv) > 1 else 6, val_idx=va)
pr, pp = T.predict(net, te)
best = pr.argmax(1); sc = pr.max(1); real = T.LAB[te, best]
yr = 1970 + (T.CT[te] / 525949.2).astype(int)
for q in (0.9, 0.98, 0.995):
    m = sc >= np.quantile(sc, q)
    print(f"top {100*(1-q):.1f}%: avgR {np.nanmean(real[m]):+.3f} win {np.nanmean(real[m]>0):.2f} n={m.sum()} | by year " +
          " ".join(f"{y}:{np.nanmean(real[m & (yr==y)]):+.3f}" for y in (2024, 2025, 2026)))
k = [i for i, x in enumerate(T.meta["configs"]) if x["sl"] == 2.5 and x["rr"] == 1.0 and x["m"] == 0][0]
from sklearn.metrics import roc_auc_score
y = T.LAB[te, k]; m = ~np.isnan(y)
print("AUC win (SL2.5 1:1 fixed): %.4f" % roc_auc_score(y[m] > 0, pp[m, k]))
