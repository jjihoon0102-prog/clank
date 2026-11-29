// Bar containers and binary codecs.
// XAU1 (research): 'XAU1' u32 n, i32 t[n], f32 o,h,l,c,v,sp [n]
// XAU2 (web, compact): 'XAU2' u32 n, i32 t0, i32 c0(cents), then per bar: u8 dt(min, 255=escape -> next i32), i16 o,h,l,c deltas vs prev close (cents), u16 vol*100
// Spread is not stored in XAU2: the app uses the hour-of-day spread model shipped with the strategy.

export function makeBars(n) {
  return { n, t: new Int32Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n), v: new Float64Array(n), sp: new Float64Array(n) };
}

export function sliceBars(B, a, b) {
  const n = b - a, R = makeBars(n);
  for (const k of ['t', 'o', 'h', 'l', 'c', 'v', 'sp']) R[k].set(B[k].subarray(a, b));
  return R;
}

export function decodeXAU1(buf) {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'XAU1') throw new Error('not XAU1');
  const n = dv.getUint32(4, true);
  const B = makeBars(n);
  let off = 8;
  B.t.set(new Int32Array(buf.slice(off, off + 4 * n))); off += 4 * n;
  for (const k of ['o', 'h', 'l', 'c', 'v', 'sp']) { B[k].set(new Float32Array(buf.slice(off, off + 4 * n))); off += 4 * n; }
  for (const k of ['o', 'h', 'l', 'c']) { const a = B[k]; for (let i = 0; i < n; i++) a[i] = Math.round(a[i] * 1000) / 1000; }
  return B;
}

export function encodeXAU2(B) {
  const n = B.n;
  const parts = [];
  const head = new DataView(new ArrayBuffer(16));
  head.setUint8(0, 88); head.setUint8(1, 65); head.setUint8(2, 85); head.setUint8(3, 50);
  head.setUint32(4, n, true); head.setInt32(8, B.t[0], true); head.setInt32(12, Math.round(B.c[0] * 100), true);
  parts.push(new Uint8Array(head.buffer));
  const body = new DataView(new ArrayBuffer(n * 15 + 16));
  let off = 0, pt = B.t[0], pc = Math.round(B.c[0] * 100);
  const clamp16 = (x) => Math.max(-32768, Math.min(32767, x));
  for (let i = 0; i < n; i++) {
    const dt = B.t[i] - pt;
    if (i > 0 && dt >= 1 && dt < 255) body.setUint8(off++, dt);
    else if (i === 0) body.setUint8(off++, 0);
    else { body.setUint8(off++, 255); body.setInt32(off, dt, true); off += 4; }
    pt = B.t[i];
    const o = Math.round(B.o[i] * 100), h = Math.round(B.h[i] * 100), l = Math.round(B.l[i] * 100), c = Math.round(B.c[i] * 100);
    body.setInt16(off, clamp16(o - pc), true); body.setInt16(off + 2, clamp16(h - pc), true);
    body.setInt16(off + 4, clamp16(l - pc), true); body.setInt16(off + 6, clamp16(c - pc), true); off += 8;
    body.setUint16(off, Math.min(65535, Math.round((B.v[i] || 0) * 100)), true); off += 2;
    pc = pc + clamp16(c - pc);
  }
  parts.push(new Uint8Array(body.buffer, 0, off));
  const out = new Uint8Array(parts[0].length + parts[1].length);
  out.set(parts[0], 0); out.set(parts[1], parts[0].length);
  return out;
}

export function decodeXAU2(buf, spreadModel) {
  const dv = new DataView(buf);
  const n = dv.getUint32(4, true);
  const B = makeBars(n);
  let t = dv.getInt32(8, true), pc = dv.getInt32(12, true), off = 16;
  for (let i = 0; i < n; i++) {
    let dt = dv.getUint8(off++);
    if (dt === 255) { dt = dv.getInt32(off, true); off += 4; }
    t += dt;
    B.t[i] = t;
    const o = pc + dv.getInt16(off, true), h = pc + dv.getInt16(off + 2, true), l = pc + dv.getInt16(off + 4, true), c = pc + dv.getInt16(off + 6, true);
    off += 8;
    B.o[i] = o / 100; B.h[i] = h / 100; B.l[i] = l / 100; B.c[i] = c / 100;
    B.v[i] = dv.getUint16(off, true) / 100; off += 2;
    pc = c;
  }
  applySpreadModel(B, spreadModel);
  return B;
}

/** Spread model ($): base table per UTC hour, scaled with the gold price level (same as research/import_github_csv.py). */
export function spreadAt(spreadModel, tmin, price) {
  const hr = Math.floor((tmin % 1440) / 60);
  const base = spreadModel ? spreadModel[hr] : 0.3;
  return Math.fround(Math.fround(base) * Math.fround(Math.min(1.4, Math.max(0.6, price / 2600))));
}
export function applySpreadModel(B, spreadModel, from = 0) {
  for (let i = from; i < B.n; i++) B.sp[i] = spreadAt(spreadModel, B.t[i], B.c[i]);
}

/** Append/merge bars (sorted by t, later source wins on equal t). */
export function mergeBars(A, Bn) {
  if (!A || A.n === 0) return Bn;
  if (!Bn || Bn.n === 0) return A;
  const first = Bn.t[0];
  let cut = A.n;
  while (cut > 0 && A.t[cut - 1] >= first) cut--;
  const n = cut + Bn.n, R = makeBars(n);
  for (const k of ['t', 'o', 'h', 'l', 'c', 'v', 'sp']) { R[k].set(A[k].subarray(0, cut), 0); R[k].set(Bn[k], cut); }
  return R;
}
