"""Merge the public daily XAUUSD 1m CSV archives (2015 -> 2026-11) into data/xauusd_m1.npz + .bin.

Sources (public GitHub mirrors of Hugging Face datasets):
  parshant65-lang/Gold-XAUUSD-1m-2015-2019-Historical-Data   (HF ZombitX64/xauusd-gold-price-historical-data-2004-2025)
  parshant65-lang/Gold-XAUUSD-1m-2020-2025-Historical-Data   (same source to 2025-09, then HF bunqi/OANDA_XAUUSD_Gold)

Timezone fix: despite the 'datetime_utc' column, files up to 2025-09 are stamped in MT4 server time
(New York + 7h, daily break 00:00-01:00). They are converted to real UTC. OANDA files are already UTC.
After the merge the daily maintenance break sits at 21:00-22:00 UTC (US summer) / 22:00-23:00 UTC (winter).
Dukascopy days in data/cache/BID newer than the archive are appended.
"""
import datetime as dt
import glob
import lzma
import os
import sys

import numpy as np
import pandas as pd

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SRC = ["/home/user/parshant65-lang/gold-2015-2019", "/home/user/parshant65-lang/gold-xauusd-1m-2020-2025-historical-data"]


def server_to_utc_minutes(t_server_min):
    """server time = America/New_York wall clock + 7h  ->  UTC minutes."""
    naive = pd.to_datetime((t_server_min - 7 * 60) * 60, unit="s")
    ny = naive.tz_localize("America/New_York", ambiguous=True, nonexistent="shift_forward")
    epoch = pd.Timestamp("1970-01-01", tz="UTC")
    return ((ny.tz_convert("UTC") - epoch) // pd.Timedelta(minutes=1)).to_numpy().astype(np.int64)


def load_archive():
    frames = []
    stats = {"server": 0, "utc": 0}
    for root in SRC:
        for f in sorted(glob.glob(os.path.join(root, "XAUUSD", "1m", "*", "*", "*.csv"))):
            df = pd.read_csv(f, usecols=["timestamp", "open", "high", "low", "close", "volume"])
            if df.empty:
                continue
            t = (df["timestamp"].to_numpy() // 60000).astype(np.int64)
            mod = t % 1440
            sunday_utc = len(t) < 200 and mod[0] >= 21 * 60
            has_midnight = np.any(mod < 60)
            if has_midnight or sunday_utc:
                stats["utc"] += 1
            else:
                t = server_to_utc_minutes(t)
                stats["server"] += 1
            df["t"] = t
            frames.append(df)
    print("files:", stats)
    df = pd.concat(frames, ignore_index=True)
    return df.drop_duplicates("t", keep="last").sort_values("t").reset_index(drop=True)


def load_dukascopy(after_t):
    rows = []
    bid_dir = os.path.join(ROOT, "data", "cache", "BID")
    if not os.path.isdir(bid_dir):
        return None
    for name in sorted(os.listdir(bid_dir)):
        raw = open(os.path.join(bid_dir, name), "rb").read()
        if not raw:
            continue
        day = dt.date.fromisoformat(name[:10])
        buf = lzma.decompress(raw)
        n = len(buf) // 24
        ints = np.frombuffer(buf[: n * 24], dtype=">i4").reshape(n, 6).astype(np.int64)
        vol = np.frombuffer(buf[: n * 24], dtype=">f4").reshape(n, 6)[:, 5]
        day0 = int(dt.datetime(day.year, day.month, day.day, tzinfo=dt.timezone.utc).timestamp()) // 60
        t = day0 + ints[:, 0] // 60
        o, c, l, h = (ints[:, i] / 1000.0 for i in (1, 2, 3, 4))
        keep = ~((vol <= 0) & (h == l)) & (t > after_t)
        if keep.any():
            rows.append(pd.DataFrame({"t": t[keep], "open": o[keep], "high": h[keep], "low": l[keep], "close": c[keep], "volume": vol[keep] * 100}))
    return pd.concat(rows, ignore_index=True) if rows else None


# spread model ($, by UTC hour): typical retail ECN XAUUSD spreads, wider in Asia and around the daily rollover
SPREAD_BY_HOUR = [0.40, 0.40, 0.40, 0.38, 0.38, 0.36, 0.33, 0.30, 0.30, 0.30, 0.30, 0.30,
                  0.30, 0.30, 0.30, 0.30, 0.30, 0.32, 0.34, 0.36, 0.45, 0.80, 0.90, 0.55]


def main():
    df = load_archive()
    last = int(df["t"].iloc[-1])
    dk = load_dukascopy(last)
    if dk is not None and len(dk):
        print("appending Dukascopy bars:", len(dk))
        df = pd.concat([df, dk], ignore_index=True).drop_duplicates("t", keep="last").sort_values("t").reset_index(drop=True)
    t = df["t"].to_numpy().astype(np.int64)
    hrs = (t % 1440) // 60
    spread = np.array(SPREAD_BY_HOUR, np.float32)[hrs]
    # price-level scaling: spreads were tighter in $ terms when gold was cheaper
    spread = spread * np.clip(df["close"].to_numpy() / 2600.0, 0.6, 1.4).astype(np.float32)
    out = os.path.join(ROOT, "data", "xauusd_m1.npz")
    np.savez_compressed(out, t=t, o=df.open.to_numpy(np.float32), h=df.high.to_numpy(np.float32), l=df.low.to_numpy(np.float32),
                        c=df.close.to_numpy(np.float32), v=df.volume.to_numpy(np.float32), spread=spread)
    print("bars", len(t), pd.to_datetime(t[0] * 60, unit="s"), "->", pd.to_datetime(t[-1] * 60, unit="s"))
    from download_dukascopy import write_bin
    write_bin(out, os.path.join(ROOT, "data", "xauusd_m1.bin"))


if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(__file__))
    main()
