"""Download real XAUUSD 1-minute candles from Dukascopy's public datafeed (polite, resumable).

* BID candles for every trading day (newest first, so the most relevant data lands first).
* ASK candles for a sample of days (2 per month) -> realistic spread model per year & hour.
* Raw .bi5 files are cached under data/cache/, so the script can be re-run to resume.

Build step (``--build``) merges everything into data/xauusd_m1.npz:
  t (int64 unix minute), o,h,l,c (float32 BID), v (float32 volume), spread (float32 modelled ASK-BID)

Usage:
  python download_dukascopy.py fetch 2016-01-01 2026-11-28
  python download_dukascopy.py build
"""
import datetime as dt
import lzma
import os
import sys
import time
import urllib.error
import urllib.request

import numpy as np

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
CACHE = os.path.join(ROOT, "data", "cache")
BASE = "https://datafeed.dukascopy.com/datafeed/XAUUSD/{y}/{m:02d}/{d:02d}/{side}_candles_min_1.bi5"

delay = 0.6  # seconds between requests, adapted on 429


def cache_path(day, side):
    return os.path.join(CACHE, side, f"{day.isoformat()}.bi5")


def fetch(day, side):
    """Return raw bytes (b'' for no data). Cached."""
    global delay
    p = cache_path(day, side)
    if os.path.exists(p):
        with open(p, "rb") as f:
            return f.read()
    url = BASE.format(y=day.year, m=day.month - 1, d=day.day, side=side)
    for attempt in range(12):
        try:
            time.sleep(delay)
            with urllib.request.urlopen(url, timeout=30) as r:
                raw = r.read()
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "wb") as f:
                f.write(raw)
            delay = max(0.35, delay * 0.97)
            return raw
        except urllib.error.HTTPError as e:
            if e.code == 404:
                os.makedirs(os.path.dirname(p), exist_ok=True)
                open(p, "wb").close()
                return b""
            if e.code == 429:
                delay = min(5.0, delay * 1.6)
                print(f"429 -> backoff, delay={delay:.2f}s", flush=True)
                time.sleep(45)
                continue
            time.sleep(5 * (attempt + 1))
        except Exception as e:  # connection reset while throttled
            print(f"err {type(e).__name__} {day} {side}; waiting", flush=True)
            delay = min(5.0, delay * 1.3)
            time.sleep(30 + 15 * attempt)
    raise RuntimeError(f"giving up on {url}")


def decode(raw, day):
    if not raw:
        return None
    buf = lzma.decompress(raw)
    n = len(buf) // 24
    if n == 0:
        return None
    ints = np.frombuffer(buf[: n * 24], dtype=">i4").reshape(n, 6).astype(np.int64)
    vol = np.frombuffer(buf[: n * 24], dtype=">f4").reshape(n, 6)[:, 5].astype(np.float32)
    day0 = int(dt.datetime(day.year, day.month, day.day, tzinfo=dt.timezone.utc).timestamp()) // 60
    t = day0 + ints[:, 0] // 60
    o, c, l, h = (ints[:, i] / 1000.0 for i in (1, 2, 3, 4))
    return t, o, h, l, c, vol


def trading_days(start, end):
    d = start
    out = []
    while d <= end:
        if d.weekday() != 5:  # Saturday closed
            out.append(d)
        d += dt.timedelta(days=1)
    return out


def cmd_fetch(start, end):
    days = trading_days(start, end)[::-1]  # newest first
    ask_days = [d for d in days if d.day in (2, 3, 16, 17) and d.weekday() < 5]
    jobs = []
    # interleave: all BID first (newest->oldest), sample ASK every 20 BID requests
    ai = 0
    for i, d in enumerate(days):
        jobs.append((d, "BID"))
        if i % 12 == 0 and ai < len(ask_days):
            jobs.append((ask_days[ai], "ASK"))
            ai += 1
    jobs += [(d, "ASK") for d in ask_days[ai:]]
    t0 = time.time()
    done = 0
    for d, side in jobs:
        fresh = not os.path.exists(cache_path(d, side))
        fetch(d, side)
        done += 1
        if fresh and done % 50 == 0:
            el = time.time() - t0
            print(f"{done}/{len(jobs)} {d} {side} elapsed {el/60:.1f}m delay {delay:.2f}", flush=True)
    print("fetch complete", flush=True)


