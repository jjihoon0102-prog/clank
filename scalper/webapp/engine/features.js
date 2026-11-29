// XAUUSD 1m market-structure engine (shared by Node research pipeline and the iPhone web app).
// One causal pass over the bars: every value at bar i uses only bars <= i.
// Detects: swing highs/lows, market structure (BOS / CHoCH), S/R zones (multi-touch levels),
// trendlines, range breakouts + retests, liquidity sweeps (swing / session / equal-highs-lows),
// fair value gaps (FVG) and order blocks (OB). Emits trade candidates with a feature vector.

export const SETUPS = [
  'SWEEP_SWING',   // 0 liquidity sweep of a swing high/low, close back inside
  'SWEEP_SESSION', // 1 sweep of previous-day / Asian-session high or low
  'SWEEP_EQ',      // 2 sweep of equal highs / lows (resting liquidity pool, S/R sweep)
  'FVG',           // 3 first retest of a fair value gap in its direction
  'OB',            // 4 first retest of an order block
  'BREAKOUT',      // 5 momentum close out of a compressed range
  'BRK_RETEST',    // 6 retest of a broken range level that holds
  'TL_BREAK',      // 7 close through a trendline
  'TL_BOUNCE',     // 8 rejection from a trendline (trend continuation)
  'CHOCH',         // 9 change of character (structure flip)
  'SR_BOUNCE',     // 10 rejection at a multi-touch support/resistance zone
];
export const SETUP_KO = ['스윙 유동성 스윕', '세션 고/저 스윕', '이퀄 하이/로우 스윕(SR 스윕)', 'FVG 리테스트', '오더블록 리테스트',
  '박스권 돌파', '돌파 후 리테스트', '추세선 돌파', '추세선 반등', 'CHoCH(구조 전환)', '지지/저항 반등'];

export const FEATURES = [
  ...SETUPS.map((s) => 'f_' + s),
  'hour_sin', 'hour_cos', 'dow', 'sess_asia', 'sess_london', 'sess_ny', 'sess_overlap',
  'atr_bps', 'atr_ratio', 'spread_atr',
  'ema20_d', 'ema50_d', 'ema200_d', 'ema960_d',
  'slope20', 'slope60', 'slope240', 'slope960',
  'rsi', 'trend', 'bos_age', 'bos_dir',
  'opp_swing', 'sup_swing', 'opp_major', 'sup_major',
  'opp_pd', 'sup_pd', 'opp_asia', 'sup_asia',
  'sweep_depth', 'wick_with', 'wick_against', 'body', 'range',
  'r1', 'r2', 'r3', 'r4', 'r5', 'r15', 'r60', 'r240',
  'box_w', 'box_pos', 'day_pos', 'vol_ratio',
  'fvg_sup_n', 'fvg_sup_d', 'fvg_opp_d', 'ob_sup_d', 'ob_opp_d', 'tl_sup_d', 'tl_opp_d',
  'round10', 'stop_dist', 'n_setups',
];
export const NF = FEATURES.length;
export const SEQ1_C = 5, SEQ1_L = 64, SEQ5_C = 4, SEQ5_L = 48;

export const DEFAULT_PARAMS = {
  atrLen: 14, swingL: 4, majorL: 12, levelLook: 600, sweepConfirm: 3, minSweep: 0.1, minLevelAge: 10,
  eqTol: 0.15, srTol: 0.15, fvgMin: 0.4, fvgBody: 1.0, fvgExpire: 360, obExpire: 720, dispMult: 1.5,
  boxLen: 30, boxMaxW: 4.0, brkBody: 0.5, retestWin: 20, tlMinGap: 15, tlTouch: 0.15, tlBreak: 0.15,
  warmup: 1000, dedupe: 5,
};

const clip = (x, a) => (x > a ? a : x < -a ? -a : x);

/**
 * bars: {n, t:Int32Array(unix minutes), o,h,l,c,v,sp: Float64Array|Float32Array}
 * returns {atr, ema..., cands:[{i,d,flags,stopRef,sweep}], feat: Float32Array(nCand*NF)}
 * opts.from: only emit candidates with i >= from (state is still built from bar 0)
 */
