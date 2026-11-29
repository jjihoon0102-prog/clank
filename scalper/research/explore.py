"""Quick look at raw (pre-learning) edge in the trade-record dataset."""
import json, os, sys
import numpy as np
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
DS = os.path.join(ROOT, "data", "ds")
meta = json.load(open(os.path.join(DS, "meta.json")))
K, NF = meta["K"], meta["NF"]
cands = np.fromfile(os.path.join(DS, "cands.bin"), dtype="<i4").reshape(-1, 4)
lab = np.fromfile(os.path.join(DS, "labels.bin"), dtype="<f4").reshape(-1, K)
t = np.fromfile(os.path.join(ROOT, "data", "xauusd_m1.bin"), dtype="<i4", count=meta["bars"], offset=8)
ct = t[cands[:, 0]]
yr = 1970 + (ct / 525949.2).astype(int)
names = [c["label"] for c in meta["configs"]]
print("mean R per config, by year (top 6 configs over 2024+):")
recent = yr >= 2024
m = np.nanmean(lab[recent], 0)
top = np.argsort(-m)[:6]
for k in top:
    print(f"  {names[k]:28s} all={np.nanmean(lab[:,k]):+.3f}  2024+={m[k]:+.3f}  win={np.nanmean(lab[recent,k]>0):.2f}  " +
          " ".join(f"{y}:{np.nanmean(lab[yr==y,k]):+.2f}" for y in range(2015, 2027)))
print("best config per setup (2024+):")
for b, s in enumerate(meta["setups"]):
    sel = recent & ((cands[:, 2] >> b) & 1).astype(bool)
    mm = np.nanmean(lab[sel], 0); k = int(np.nanargmax(mm))
    print(f"  {s:14s} n={sel.sum():6d} best={names[k]:28s} avgR={mm[k]:+.3f} win={np.nanmean(lab[sel,k]>0):.2f}")