def cmd_build():
    parts = []
    bid_dir = os.path.join(CACHE, "BID")
    for name in sorted(os.listdir(bid_dir)):
        day = dt.date.fromisoformat(name[:10])
        with open(os.path.join(bid_dir, name), "rb") as f:
            rec = decode(f.read(), day)
        if rec is None:
            continue
        t, o, h, l, c, v = rec
        keep = ~((v <= 0) & (h == l))
        parts.append(np.stack([t[keep].astype(np.float64), o[keep], h[keep], l[keep], c[keep], v[keep]], 1))
    arr = np.concatenate(parts)
    arr = arr[np.argsort(arr[:, 0], kind="stable")]
    t = arr[:, 0].astype(np.int64)
    uniq = np.concatenate([[True], np.diff(t) > 0])
    arr, t = arr[uniq], t[uniq]

    # spread model from ASK sample days: median(ASK close - BID close) by (year, hour)
    samples = {}
    ask_dir = os.path.join(CACHE, "ASK")
    for name in sorted(os.listdir(ask_dir)) if os.path.isdir(ask_dir) else []:
        day = dt.date.fromisoformat(name[:10])
        with open(os.path.join(ask_dir, name), "rb") as f:
            a = decode(f.read(), day)
        bp = os.path.join(bid_dir, name)
        if a is None or not os.path.exists(bp):
            continue
        with open(bp, "rb") as f:
            b = decode(f.read(), day)
        if b is None or len(b[0]) != len(a[0]):
            continue
        sp = a[4] - b[4]
        live = b[5] > 0
        hrs = (b[0] % 1440) // 60
        for hr in range(24):
            m = live & (hrs == hr) & (sp > 0)
            if m.sum() > 10:
                samples.setdefault((day.year, hr), []).append(np.median(sp[m]))
    years = sorted({k[0] for k in samples})
    table = {}
    for y in years:
        for hr in range(24):
            vals = samples.get((y, hr))
            table[(y, hr)] = float(np.median(vals)) if vals else np.nan
    hrs = (t % 1440) // 60
    fallback = np.nanmedian(list(table.values())) if table else 0.35
    # vectorised lookup table [year, hour]
    keyarr = np.full((2100, 24), np.nan)
    for (y, hr), val in table.items():
        keyarr[y, hr] = val
    # fill missing years with nearest year
    for hr in range(24):
        col = keyarr[:, hr]
        idx = np.where(~np.isnan(col))[0]
        if len(idx):
            for y in range(2000, 2100):
                if np.isnan(col[y]):
                    col[y] = col[idx[np.argmin(np.abs(idx - y))]]
    bounds = [(y, int(dt.datetime(y, 1, 1, tzinfo=dt.timezone.utc).timestamp()) // 60) for y in range(2000, 2100)]
    b_t = np.array([b[1] for b in bounds])
    yr_exact = np.array([b[0] for b in bounds])[np.searchsorted(b_t, t, side="right") - 1]
    spread = keyarr[yr_exact, hrs].astype(np.float32)
    spread = np.where(np.isnan(spread), fallback, spread).astype(np.float32)
    out = os.path.join(ROOT, "data", "xauusd_m1.npz")
    np.savez_compressed(out, t=t, o=arr[:, 1].astype(np.float32), h=arr[:, 2].astype(np.float32),
                        l=arr[:, 3].astype(np.float32), c=arr[:, 4].astype(np.float32),
                        v=arr[:, 5].astype(np.float32), spread=spread)
    print(f"built {out}: {len(t)} bars from {dt.datetime.fromtimestamp(int(t[0])*60, dt.timezone.utc)} "
          f"to {dt.datetime.fromtimestamp(int(t[-1])*60, dt.timezone.utc)}")
    for y in years:
        print(y, "median spread by hour:", " ".join(f"{table[(y, h)]:.2f}" if not np.isnan(table[(y, h)]) else "-" for h in range(24)))




def write_bin(npz_path, bin_path):
    """XAU1 binary used by the Node engine: 'XAU1', uint32 n, int32 t[n], float32 o,h,l,c,v,sp [n] (little-endian)."""
    z = np.load(npz_path)
    n = len(z["t"])
    with open(bin_path, "wb") as f:
        f.write(b"XAU1")
        f.write(np.uint32(n).tobytes())
        f.write(z["t"].astype("<i4").tobytes())
        for k in ("o", "h", "l", "c", "v", "spread"):
            f.write(z[k].astype("<f4").tobytes())
    print("wrote", bin_path, n)


if __name__ == "__main__":
    if sys.argv[1] == "fetch":
        cmd_fetch(dt.date.fromisoformat(sys.argv[2]), dt.date.fromisoformat(sys.argv[3]))
    else:
        cmd_build()
        write_bin(os.path.join(ROOT, "data", "xauusd_m1.npz"), os.path.join(ROOT, "data", "xauusd_m1.bin"))