export function analyze(bars, P = DEFAULT_PARAMS, opts = {}) {
  const { n, t, o, h, l, c, v } = bars;
  const sp = bars.sp;
  const from = opts.from ?? 0;
  const atr = new Float64Array(n), atrSlow = new Float64Array(n);
  const e20 = new Float64Array(n), e50 = new Float64Array(n), e60 = new Float64Array(n);
  const e200 = new Float64Array(n), e240 = new Float64Array(n), e960 = new Float64Array(n);
  const rsi = new Float64Array(n), volE = new Float64Array(n);
  const a20 = 2 / 21, a50 = 2 / 51, a60 = 2 / 61, a200 = 2 / 201, a240 = 2 / 241, a960 = 2 / 961, aS = 2 / 481, aV = 2 / 61;
  let ag = 0, al = 0, atrRaw = 0, atrSlowRaw = 0;
  const kATR = P.atrScale || 1; // live feeds with smaller 1m ranges are calibrated to the training data

  // ---- structure state ----
  const levels = []; // {p, dir(+1 high/-1 low), idx, major, touches, kind(0 swing,1 session), state(0 open,1 breached,2 done), bIdx, ext}
  let lastSH = null, prevSH = null, lastSL = null, prevSL = null;
  let lastMajSH = null, lastMajSL = null;
  let shBroken = true, slBroken = true;
  let trend = 0, bosIdx = -1, bosDir = 0;
  const fvgs = []; // {top, bot, d, idx, touched}
  const obs = [];  // {top, bot, d, idx, touched}
  const brks = []; // {lvl, d, idx, used}
  let tlDown = null, tlUp = null; // {j, p, slope, lastSig}
  // sessions (trading day starts 22:00 UTC)
  let curDay = -1, dayH = -Infinity, dayL = Infinity, pdh = NaN, pdl = NaN, asH = -Infinity, asL = Infinity, asiaDone = false;
  const cands = [];
  const featList = [];
  let lastCandI = [-1e9, -1e9], lastCandFlags = [0, 0];

  for (let i = 0; i < n; i++) {
    const hi = h[i], lo = l[i], cl = c[i], op = o[i];
    // ---- indicators ----
    const pc = i > 0 ? c[i - 1] : op;
    const tr = Math.max(hi - lo, Math.abs(hi - pc), Math.abs(lo - pc));
    if (i === 0) { atrRaw = Math.max(tr, 1e-6); atrSlowRaw = atrRaw; e20[i] = e50[i] = e60[i] = e200[i] = e240[i] = e960[i] = cl; volE[i] = v[i] || 1; }
    else {
      atrRaw = (atrRaw * (P.atrLen - 1) + tr) / P.atrLen;
      atrSlowRaw = atrSlowRaw + aS * (tr - atrSlowRaw);
      e20[i] = e20[i - 1] + a20 * (cl - e20[i - 1]);
      e50[i] = e50[i - 1] + a50 * (cl - e50[i - 1]);
      e60[i] = e60[i - 1] + a60 * (cl - e60[i - 1]);
      e200[i] = e200[i - 1] + a200 * (cl - e200[i - 1]);
      e240[i] = e240[i - 1] + a240 * (cl - e240[i - 1]);
      e960[i] = e960[i - 1] + a960 * (cl - e960[i - 1]);
      volE[i] = volE[i - 1] + aV * ((v[i] || 0) - volE[i - 1]);
      const ch = cl - pc;
      ag = (ag * 13 + (ch > 0 ? ch : 0)) / 14;
      al = (al * 13 + (ch < 0 ? -ch : 0)) / 14;
    }
    atr[i] = atrRaw * kATR; atrSlow[i] = atrSlowRaw * kATR;
    rsi[i] = al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al);
    const A = Math.max(atr[i], 1e-6);

    // ---- sessions / trading day ----
    const tm = t[i] + 120; // shift so trading day starts at 22:00 UTC
    const day = Math.floor(tm / 1440), mod = tm % 1440; // mod < 480 -> Asian session (22:00-06:00 UTC)
    if (day !== curDay) {
      if (curDay >= 0 && dayH > -Infinity) {
        pdh = dayH; pdl = dayL;
        levels.push({ p: pdh, dir: 1, idx: i, major: true, touches: 1, kind: 1, state: 0, bIdx: 0, ext: 0 });
        levels.push({ p: pdl, dir: -1, idx: i, major: true, touches: 1, kind: 1, state: 0, bIdx: 0, ext: 0 });
      }
      curDay = day; dayH = -Infinity; dayL = Infinity; asH = -Infinity; asL = Infinity; asiaDone = false;
    }
    if (mod < 480) { if (hi > asH) asH = hi; if (lo < asL) asL = lo; }
    else if (!asiaDone && asH > -Infinity) {
      asiaDone = true;
      levels.push({ p: asH, dir: 1, idx: i, major: true, touches: 1, kind: 1, state: 0, bIdx: 0, ext: 0 });
      levels.push({ p: asL, dir: -1, idx: i, major: true, touches: 1, kind: 1, state: 0, bIdx: 0, ext: 0 });
    }

    // ---- setup flags for this bar ----
    let fL = 0, fS = 0, stopL = -Infinity, stopS = Infinity, sweepL = 0, sweepS = 0;
    const addL = (bit, stop) => { fL |= 1 << bit; if (stop < cl - 0.2 * A && stop > stopL) stopL = stop; };
    const addS = (bit, stop) => { fS |= 1 << bit; if (stop > cl + 0.2 * A && stop < stopS) stopS = stop; };

    // ---- swing detection (confirmed at i for pivot j = i - L) ----
    const detectSwing = (L, major) => {
      const j = i - L;
      if (j < L) return;
      let isH = true, isL = true;
      const hj = h[j], lj = l[j];
      for (let k = j - L; k <= i; k++) {
        if (k === j) continue;
        if (k < j ? h[k] >= hj : h[k] > hj) isH = false;
        if (k < j ? l[k] <= lj : l[k] < lj) isL = false;
        if (!isH && !isL) break;
      }
      if (isH) onSwing(1, hj, j, major);
      if (isL) onSwing(-1, lj, j, major);
    };
    const onSwing = (dir, p, j, major) => {
      // equal highs/lows: merge into an existing open level nearby
      let merged = false;
      for (let k = levels.length - 1; k >= 0; k--) {
        const L = levels[k];
        if (L.dir === dir && L.state === 0 && L.kind === 0 && Math.abs(L.p - p) <= P.eqTol * A && j - L.idx > 3) {
          L.touches++; L.p = dir > 0 ? Math.max(L.p, p) : Math.min(L.p, p); L.major = L.major || major; merged = true; break;
        }
      }
      if (!merged) levels.push({ p, dir, idx: j, major, touches: 1, kind: 0, state: 0, bIdx: 0, ext: 0 });
      if (major) { if (dir > 0) lastMajSH = { p, j }; else lastMajSL = { p, j }; return; }
      if (dir > 0) {
        // descending trendline from the previous swing high
        if (lastSH && j - lastSH.j >= P.tlMinGap && p < lastSH.p) {
          tlDown = { j, p, slope: (p - lastSH.p) / (j - lastSH.j), lastSig: -1e9, below: true };
        }
        prevSH = lastSH; lastSH = { p, j }; shBroken = false;
      } else {
        if (lastSL && j - lastSL.j >= P.tlMinGap && p > lastSL.p) {
          tlUp = { j, p, slope: (p - lastSL.p) / (j - lastSL.j), lastSig: -1e9, above: true };
        }
        prevSL = lastSL; lastSL = { p, j }; slBroken = false;
      }
      if (lastSH && prevSH && lastSL && prevSL) {
        if (lastSH.p > prevSH.p && lastSL.p > prevSL.p) trend = 1;
        else if (lastSH.p < prevSH.p && lastSL.p < prevSL.p) trend = -1;
      }
    };
    detectSwing(P.swingL, false);
    detectSwing(P.majorL, true);

    // ---- market structure breaks: BOS / CHoCH -> order blocks ----
    if (lastSH && !shBroken && cl > lastSH.p) {
      shBroken = true;
      if (trend <= 0) addL(9, lastSL ? lastSL.p : lo - A);
      bosDir = 1; bosIdx = i; const wasTrend = trend; trend = 1;
      // order block: last bearish candle before the impulse start (lowest low since lastSL)
      let s = i, mn = Infinity;
      const back = Math.max(1, lastSL ? lastSL.j - 2 : i - 40, i - 60);
      for (let k = i; k >= back; k--) if (l[k] < mn) { mn = l[k]; s = k; }
      for (let k = s; k >= Math.max(1, s - 10); k--) {
        if (c[k] < o[k]) { if (cl - l[k] >= P.dispMult * A) obs.push({ top: h[k], bot: l[k], d: 1, idx: i, touched: false }); break; }
      }
      void wasTrend;
    }
    if (lastSL && !slBroken && cl < lastSL.p) {
      slBroken = true;
      if (trend >= 0) addS(9, lastSH ? lastSH.p : hi + A);
      bosDir = -1; bosIdx = i; trend = -1;
      let s = i, mx = -Infinity;
      const back = Math.max(1, lastSH ? lastSH.j - 2 : i - 40, i - 60);
      for (let k = i; k >= back; k--) if (h[k] > mx) { mx = h[k]; s = k; }
      for (let k = s; k >= Math.max(1, s - 10); k--) {
        if (c[k] > o[k]) { if (h[k] - cl >= P.dispMult * A) obs.push({ top: h[k], bot: l[k], d: -1, idx: i, touched: false }); break; }
      }
    }

    // ---- liquidity sweeps & S/R bounces on open levels ----
    for (let k = 0; k < levels.length; k++) {
      const L = levels[k];
      if (L.state === 2) continue;
      if (i - L.idx > P.levelLook) { L.state = 2; continue; }
      if (i - L.idx < (L.kind === 1 ? 1 : P.minLevelAge)) continue;
      if (L.dir > 0) {
        if (L.state === 0) {
          if (hi > L.p + P.minSweep * A) { L.state = 1; L.bIdx = i; L.ext = hi; }
          else if ((L.touches >= 2 || L.major) && hi >= L.p - P.srTol * A && cl < op && cl < L.p - 0.1 * A && (hi - Math.max(op, cl)) >= 0.4 * (hi - lo)) {
            addS(10, L.p + 0.1 * A);
          }
        }
        if (L.state === 1) {
          if (hi > L.ext) L.ext = hi;
          if (cl < L.p) {
            const bit = L.kind === 1 ? 1 : L.touches >= 2 ? 2 : 0;
            addS(bit, L.ext); sweepS = Math.max(sweepS, (L.ext - L.p) / A); L.state = 2;
          } else if (i - L.bIdx >= P.sweepConfirm) L.state = 2;
        }
      } else {
        if (L.state === 0) {
          if (lo < L.p - P.minSweep * A) { L.state = 1; L.bIdx = i; L.ext = lo; }
          else if ((L.touches >= 2 || L.major) && lo <= L.p + P.srTol * A && cl > op && cl > L.p + 0.1 * A && (Math.min(op, cl) - lo) >= 0.4 * (hi - lo)) {
            addL(10, L.p - 0.1 * A);
          }
        }
        if (L.state === 1) {
          if (lo < L.ext) L.ext = lo;
          if (cl > L.p) {
            const bit = L.kind === 1 ? 1 : L.touches >= 2 ? 2 : 0;
            addL(bit, L.ext); sweepL = Math.max(sweepL, (L.p - L.ext) / A); L.state = 2;
          } else if (i - L.bIdx >= P.sweepConfirm) L.state = 2;
        }
      }
    }
    if (levels.length > 300) { let w = 0; for (let k = 0; k < levels.length; k++) if (levels[k].state !== 2) levels[w++] = levels[k]; levels.length = w; }

    // ---- fair value gaps ----
    for (let k = fvgs.length - 1; k >= 0; k--) {
      const F = fvgs[k];
      if (i - F.idx > P.fvgExpire || (F.d > 0 ? cl < F.bot : cl > F.top)) { fvgs.splice(k, 1); continue; }
      if (F.touched || i <= F.idx) continue;
      if (F.d > 0 && lo <= F.top && cl > F.bot) { F.touched = true; addL(3, F.bot); }
      else if (F.d < 0 && hi >= F.bot && cl < F.top) { F.touched = true; addS(3, F.top); }
    }
    if (i >= 2) {
      if (lo > h[i - 2] && lo - h[i - 2] >= P.fvgMin * A && c[i - 1] - o[i - 1] >= P.fvgBody * A) fvgs.push({ top: lo, bot: h[i - 2], d: 1, idx: i, touched: false });
      if (hi < l[i - 2] && l[i - 2] - hi >= P.fvgMin * A && o[i - 1] - c[i - 1] >= P.fvgBody * A) fvgs.push({ top: l[i - 2], bot: hi, d: -1, idx: i, touched: false });
      if (fvgs.length > 24) fvgs.shift();
    }

    // ---- order block retests ----
    for (let k = obs.length - 1; k >= 0; k--) {
      const B = obs[k];
      if (i - B.idx > P.obExpire || (B.d > 0 ? cl < B.bot : cl > B.top)) { obs.splice(k, 1); continue; }
      if (B.touched || i <= B.idx + 1) continue;
      if (B.d > 0 && lo <= B.top && cl > B.bot) { B.touched = true; addL(4, B.bot); }
      else if (B.d < 0 && hi >= B.bot && cl < B.top) { B.touched = true; addS(4, B.top); }
    }
    if (obs.length > 16) obs.shift();

    // ---- range breakout & retest ----
    let bh = -Infinity, bl = Infinity;
    if (i > P.boxLen) {
      for (let k = i - P.boxLen; k < i; k++) { if (h[k] > bh) bh = h[k]; if (l[k] < bl) bl = l[k]; }
      const w = (bh - bl) / A;
      if (w <= P.boxMaxW) {
        if (cl > bh + 0.05 * A && cl - op >= P.brkBody * A) { addL(5, (bh + bl) / 2); brks.push({ lvl: bh, d: 1, idx: i, used: false }); }
        if (cl < bl - 0.05 * A && op - cl >= P.brkBody * A) { addS(5, (bh + bl) / 2); brks.push({ lvl: bl, d: -1, idx: i, used: false }); }
      }
    }
    for (let k = brks.length - 1; k >= 0; k--) {
      const B = brks[k];
      if (i - B.idx > P.retestWin || B.used) { brks.splice(k, 1); continue; }
      if (i <= B.idx + 1) continue;
      if (B.d > 0) {
        if (cl < B.lvl - 0.3 * A) { B.used = true; continue; }
        if (lo <= B.lvl + 0.15 * A && cl > B.lvl) { B.used = true; addL(6, Math.min(lo, B.lvl - 0.3 * A)); }
      } else {
        if (cl > B.lvl + 0.3 * A) { B.used = true; continue; }
        if (hi >= B.lvl - 0.15 * A && cl < B.lvl) { B.used = true; addS(6, Math.max(hi, B.lvl + 0.3 * A)); }
      }
    }

    // ---- trendlines ----
    let tlDownV = NaN, tlUpV = NaN;
    if (tlDown) {
      const lv = tlDown.p + tlDown.slope * (i - tlDown.j);
      tlDownV = lv;
      if (i - tlDown.j > 400) tlDown = null;
      else if (cl > lv + P.tlBreak * A) { if (i - tlDown.j > 2) addL(7, lastSL ? Math.min(lastSL.p, lo) : lo - A); tlDown = null; }
      else if (i - tlDown.j >= 3 && i - tlDown.lastSig > 10 && hi >= lv - P.tlTouch * A && hi <= lv + P.minSweep * 2 * A && cl < op && cl < lv - 0.1 * A) {
        tlDown.lastSig = i; addS(8, Math.max(hi, lv) + 0.2 * A);
      }
    }
    if (tlUp) {
      const lv = tlUp.p + tlUp.slope * (i - tlUp.j);
      tlUpV = lv;
      if (i - tlUp.j > 400) tlUp = null;
      else if (cl < lv - P.tlBreak * A) { if (i - tlUp.j > 2) addS(7, lastSH ? Math.max(lastSH.p, hi) : hi + A); tlUp = null; }
      else if (i - tlUp.j >= 3 && i - tlUp.lastSig > 10 && lo <= lv + P.tlTouch * A && lo >= lv - P.minSweep * 2 * A && cl > op && cl > lv + 0.1 * A) {
        tlUp.lastSig = i; addL(8, Math.min(lo, lv) - 0.2 * A);
      }
    }

    if (hi > dayH) dayH = hi;
    if (lo < dayL) dayL = lo;

    // ---- emit candidates ----
    if (i < from || i < P.warmup || i >= n - 1 && !opts.live) continue;
    for (let side = 0; side < 2; side++) {
      const d = side === 0 ? 1 : -1;
      const flags = d > 0 ? fL : fS;
      if (!flags) continue;
      if (i - lastCandI[side] <= P.dedupe && (flags & ~lastCandFlags[side]) === 0) continue; // same setups repeating
      lastCandI[side] = i; lastCandFlags[side] = flags;
      let stop = d > 0 ? stopL : stopS;
      if (!isFinite(stop)) stop = cl - d * 1.5 * A;
      const f = new Float32Array(NF);
      let q = 0;
      let ns = 0;
      for (let b = 0; b < SETUPS.length; b++) { const on = (flags >> b) & 1; f[q++] = on; ns += on; }
      const hr = (t[i] % 1440) / 60;
      f[q++] = Math.sin((2 * Math.PI * hr) / 24); f[q++] = Math.cos((2 * Math.PI * hr) / 24);
      f[q++] = (((Math.floor(t[i] / 1440) + 4) % 7) - 3) / 3;
      const uh = Math.floor(hr);
      f[q++] = uh >= 22 || uh < 6 ? 1 : 0; f[q++] = uh >= 6 && uh < 12 ? 1 : 0; f[q++] = uh >= 12 && uh < 21 ? 1 : 0; f[q++] = uh >= 12 && uh < 16 ? 1 : 0;
      f[q++] = (A / cl) * 1e4; f[q++] = A / Math.max(atrSlow[i], 1e-6); f[q++] = sp ? sp[i] / A : 0;
      f[q++] = clip((d * (cl - e20[i])) / A, 20); f[q++] = clip((d * (cl - e50[i])) / A, 30); f[q++] = clip((d * (cl - e200[i])) / A, 50); f[q++] = clip((d * (cl - e960[i])) / A, 80);
      f[q++] = clip((d * (e20[i] - e20[i - 5])) / A, 10); f[q++] = clip((d * (e60[i] - e60[i - 20])) / A, 20);
      f[q++] = clip((d * (e240[i] - e240[i - 60])) / A, 30); f[q++] = clip((d * (e960[i] - e960[i - 240])) / A, 40);
      f[q++] = (d * (rsi[i] - 50)) / 50; f[q++] = d * trend; f[q++] = bosIdx >= 0 ? Math.log1p(i - bosIdx) / 5 : 2; f[q++] = d * bosDir;
      // nearest open levels in trade direction (target liquidity) and behind (support)
      let oppMin = 20, supMin = 20, oppMaj = 30, supMaj = 30;
      for (let k = 0; k < levels.length; k++) {
        const L = levels[k];
        if (L.state === 2 || L.kind !== 0) continue;
        const dist = (d * (L.p - cl)) / A; // >0: level lies ahead in trade direction
        if (L.dir === d && dist > 0) { if (dist < oppMin) oppMin = dist; if (L.major && dist < oppMaj) oppMaj = dist; }
        if (L.dir === -d && dist < 0) { if (-dist < supMin) supMin = -dist; if (L.major && -dist < supMaj) supMaj = -dist; }
      }
      f[q++] = oppMin; f[q++] = supMin; f[q++] = oppMaj; f[q++] = supMaj;
      const lvlD = (x) => (isFinite(x) ? clip((d * (x - cl)) / A, 40) : 0);
      f[q++] = d > 0 ? lvlD(pdh) : lvlD(pdl); f[q++] = d > 0 ? -lvlD(pdl) : -lvlD(pdh);
      f[q++] = asiaDone ? (d > 0 ? lvlD(asH) : lvlD(asL)) : 0; f[q++] = asiaDone ? (d > 0 ? -lvlD(asL) : -lvlD(asH)) : 0;
      f[q++] = d > 0 ? sweepL : sweepS;
      const rg = Math.max(hi - lo, 1e-6);
      const lw = (Math.min(op, cl) - lo) / rg, uw = (hi - Math.max(op, cl)) / rg;
      f[q++] = d > 0 ? lw : uw; f[q++] = d > 0 ? uw : lw;
      f[q++] = clip((d * (cl - op)) / A, 10); f[q++] = clip(rg / A, 10);
      for (let k = 0; k < 5; k++) f[q++] = clip((d * (c[i - k] - c[i - k - 1])) / A, 10);
      f[q++] = clip((d * (cl - c[i - 15])) / A, 20); f[q++] = clip((d * (cl - c[i - 60])) / A, 30); f[q++] = clip((d * (cl - c[i - 240])) / A, 50);
      const bw = isFinite(bh) ? (bh - bl) / A : 0;
      f[q++] = clip(bw, 30);
      f[q++] = bw > 0 ? clip(d > 0 ? (cl - bl) / (bh - bl) : (bh - cl) / (bh - bl), 3) : 0.5;
      const dr = Math.max(dayH, hi) - Math.min(dayL, lo);
      f[q++] = dr > 0 ? (d > 0 ? (cl - Math.min(dayL, lo)) / dr : (Math.max(dayH, hi) - cl) / dr) : 0.5;
      f[q++] = clip((v[i] || 0) / Math.max(volE[i], 1e-9), 6);
      let fsn = 0, fsd = 10, fod = 10;
      for (const F of fvgs) {
        if (F.d === d) { const dd = (d * (cl - (d > 0 ? F.top : F.bot))) / A; if (dd >= -0.5 && dd < 3) fsn++; if (dd >= -0.5 && dd < fsd) fsd = dd; }
        else { const dd = (d * ((d > 0 ? F.bot : F.top) - cl)) / A; if (dd >= 0 && dd < fod) fod = dd; }
      }
      f[q++] = fsn; f[q++] = fsd; f[q++] = fod;
      let osd = 10, ood = 10;
      for (const B of obs) {
        if (B.d === d) { const dd = (d * (cl - (d > 0 ? B.top : B.bot))) / A; if (dd >= -1 && dd < osd) osd = dd; }
        else { const dd = (d * ((d > 0 ? B.bot : B.top) - cl)) / A; if (dd >= 0 && dd < ood) ood = dd; }
      }
      f[q++] = osd; f[q++] = ood;
      const supTL = d > 0 ? tlUpV : tlDownV, oppTL = d > 0 ? tlDownV : tlUpV;
      f[q++] = isFinite(supTL) ? clip((d * (cl - supTL)) / A, 10) : 10;
      f[q++] = isFinite(oppTL) ? clip((d * (oppTL - cl)) / A, 10) : 10;
      const r10 = Math.round(cl / 10) * 10;
      f[q++] = clip((d * (r10 - cl)) / A, 10);
      f[q++] = clip((d * (cl - stop)) / A, 10);
      f[q++] = ns;
      featList.push(f);
      cands.push({ i, d, flags, stopRef: stop });
    }
  }
  const feat = new Float32Array(cands.length * NF);
  for (let k = 0; k < featList.length; k++) feat.set(featList[k], k * NF);
  return { atr, atrSlow, e20, e50, e200, e960, rsi, volE, cands, feat, state: { levels, fvgs, obs, tlDown, tlUp, trend, pdh, pdl, asH, asL, asiaDone } };
}

/** Sequence tensors (channels-first) for the CNN, direction-normalised (shorts are mirrored). */
export function fillSeq(bars, A, i, d, s1, s5) {
  const { o, h, l, c, v } = bars;
  const ref = c[i], a = Math.max(A.atr[i], 1e-6), ve = Math.max(A.volE[i], 1e-9);
  const L1 = SEQ1_L;
  for (let p = 0; p < L1; p++) {
    const j = Math.max(0, i - (L1 - 1) + p);
    const cc = (d * (c[j] - ref)) / a;
    const hh = d > 0 ? (h[j] - ref) / a : -(l[j] - ref) / a;
    const ll = d > 0 ? (l[j] - ref) / a : -(h[j] - ref) / a;
    s1[0 * L1 + p] = clip(cc, 25); s1[1 * L1 + p] = clip(hh, 25); s1[2 * L1 + p] = clip(ll, 25);
    s1[3 * L1 + p] = clip((d * (c[j] - o[j])) / a, 10);
    s1[4 * L1 + p] = Math.log(0.1 + Math.min((v[j] || 0) / ve, 8));
  }
  const L5 = SEQ5_L;
  for (let p = 0; p < L5; p++) {
    const end = i - 5 * (L5 - 1 - p), start = end - 4;
    let bo = 0, bc = 0, bh = -Infinity, bl = Infinity;
    for (let j = Math.max(0, start); j <= Math.max(0, end); j++) { if (h[j] > bh) bh = h[j]; if (l[j] < bl) bl = l[j]; }
    bo = o[Math.max(0, start)]; bc = c[Math.max(0, end)];
    const cc = (d * (bc - ref)) / a;
    const hh = d > 0 ? (bh - ref) / a : -(bl - ref) / a;
    const ll = d > 0 ? (bl - ref) / a : -(bh - ref) / a;
    s5[0 * L5 + p] = clip(cc, 60); s5[1 * L5 + p] = clip(hh, 60); s5[2 * L5 + p] = clip(ll, 60);
    s5[3 * L5 + p] = clip((d * (bc - bo)) / a, 20);
  }
}
