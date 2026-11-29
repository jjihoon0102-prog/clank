// Gold Scalper AI — iPhone web app controller.
import { makeBars, spreadAt } from './engine/data.js';
import { SMCNet, backboneId } from './engine/model.js';
import { evaluateLatest, LivePosition, marketStatus } from './engine/live.js';
import { COST_PROFILES, cfgLabel } from './engine/sim.js';
import { makeFeed, spotPrice, SOURCES } from './feeds.js';
import { store } from './store.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const f2 = (x) => (x == null || !isFinite(x) ? '—' : (+x).toFixed(2));
const pct = (x, d = 1) => (x == null || !isFinite(x) ? '—' : (x * 100).toFixed(d) + '%');
const sgn = (x, d = 2) => (x == null || !isFinite(x) ? '—' : (x >= 0 ? '+' : '') + (+x).toFixed(d));
const fmtT = (tm) => new Date(tm * 60000).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const fmtD = (tm) => new Date(tm * 60000).toLocaleDateString('ko-KR', { year: '2-digit', month: 'numeric', day: 'numeric' });
const BASE = new URL('.', location.href).href;

const DEFAULTS = { source: 'hyperliquid', tdKey: '', atrScale: SOURCES.hyperliquid.atrScale, balance: 10000, risk: 0.5, cost: 'ecn', pxMode: 'feed', sound: true, wake: false };
const S = {
  settings: { ...DEFAULTS }, strategies: [], active: null, net: null,
  rows: [], cur: null, feed: null, spot: null, pos: null, lastEval: null, chart: null, series: null, markers: [], lines: [],
  worker: null, wready: false, jobs: new Map(), jobSeq: 0, bundle: null, wakeLock: null, audio: null,
};

// ---------------- toast / navigation ----------------
let toastTimer = null;
function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms); }
function show(v) {
  $$('section.view').forEach((s) => (s.hidden = s.id !== 'v-' + v));
  $$('nav.tabs button').forEach((b) => b.setAttribute('aria-current', b.dataset.v === v ? 'page' : 'false'));
  if (v === 'live' && S.chart) setTimeout(() => S.chart.applyOptions({ width: $('#chart').clientWidth }), 30);
  if (v === 'vault') renderVault();
  if (v === 'learn') { renderReport(); renderLearnHist(); }
  try { localStorage.setItem('tab', v); } catch {}
  window.scrollTo(0, 0);
}
$$('nav.tabs button').forEach((b) => b.addEventListener('click', () => show(b.dataset.v)));

// ---------------- worker ----------------
function startWorker() {
  S.worker = new Worker('worker.js', { type: 'module' });
  S.worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'ready') { S.wready = true; S.bundle = m; onBundleReady(); return; }
    if (m.type === 'log') { console.log('[worker]', m.msg); return; }
    const job = S.jobs.get(m.id ?? m.job);
    if (!job) return;
    if (m.type === 'progress') job.onProgress?.(m.p, m.msg);
    else if (m.type === 'done') { S.jobs.delete(m.id); job.resolve(m.result); }
    else if (m.type === 'error') { S.jobs.delete(m.id); job.reject(new Error(m.msg)); }
  };
  S.worker.onerror = (e) => { console.error(e); toast('계산 엔진 오류: ' + (e.message || '')); };
  S.worker.postMessage({ cmd: 'init', base: BASE });
}
function call(cmd, data, onProgress) {
  const id = ++S.jobSeq;
  return new Promise((resolve, reject) => { S.jobs.set(id, { resolve, reject, onProgress }); S.worker.postMessage({ cmd, id, ...data }); });
}

// ---------------- strategies ----------------
async function loadStrategies() {
  let list = [];
  try { list = await store.listStrategies(); } catch (e) { console.warn('IndexedDB unavailable', e); }
  try {
    const champ = await (await fetch('strategies/champion.json', { cache: 'no-cache' })).json();
    champ.source = champ.source || 'research';
    if (!list.find((s) => s.id === champ.id)) { await store.putStrategy(champ).catch(() => {}); list.push(champ); }
  } catch (e) { console.warn('champion fetch failed', e); }
  S.strategies = list.sort((a, b) => (b.created || '').localeCompare(a.created || ''));
  const activeId = await store.get('activeId');
  const research = S.strategies.filter((s) => s.source === 'research').sort((a, b) => (b.created || '').localeCompare(a.created || ''))[0];
  setActive(S.strategies.find((s) => s.id === activeId) || research || S.strategies[0], false);
}
function setActive(st, persist = true) {
  if (!st) return;
  S.active = st; S.net = new SMCNet(st.model);
  if (persist) store.set('activeId', st.id);
  renderVault();
}

// ---------------- live data ----------------
function barsFromRows(rows) {
  const n = rows.length, B = makeBars(n), sm = S.active?.spreadModel;
  for (let i = 0; i < n; i++) { const r = rows[i]; B.t[i] = r.t; B.o[i] = r.o; B.h[i] = r.h; B.l[i] = r.l; B.c[i] = r.c; B.v[i] = r.v; B.sp[i] = spreadAt(sm, r.t, r.c); }
  return B;
}
function setFeedStatus(kind, msg) {
  const el = $('#feedSt');
  const map = { ws: ['ok', '실시간'], poll: ['ok', '폴링'], error: ['bad', '피드 오류'], loading: ['', '연결 중'] };
  const [cls, label] = map[kind] || ['', kind];
  el.className = 'pill ' + cls;
  el.innerHTML = `<span class="dot ${cls === 'ok' ? 'on' : ''}"></span>${label}`;
  if (kind === 'error' && msg) el.title = msg;
}
async function startFeed() {
  if (S.feed) S.feed.stop();
  const st = S.settings;
  if (st.source === 'twelvedata' && !st.tdKey) { setFeedStatus('error'); $('#considered').innerHTML = '설정에서 Twelve Data API 키를 입력하거나 Hyperliquid 소스를 선택하세요.'; return; }
  setFeedStatus('loading');
  const feed = makeFeed(st.source, st);
  S.feed = feed;
  try {
    const hist = await feed.history(5000);
    S.rows = hist;
    $('#pxSrc').textContent = SOURCES[st.source].name.split(' (')[0];
    initChart();
    S.series.setData(S.rows.map((b) => ({ time: b.t * 60, open: b.o, high: b.h, low: b.l, close: b.c })));
    S.chart.timeScale().scrollToRealTime();
    restorePosition();
    evaluate(true);
    pushLiveToWorker();
  } catch (e) {
    setFeedStatus('error', e.message);
    $('#considered').innerHTML = `실시간 데이터를 가져오지 못했습니다: ${esc(e.message)}<br>네트워크를 확인하거나 설정에서 다른 소스를 선택하세요.`;
    return;
  }
  feed.start(onClosedBar, onTick, setFeedStatus);
}
function pushLiveToWorker() {
  if (!S.wready || S.rows.length < 1500 || !S.active) return;
  call('setLive', { rows: S.rows.slice(-6000), atrScale: S.settings.atrScale, spreadModel: S.active.spreadModel, engineParams: S.active.engineParams }).catch(() => {});
}
function onTick(b) {
  S.cur = b;
  const last = S.rows[S.rows.length - 1];
  if (S.series && (!last || b.t >= last.t)) S.series.update({ time: b.t * 60, open: b.o, high: b.h, low: b.l, close: b.c });
  renderPrice();
}
function onClosedBar(b) {
  const last = S.rows[S.rows.length - 1];
  if (last && b.t <= last.t) { if (b.t === last.t) S.rows[S.rows.length - 1] = b; return; }
  S.rows.push(b);
  if (S.rows.length > 8000) S.rows.splice(0, S.rows.length - 8000);
  if (S.series) S.series.update({ time: b.t * 60, open: b.o, high: b.h, low: b.l, close: b.c });
  if (S.pos && S.pos.open) {
    const evs = S.pos.onBar({ ...b, sp: spreadAt(S.active.spreadModel, b.t, b.c) * COST_PROFILES[S.settings.cost].spreadMult });
    for (const ev of evs) onPosEvent(ev);
    savePosition();
  }
  evaluate(false);
  if (S.rows.length % 30 === 0) pushLiveToWorker();
}

// ---------------- signal evaluation ----------------
function evaluate(initial) {
  if (!S.active || !S.net || S.rows.length < 1300) return;
  const B = barsFromRows(S.rows.slice(-4300));
  const cost = COST_PROFILES[S.settings.cost];
  const strat = { ...S.active, strategy: { ...S.active.strategy, cost } };
  const t0 = performance.now();
  const res = evaluateLatest(B, strat, S.net, { atrScale: S.settings.atrScale, cost });
  const ms = performance.now() - t0;
  const lastBar = S.rows[S.rows.length - 1];
  S.lastEval = { ...res, at: lastBar.t, ms, atr: res.analysis ? res.analysis.atr[res.analysis.atr.length - 1] : null };
  const mk = marketStatus();
  renderMarket(mk);
  renderConsidered(res, mk, ms);
  renderPrice();
  if (initial) return; // do not fire alerts for the history bar we loaded
  if (!mk.open) return;
  if (S.pos && S.pos.open) return;
  const sig = res.signals.sort((a, b) => b.pred - a.pred)[0];
  if (sig) onSignal(sig);
}

function lotSize(R0) {
  const riskUsd = (S.settings.balance * S.settings.risk) / 100;
  return Math.max(0.01, Math.floor((riskUsd / (R0 * 100)) * 100) / 100);
}

async function onSignal(sig) {
  S.pos = new LivePosition(sig);
  S.pos.key = `${sig.t}-${sig.d}`;
  S.pos.strategyId = S.active.id;
  S.pos.log = [{ t: sig.t, msg: '시그널 발생' }];
  savePosition();
  await store.addJournal(journalEntry(S.pos)).catch(() => {});
  renderSignal(true);
  renderJournal();
  drawPositionLines();
  S.markers.push({ time: sig.t * 60, position: sig.d > 0 ? 'belowBar' : 'aboveBar', color: sig.d > 0 ? '#34c08f' : '#f06464', shape: sig.d > 0 ? 'arrowUp' : 'arrowDown', text: sig.d > 0 ? 'BUY' : 'SELL' });
  S.series.setMarkers(S.markers.slice(-60));
  alertUser(`${sig.d > 0 ? '매수 (LONG)' : '매도 (SHORT)'} 시그널 · 진입 ${f2(dispPx(sig.entry))} · SL ${f2(dispPx(sig.sl))} · TP ${f2(dispPx(sig.tp))}`);
}
function onPosEvent(ev) {
  S.pos.log.push({ t: S.rows[S.rows.length - 1].t, msg: ev.msg });
  if (ev.type === 'close') {
    store.addJournal(journalEntry(S.pos)).catch(() => {});
    alertUser(`포지션 종료: ${ev.msg}`);
    clearPositionLines();
    renderSignal(false);
    renderJournal();
  } else {
    store.addJournal(journalEntry(S.pos)).catch(() => {});
    alertUser(ev.msg, true);
    drawPositionLines();
    renderSignal(false);
  }
}
function journalEntry(p) {
  return { key: p.key, t: p.t, d: p.d, entry: p.entry, sl: p.sl, tp: p.tp, slNow: p.slNow, R0: p.R0, cfg: p.cfg, setups: p.setups, prob: p.prob, pred: p.pred,
    open: p.open, r: p.r ?? null, exitT: p.exitT ?? null, exit: p.exit ?? null, log: p.log, strategyId: p.strategyId, source: S.settings.source };
}
function savePosition() { store.set('openPos', S.pos && S.pos.open ? { ...S.pos } : null); }
async function restorePosition() {
  const p = await store.get('openPos');
  if (!p || !p.open) return;
  const pos = new LivePosition(p);
  Object.assign(pos, p);
  S.pos = pos;
  // replay bars that closed while the app was in the background
  for (const b of S.rows) if (b.t > (pos.lastT || pos.t) && pos.open) {
    const evs = pos.onBar({ ...b, sp: spreadAt(S.active.spreadModel, b.t, b.c) * COST_PROFILES[S.settings.cost].spreadMult });
    pos.lastT = b.t;
    for (const ev of evs) { pos.log.push({ t: b.t, msg: ev.msg + ' (재생)' }); }
  }
  savePosition();
  store.addJournal(journalEntry(pos)).catch(() => {});
  renderSignal(false); renderJournal(); drawPositionLines();
}

// ---------------- alerts ----------------
function beep(times = 3) {
  if (!S.settings.sound) return;
  try {
    S.audio = S.audio || new (window.AudioContext || window.webkitAudioContext)();
    const ctx = S.audio;
    for (let k = 0; k < times; k++) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = k % 2 ? 1320 : 880;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + k * 0.22);
      g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + k * 0.22 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + k * 0.22 + 0.18);
      o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + k * 0.22); o.stop(ctx.currentTime + k * 0.22 + 0.2);
    }
  } catch {}
}
function alertUser(msg, soft = false) {
  toast(msg, 5000);
  beep(soft ? 1 : 3);
  try { navigator.vibrate && navigator.vibrate(soft ? 120 : [200, 100, 200]); } catch {}
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      if (navigator.serviceWorker?.controller) navigator.serviceWorker.ready.then((r) => r.showNotification('Gold Scalper AI', { body: msg, icon: 'icons/icon-192.png', tag: 'sig' }));
      else new Notification('Gold Scalper AI', { body: msg });
    }
  } catch {}
}
// iOS requires a user gesture before audio can play
document.addEventListener('touchstart', () => { try { S.audio = S.audio || new (window.AudioContext || window.webkitAudioContext)(); S.audio.resume(); } catch {} }, { once: true });

// ---------------- rendering: live ----------------
function dispPx(p) {
  if (S.settings.pxMode === 'spot' && S.spot && S.cur) return p + (S.spot.price - S.cur.c);
  return p;
}
function renderPrice() {
  const b = S.cur || S.rows[S.rows.length - 1];
  if (!b) return;
  $('#px').textContent = f2(dispPx(b.c));
  const ref = S.rows[Math.max(0, S.rows.length - 1440)];
  if (ref) { const ch = b.c - ref.c; const el = $('#pxChg'); el.textContent = `${sgn(ch)} (${sgn((ch / ref.c) * 100)}%) 24h`; el.className = 'chg num ' + (ch >= 0 ? 'up' : 'dn'); }
  if (S.spot) { $('#spot').textContent = f2(S.spot.price); $('#basis').textContent = sgn(b.c - S.spot.price); }
  if (S.lastEval?.atr) $('#atrNow').textContent = f2(S.lastEval.atr);
  if (S.pos && S.pos.open) renderSignal(false, true);
}
function renderMarket(mk) {
  const el = $('#mkt');
  el.textContent = mk.label; el.className = 'pill ' + (mk.open ? 'ok' : 'warn');
}
function renderConsidered(res, mk, ms) {
  $('#evalAt').textContent = `${fmtT(S.lastEval.at)} 봉 · ${ms.toFixed(0)}ms`;
  const el = $('#considered');
  if (res.reason) { el.textContent = res.reason; return; }
  const parts = [];
  if (!mk.open) parts.push(`<div class="warnbox" style="margin-bottom:10px">현물 금 시장 ${esc(mk.label)} — 시그널을 내지 않습니다. (24시간 피드는 계속 움직이지만 전략은 실제 장중 데이터로만 학습됨)</div>`);
  if (!res.considered.length) parts.push('<div>이번 봉에서 감지된 셋업이 없습니다. 매 1분봉 마감마다 스윕·FVG·오더블록·돌파·추세선·CHoCH·S/R을 검사합니다.</div>');
  else {
    parts.push('<div class="list">');
    for (const c of res.considered) {
      const passed = res.signals.find((s) => s.d === c.d);
      parts.push(`<div class="li"><span class="badge ${c.d > 0 ? 'L' : 'S'}">${c.d > 0 ? '매수' : '매도'}</span><div class="grow"><div class="ellip">${esc(c.setups.join(' · '))}</div>
        <div class="small muted">최적 청산: ${esc(c.bestCfg)} · 예측 승률 ${pct(c.bestProb, 0)} · 기대 ${sgn(c.bestPred)}R</div></div>
        <span class="small ${passed ? 'pos' : 'muted'}">${passed ? '통과' : '필터 미달'}</span></div>`);
    }
    parts.push('</div>');
  }
  const thr = S.active.strategy.threshold, off = S.active.strategy.predOffset || 0;
  parts.push(`<div class="small dim" style="margin-top:8px">진입 기준: AI 기대값이 모델 평균 대비 ${sgn(thr)}R 이상 (원값 ≥ ${sgn(thr + off)}R) · 예측 승률 ≥ ${pct(S.active.strategy.minProb, 0)} · 세션 ${['아시아', '런던', '뉴욕'].filter((_, i) => S.active.strategy.sessions[i]).join('/')}</div>`);
  el.innerHTML = parts.join('');
}
function renderSignal(fresh, quiet) {
  const box = $('#sigBox');
  const p = S.pos;
  if (!p) { box.innerHTML = ''; return; }
  const cur = S.cur ? S.cur.c : S.rows[S.rows.length - 1].c;
  const live = p.open ? (p.d * ((p.d > 0 ? cur : cur + p.spread) - p.entry)) / p.R0 : p.r;
  const mg = p.mg || {};
  const rules = [];
  if (mg.beAt > 0) rules.push(`+${mg.beAt.toFixed(2)}R 도달 시 SL → 본전(+0.1R)`);
  if (mg.trailStart > 0) rules.push(`+${mg.trailStart.toFixed(2)}R부터 고점 대비 ${mg.trailDist.toFixed(2)}R 트레일링`);
  if (!rules.length) rules.push('손절·익절 고정 (중간 조정 없음)');
  rules.push(`최대 보유 ${p.maxHold}분`);
  const lots = lotSize(p.R0);
  box.innerHTML = `<div class="sig ${p.d > 0 ? 'long' : 'short'} ${fresh ? 'flash' : ''}">
    <div class="row"><span class="dir">${p.d > 0 ? '매수 LONG' : '매도 SHORT'}</span>
      <span class="pill ${p.open ? 'ok' : ''}" style="margin-left:auto">${p.open ? '추적 중' : '종료 ' + sgn(p.r) + 'R'}</span></div>
    <div class="small muted" style="margin-top:2px">${fmtT(p.t)} 1분봉 마감 기준 · 시장가 진입</div>
    <div class="lv">
      <span class="k">진입</span><span class="v num">${f2(dispPx(p.entry))}</span><span class="d num">ATR ${f2(p.atr)}</span>
      <span class="k">손절 SL</span><span class="v num neg">${f2(dispPx(p.open ? p.slNow : p.sl))}</span><span class="d num">${sgn(-p.R0)} (1R = $${f2(p.R0)})</span>
      <span class="k">익절 TP</span><span class="v num pos">${f2(dispPx(p.tp))}</span><span class="d num">${sgn(p.R0 * p.rr)} (1:${p.rr})</span>
      <span class="k">현재 손익</span><span class="v num ${live >= 0 ? 'pos' : 'neg'}">${sgn(live)}R</span><span class="d num">${p.open ? '현재가 ' + f2(dispPx(cur)) : ''}</span>
    </div>
    <div class="tags">${p.setups.map((s) => `<span class="tag gold">${esc(s)}</span>`).join('')}<span class="tag">${esc(p.cfg)}</span></div>
    <div class="grid2" style="margin-top:12px">
      <div><div class="small muted">AI 예측 승률</div><div class="num" style="font-size:18px;font-weight:600">${pct(p.prob, 0)}</div><div class="meter"><i style="width:${Math.round((p.prob || 0) * 100)}%"></i></div></div>
      <div><div class="small muted">권장 수량 (${S.settings.risk}% 리스크)</div><div class="num" style="font-size:18px;font-weight:600">${lots.toFixed(2)} lot</div><div class="small dim">잔고 $${S.settings.balance.toLocaleString()}</div></div>
    </div>
    <div class="note" style="margin-top:10px"><b>포지션 관리</b> · ${rules.map(esc).join(' · ')}</div>
    ${p.log && p.log.length > 1 ? `<div class="log" style="margin-top:8px">${p.log.slice(-6).map((x) => `${fmtT(x.t)}  ${esc(x.msg)}`).join('\n')}</div>` : ''}
    <div class="row" style="margin-top:12px">${p.open ? '<button class="btn small" id="posClose">추적 종료</button>' : '<button class="btn small" id="posHide">닫기</button>'}</div>
  </div>`;
  $('#posClose')?.addEventListener('click', () => { const b = S.rows[S.rows.length - 1]; for (const ev of S.pos.close(S.pos.d > 0 ? b.c : b.c + S.pos.spread, '수동 종료', b.t)) onPosEvent(ev); savePosition(); });
  $('#posHide')?.addEventListener('click', () => { S.pos = null; savePosition(); renderSignal(false); });
  if (!quiet && fresh) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
async function renderJournal() {
  let j = [];
  try { j = await store.listJournal(); } catch {}
  j.sort((a, b) => b.t - a.t);
  const done = j.filter((x) => !x.open && x.r != null);
  const sumR = done.reduce((a, b) => a + b.r, 0), wins = done.filter((x) => x.r > 0).length;
  $('#jSum').innerHTML = done.length ? `<span class="${sumR >= 0 ? 'pos' : 'neg'} num">${sgn(sumR)}R</span> <span class="muted">· ${done.length}건 · 승률 ${pct(wins / done.length, 0)}</span>` : '';
  if (!j.length) return;
  $('#journal').innerHTML = j.slice(0, 40).map((x) => `<div class="li"><span class="badge ${x.d > 0 ? 'L' : 'S'}">${x.d > 0 ? '매수' : '매도'}</span>
    <div class="grow"><div class="ellip">${fmtT(x.t)} · ${f2(x.entry)} → ${x.open ? '진행 중' : f2(x.exit)}</div><div class="small muted ellip">${esc((x.setups || []).join(' · '))}</div></div>
    <span class="num ${x.r == null ? 'muted' : x.r >= 0 ? 'pos' : 'neg'}">${x.r == null ? '…' : sgn(x.r) + 'R'}</span></div>`).join('');
}

// ---------------- chart ----------------
function initChart() {
  if (S.chart) return;
  const el = $('#chart');
  S.chart = LightweightCharts.createChart(el, {
    width: el.clientWidth, height: 300, layout: { background: { color: '#171a20' }, textColor: '#8d929c', fontSize: 11 },
    grid: { vertLines: { color: '#20242c' }, horzLines: { color: '#20242c' } }, rightPriceScale: { borderColor: '#2a2f39' },
    timeScale: { borderColor: '#2a2f39', timeVisible: true, secondsVisible: false, rightOffset: 4 }, crosshair: { mode: 0 },
    localization: { timeFormatter: (t) => new Date(t * 1000).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false }) },
  });
  S.series = S.chart.addCandlestickSeries({ upColor: '#34c08f', downColor: '#f06464', borderVisible: false, wickUpColor: '#34c08f', wickDownColor: '#f06464' });
  S.chart.timeScale().applyOptions({ barSpacing: 6 });
  window.addEventListener('resize', () => S.chart.applyOptions({ width: el.clientWidth }));
}
function clearPositionLines() { for (const l of S.lines) S.series.removePriceLine(l); S.lines = []; }
function drawPositionLines() {
  if (!S.series || !S.pos) return;
  clearPositionLines();
  const p = S.pos;
  if (!p.open) return;
  S.lines.push(S.series.createPriceLine({ price: p.entry, color: '#d8b25c', lineWidth: 1, lineStyle: 2, title: '진입' }));
  S.lines.push(S.series.createPriceLine({ price: p.slNow, color: '#f06464', lineWidth: 1, lineStyle: 0, title: 'SL' }));
  S.lines.push(S.series.createPriceLine({ price: p.tp, color: '#34c08f', lineWidth: 1, lineStyle: 0, title: 'TP' }));
}

// ---------------- backtest ----------------
let btRange = 'oos';
$$('#btRange .chip').forEach((c) => c.addEventListener('click', () => { btRange = c.dataset.r; $$('#btRange .chip').forEach((x) => x.setAttribute('aria-pressed', x === c ? 'true' : 'false')); }));
function onBundleReady() {
  const b = S.bundle;
  $('#btData').textContent = `실제 XAUUSD 1분봉 ${b.bars.toLocaleString()}봉`;
  const te = S.active?.model?.trainEnd;
  $('#btNote').innerHTML = `데이터: <b>${fmtD(b.from)} ~ ${fmtD(b.to)}</b> (${esc(b.info.source)}) · 셋업 후보 ${b.nCand.toLocaleString()}개${b.hasEmb ? ' · 차트 임베딩 사전계산 완료(빠른 모드)' : ''}<br>
    ${te ? `활성 전략의 딥러닝 모델은 <b>${fmtD(te)}</b> 이전 데이터로 학습했습니다. 그 이후 구간이 진짜 표본 외(OOS) 성과입니다.` : ''}`;
  $('#sInfo').textContent = `번들 데이터 ${fmtD(b.from)}~${fmtD(b.to)}, ${b.bars.toLocaleString()}봉`;
  pushLiveToWorker();
}
$('#btRun').addEventListener('click', async () => {
  if (!S.wready) { toast('데이터를 아직 불러오는 중입니다'); return; }
  const b = S.bundle, end = b.to;
  let from = null, to = null, dataset = 'bundle';
  if (btRange === 'oos') from = Math.max(S.active.model.trainEnd || b.from, b.from);
  else if (btRange === 'all') from = null;
  else if (btRange === 'live') { dataset = 'live'; if (S.rows.length < 1500) { toast('실시간 데이터가 아직 부족합니다'); return; } pushLiveToWorker(); }
  else from = end - (+btRange) * 1440;
  const prog = $('#btProg'), bar = prog.firstElementChild;
  prog.hidden = false; bar.style.width = '5%'; $('#btRun').disabled = true; $('#btTime').textContent = '계산 중…';
  const t0 = performance.now();
  try {
    const res = await call('backtest', { strategy: S.active, dataset, from, to, costKey: $('#btCost').value, riskPct: +$('#btRisk').value || 0.5 }, (p, msg) => { bar.style.width = Math.max(5, p * 100) + '%'; $('#btTime').textContent = msg || ''; });
    bar.style.width = '100%';
    $('#btTime').textContent = `${((performance.now() - t0) / 1000).toFixed(2)}초 완료 · ${res.trades.length ? res.stats.trades + '건' : '거래 없음'}`;
    renderBacktest(res, from, dataset);
  } catch (e) { toast('백테스트 실패: ' + e.message); $('#btTime').textContent = ''; }
  finally { $('#btRun').disabled = false; setTimeout(() => (prog.hidden = true), 600); }
});
function tile(k, v, cls = '') { return `<div class="tile"><div class="k">${k}</div><div class="v num ${cls}">${v}</div></div>`; }
let eqChart = null;
function renderBacktest(res, from, dataset) {
  $('#btOut').hidden = false;
  const s = res.stats;
  $('#btPeriod').textContent = `${dataset === 'live' ? '실시간 피드' : '번들 실데이터'} · ${from ? fmtD(from) : '처음'} ~ 끝`;
  $('#btTiles').innerHTML = [
    tile('거래 수', s.trades), tile('승률', pct(s.winRate)), tile('평균 R', sgn(s.avgR, 3), s.avgR >= 0 ? 'pos' : 'neg'),
    tile('총 R', sgn(s.totalR, 1), s.totalR >= 0 ? 'pos' : 'neg'), tile('손익비 PF', s.pf.toFixed(2), s.pf >= 1 ? 'pos' : 'neg'), tile('최대 낙폭', s.maxDDR.toFixed(1) + 'R'),
    tile(`수익률 (${$('#btRisk').value}%/회)`, sgn(s.returnPct, 1) + '%', s.returnPct >= 0 ? 'pos' : 'neg'), tile('최대 낙폭 %', s.maxDDPct.toFixed(1) + '%'), tile('일 평균 거래', s.tradesPerDay.toFixed(2)),
  ].join('');
  const el = $('#eqChart');
  if (!eqChart) {
    eqChart = LightweightCharts.createChart(el, { width: el.clientWidth, height: 220, layout: { background: { color: '#171a20' }, textColor: '#8d929c', fontSize: 11 }, grid: { vertLines: { color: '#20242c' }, horzLines: { color: '#20242c' } }, rightPriceScale: { borderColor: '#2a2f39' }, timeScale: { borderColor: '#2a2f39' } });
    eqChart.series = eqChart.addAreaSeries({ lineColor: '#d8b25c', topColor: 'rgba(216,178,92,0.35)', bottomColor: 'rgba(216,178,92,0.02)', lineWidth: 2 });
    window.addEventListener('resize', () => eqChart.applyOptions({ width: el.clientWidth }));
  }
  const pts = []; let lastT = 0;
  for (const [t, r] of res.equity) { const tt = Math.max(t * 60, lastT + 60); pts.push({ time: tt, value: r }); lastT = tt; }
  eqChart.series.setData(pts); eqChart.timeScale().fitContent();
  const mon = Object.entries(res.monthly);
  $('#btMonthly').innerHTML = `<tr><th>월</th><th>거래</th><th>승률</th><th>R</th></tr>` + mon.map(([k, m]) => `<tr><td>${k}</td><td class="num">${m.n}</td><td class="num">${pct(m.w / m.n, 0)}</td><td class="num ${m.r >= 0 ? 'pos' : 'neg'}">${sgn(m.r, 1)}</td></tr>`).join('');
  $('#btSetups').innerHTML = `<tr><th>셋업</th><th>거래</th><th>승률</th><th>평균 R</th></tr>` + res.bySetup.sort((a, b) => b.n - a.n).map((x) => `<tr><td>${esc(x.setup)}</td><td class="num">${x.n}</td><td class="num">${pct(x.win, 0)}</td><td class="num ${x.avgR >= 0 ? 'pos' : 'neg'}">${sgn(x.avgR, 3)}</td></tr>`).join('');
  const rsn = { tp: '익절', sl: '손절', be: '본전', trail: '트레일링', time: '시간', gap: '휴장 전' };
  $('#btTrades').innerHTML = `<tr><th>진입 시각</th><th>방향</th><th>진입</th><th>청산</th><th>사유</th><th>R</th><th>방식</th></tr>` + res.trades.slice().reverse().slice(0, 200).map((t) => `<tr><td>${fmtT(t.t)}</td><td><span class="badge ${t.d > 0 ? 'L' : 'S'}">${t.d > 0 ? '매수' : '매도'}</span></td><td class="num">${f2(t.entry)}</td><td class="num">${f2(t.exit)}</td><td>${rsn[t.reason] || t.reason}</td><td class="num ${t.r >= 0 ? 'pos' : 'neg'}">${sgn(t.r)}</td><td class="small muted">${esc(t.cfg)}</td></tr>`).join('');
}

// ---------------- learning ----------------
function spark(canvas, vals, color) {
  const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const g = canvas.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, w, h);
  if (!vals.length) return;
  const mn = Math.min(...vals), mx = Math.max(...vals), sp = mx - mn || 1;
  g.strokeStyle = '#2a2f39'; g.lineWidth = 1; g.beginPath(); g.moveTo(0, h - 0.5); g.lineTo(w, h - 0.5); g.stroke();
  g.strokeStyle = color; g.lineWidth = 2; g.beginPath();
  vals.forEach((v, i) => { const x = vals.length === 1 ? w / 2 : (i / (vals.length - 1)) * (w - 8) + 4, y = h - 6 - ((v - mn) / sp) * (h - 12); i ? g.lineTo(x, y) : g.moveTo(x, y); });
  g.stroke();
  const lx = vals.length === 1 ? w / 2 : w - 4, ly = h - 6 - ((vals[vals.length - 1] - mn) / sp) * (h - 12);
  g.fillStyle = color; g.beginPath(); g.arc(lx, ly, 3, 0, 7); g.fill();
}
const stLine = (s) => `${s.trades}건 · 승률 ${pct(s.winRate, 0)} · 평균 ${sgn(s.avgR, 3)}R · PF ${s.pf.toFixed(2)} · 총 ${sgn(s.totalR, 1)}R`;
$('#lnRun').addEventListener('click', async () => {
  if (!S.wready) { toast('데이터를 아직 불러오는 중입니다'); return; }
  const prog = $('#lnProg'), bar = prog.firstElementChild;
  prog.hidden = false; bar.style.width = '2%'; $('#lnRun').disabled = true; $('#lnOut').hidden = true;
  const t0 = performance.now();
  try {
    const res = await call('learn', { strategy: S.active, costKey: S.settings.cost, holdDays: +$('#lnHold').value, evoDays: +$('#lnEvo').value, epochs: +$('#lnEp').value || 6, gens: +$('#lnGen').value || 18 },
      (p, msg) => { bar.style.width = Math.max(2, p * 100) + '%'; $('#lnMsg').textContent = msg || ''; });
    bar.style.width = '100%';
    $('#lnMsg').textContent = `완료 · ${((performance.now() - t0) / 1000).toFixed(1)}초 · 매매기록 ${res.nFit.toLocaleString()}건 학습 / 진화 ${res.nEvo.toLocaleString()} / 검증 ${res.nHold.toLocaleString()}`;
    renderLearn(res);
  } catch (e) { toast('학습 실패: ' + e.message); }
  finally { $('#lnRun').disabled = false; setTimeout(() => (prog.hidden = true), 800); }
});
async function renderLearn(res) {
  $('#lnOut').hidden = false;
  $('#lnRes').innerHTML = `<div class="tablewrap"><table>
    <tr><th>구간</th><th>기존 전략</th><th>새 전략</th></tr>
    <tr><td>진화 구간<br><span class="small dim">${fmtD(res.evoFrom)}~${fmtD(res.holdFrom)}</span></td><td class="small">${stLine(res.evoOld)}</td><td class="small">${stLine(res.evoNew)}</td></tr>
    <tr><td>검증 구간 (미학습)<br><span class="small dim">${fmtD(res.holdFrom)}~${fmtD(res.end)}</span></td><td class="small">${stLine(res.holdOld)}</td><td class="small">${stLine(res.holdNew)}</td></tr>
  </table></div>
  <div class="note" style="margin-top:8px">종합 적합도: 기존 <b class="num">${res.fOld.toFixed(2)}</b> → 새 전략 <b class="num ${res.better ? 'pos' : 'neg'}">${res.fNew.toFixed(2)}</b> ${res.better ? '— 새 전략이 더 우수합니다.' : '— 기존 전략이 더 낫거나 같습니다.'}</div>`;
  spark($('#lnLoss'), res.lossCurve, '#6fa8ff');
  spark($('#lnFit'), res.fitCurve, '#d8b25c');
  const child = res.child;
  await store.addLearn({ key: child.id, at: Date.now(), parent: S.active.id, better: res.better, fNew: res.fNew, fOld: res.fOld, holdNew: res.holdNew, holdOld: res.holdOld, elapsed: res.elapsed }).catch(() => {});
  const act = $('#lnActions');
  const save = async (activate) => {
    await store.putStrategy(child); S.strategies.unshift(child);
    if (activate) setActive(child);
    toast(activate ? '새 전략을 저장하고 활성화했습니다' : '새 전략을 저장했습니다');
    act.innerHTML = '<span class="small muted">저장됨 · 전략 탭에서 관리</span>';
    renderLearnHist();
  };
  if (res.better && $('#lnAuto').checked) { await save(true); }
  else {
    act.innerHTML = `<button class="btn primary small" id="lnSaveAct">저장 후 활성화</button><button class="btn small" id="lnSave">저장만</button><button class="btn ghost small" id="lnDrop">버리기</button>`;
    $('#lnSaveAct').onclick = () => save(true); $('#lnSave').onclick = () => save(false); $('#lnDrop').onclick = () => { act.innerHTML = '<span class="small muted">버림</span>'; };
  }
  renderLearnHist();
}
async function renderLearnHist() {
  let L = []; try { L = await store.listLearn(); } catch {}
  if (!L.length) return;
  L.sort((a, b) => b.at - a.at);
  $('#lnHist').innerHTML = L.slice(0, 30).map((x) => `<div class="li"><div class="grow"><div>${new Date(x.at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · ${x.better ? '<span class="pos">개선</span>' : '<span class="muted">유지</span>'}</div>
    <div class="small muted">검증 ${stLine(x.holdNew)}</div></div><span class="num small">${x.fOld.toFixed(2)} → ${x.fNew.toFixed(2)}</span></div>`).join('');
}
function renderReport() {
  const st = S.strategies.find((s) => s.source === 'research') || S.active;
  const m = st?.metrics;
  if (!m || !m.perGen) { $('#report').textContent = '리포트 없음'; return; }
  const row = (name, s) => `<tr><td>${name}</td><td class="num">${s.trades}</td><td class="num">${pct(s.winRate)}</td><td class="num ${s.avgR >= 0 ? 'pos' : 'neg'}">${sgn(s.avgR, 3)}</td><td class="num">${s.pf.toFixed(2)}</td><td class="num ${s.totalR >= 0 ? 'pos' : 'neg'}">${sgn(s.totalR, 0)}</td></tr>`;
  $('#report').innerHTML = `
    <div>2015~2026 실제 XAUUSD 1분봉 <b>417만 봉</b>, 셋업 후보 <b>88만 개</b> × 청산 방식 48가지로 매매 기록을 만들고, 반기마다 모델을 다시 학습하는 <b>워크포워드 14세대</b>로 검증했습니다. 아래는 모두 <b>학습에 쓰지 않은 기간</b>(${esc(m.oosRange)})의 성과입니다.</div>
    <div class="tablewrap" style="margin-top:10px"><table><tr><th>방식</th><th>거래</th><th>승률</th><th>평균R</th><th>PF</th><th>총R</th></tr>
    ${row('규칙만 (학습 없음)', m.rulesOnly)}${row('딥러닝 + 진화 (ECN 비용)', m.walkForwardOOS)}${m.walkForwardStandardCost ? row('딥러닝 + 진화 (일반 계좌 비용)', m.walkForwardStandardCost) : ''}${row('최종 홀드아웃 ' + esc(m.holdoutRange), m.holdout)}</table></div>
    <div class="tablewrap" style="margin-top:10px"><table><tr><th>세대(검증 반기)</th><th>거래</th><th>승률</th><th>평균R</th><th>규칙만 평균R</th></tr>
    ${m.perGen.map((g) => `<tr><td>${esc(g.test)}${g.prod ? ' (홀드아웃)' : ''}</td><td class="num">${g.oos.trades}</td><td class="num">${pct(g.oos.winRate, 0)}</td><td class="num ${g.oos.avgR >= 0 ? 'pos' : 'neg'}">${sgn(g.oos.avgR, 3)}</td><td class="num neg">${sgn(g.base.avgR, 3)}</td></tr>`).join('')}</table></div>
    <div class="warnbox" style="margin-top:10px"><b>정직한 결론:</b> 학습은 손실을 크게 줄였지만(평균 ${sgn(m.rulesOnly.avgR, 3)}R → ${sgn(m.walkForwardOOS.avgR, 3)}R), 비용(스프레드·수수료·슬리피지)을 이길 만큼의 안정적인 우위는 아직 찾지 못했습니다. 일부 반기는 플러스였지만 전체 표본 외 기대값은 마이너스입니다. 실전 투입 전 실시간 시그널을 가상 추적으로 먼저 검증하세요.</div>`;
}

// ---------------- vault ----------------
async function renderVault() {
  const el = $('#vault');
  if (!el || !S.strategies.length) return;
  $('#vaultCount').textContent = `${S.strategies.length}개`;
  el.innerHTML = S.strategies.map((s) => {
    const m = s.metrics || {};
    const h = m.device?.holdout || m.holdout || {};
    const oos = m.walkForwardOOS;
    const src = { research: '연구 파이프라인', device: '기기 학습', import: '가져옴' }[s.source] || s.source || '';
    return `<div class="card" data-id="${esc(s.id)}">
      <div class="row"><b class="ellip" style="max-width:70%">${esc(s.name || s.id)}</b>${S.active?.id === s.id ? '<span class="badge act" style="margin-left:auto">활성</span>' : ''}</div>
      <div class="small muted">${esc(src)} · ${s.created ? new Date(s.created).toLocaleString('ko-KR') : ''} · 모델 ${backboneId(s.model)}</div>
      <div class="grid3" style="margin-top:10px">
        ${tile('검증 승률', pct(h.winRate, 0))}${tile('검증 평균R', sgn(h.avgR, 3), (h.avgR || 0) >= 0 ? 'pos' : 'neg')}${tile('검증 거래', h.trades ?? '—')}
      </div>
      ${oos ? `<div class="small muted" style="margin-top:8px">워크포워드 OOS: ${oos.trades}건 · 승률 ${pct(oos.winRate, 0)} · 평균 ${sgn(oos.avgR, 3)}R</div>` : ''}
      <div class="row" style="margin-top:10px">
        ${S.active?.id === s.id ? '' : '<button class="btn small primary" data-act="use">활성화</button>'}
        <button class="btn small" data-act="rename">이름 변경</button>
        <button class="btn small" data-act="export">내보내기</button>
        ${s.source === 'research' ? '' : '<button class="btn small danger" data-act="del">삭제</button>'}
      </div></div>`;
  }).join('');
}
$('#vault').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]'); if (!btn) return;
  const card = btn.closest('[data-id]'); const s = S.strategies.find((x) => x.id === card.dataset.id); if (!s) return;
  const act = btn.dataset.act;
  if (act === 'use') { setActive(s); toast('활성 전략을 변경했습니다'); evaluate(true); }
  else if (act === 'del') {
    if (btn.dataset.confirm !== '1') { btn.dataset.confirm = '1'; btn.textContent = '정말 삭제?'; setTimeout(() => { btn.dataset.confirm = ''; btn.textContent = '삭제'; }, 3000); return; }
    await store.deleteStrategy(s.id); S.strategies = S.strategies.filter((x) => x !== s); renderVault(); toast('삭제했습니다');
  } else if (act === 'rename') {
    const wrap = document.createElement('div'); wrap.className = 'row'; wrap.style.marginTop = '8px';
    wrap.innerHTML = `<input type="text" id="rn-${esc(s.id)}" value="${esc(s.name || '')}" style="flex:1"><button class="btn small primary">저장</button>`;
    card.appendChild(wrap);
    wrap.querySelector('button').onclick = async () => { s.name = wrap.querySelector('input').value.trim() || s.name; await store.putStrategy(s); renderVault(); };
  } else if (act === 'export') {
    const blob = new Blob([JSON.stringify(s)], { type: 'application/json' });
    const fname = `${s.id}.json`;
    try {
      const file = new File([blob], fname, { type: 'application/json' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: s.name }); return; }
    } catch (err) { if (err.name === 'AbortError') return; }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fname; document.body.appendChild(a); a.click(); a.remove();
  }
});
$('#impFile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const s = JSON.parse(await f.text());
    if (!s.model || !s.strategy || !s.engineParams) throw new Error('전략 파일 형식이 아닙니다');
    new SMCNet(s.model);
    s.source = s.source === 'research' ? 'research' : 'import';
    if (S.strategies.find((x) => x.id === s.id)) s.id = s.id + '-' + Date.now().toString(36);
    await store.putStrategy(s); S.strategies.unshift(s); renderVault(); toast('전략을 가져왔습니다');
  } catch (err) { toast('가져오기 실패: ' + err.message); }
  e.target.value = '';
});

// ---------------- settings ----------------
async function loadSettings() {
  const saved = await store.get('settings', null);
  S.settings = { ...DEFAULTS, ...(saved || {}) };
  const st = S.settings;
  $('#sSource').value = st.source; $('#sKey').value = st.tdKey; $('#sAtr').value = st.atrScale; $('#sBal').value = st.balance; $('#sRisk').value = st.risk;
  $('#sCost').value = st.cost; $('#sPx').value = st.pxMode; $('#sSound').checked = st.sound; $('#sWake').checked = st.wake; $('#btCost').value = st.cost; $('#btRisk').value = st.risk;
  $('#sKeyWrap').hidden = st.source !== 'twelvedata';
}
function saveSettings() { store.set('settings', S.settings); }
$('#sSource').addEventListener('change', (e) => { S.settings.source = e.target.value; S.settings.atrScale = SOURCES[e.target.value].atrScale; $('#sAtr').value = S.settings.atrScale; $('#sKeyWrap').hidden = e.target.value !== 'twelvedata'; saveSettings(); startFeed(); });
$('#sKey').addEventListener('change', (e) => { S.settings.tdKey = e.target.value.trim(); saveSettings(); if (S.settings.source === 'twelvedata') startFeed(); });
$('#sAtr').addEventListener('change', (e) => { S.settings.atrScale = Math.max(0.5, Math.min(2.5, +e.target.value || 1)); saveSettings(); evaluate(true); });
$('#sBal').addEventListener('change', (e) => { S.settings.balance = Math.max(100, +e.target.value || 10000); saveSettings(); renderSignal(false, true); });
$('#sRisk').addEventListener('change', (e) => { S.settings.risk = Math.max(0.1, Math.min(5, +e.target.value || 0.5)); $('#btRisk').value = S.settings.risk; saveSettings(); renderSignal(false, true); });
$('#sCost').addEventListener('change', (e) => { S.settings.cost = e.target.value; $('#btCost').value = e.target.value; saveSettings(); evaluate(true); });
$('#sPx').addEventListener('change', (e) => { S.settings.pxMode = e.target.value; saveSettings(); renderPrice(); renderSignal(false, true); });
$('#sSound').addEventListener('change', (e) => { S.settings.sound = e.target.checked; saveSettings(); if (e.target.checked) beep(1); });
$('#sWake').addEventListener('change', (e) => { S.settings.wake = e.target.checked; saveSettings(); applyWake(); });
$('#sNotif').addEventListener('click', async () => {
  if (!('Notification' in window)) { toast('이 브라우저는 알림을 지원하지 않습니다. 홈 화면에 추가한 앱에서 시도하세요.'); return; }
  const p = await Notification.requestPermission(); toast(p === 'granted' ? '알림이 허용되었습니다' : '알림이 거부되었습니다');
});
$('#sReset').addEventListener('click', async () => { await store.clearJournal(); S.pos = null; savePosition(); renderSignal(false); $('#journal').innerHTML = '<div class="note">기록이 없습니다.</div>'; $('#jSum').textContent = ''; toast('시그널 기록을 지웠습니다'); });
$('#sWipe').addEventListener('click', async (e) => {
  const b = e.currentTarget;
  if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = '한 번 더 누르면 초기화'; setTimeout(() => { b.dataset.confirm = ''; b.textContent = '전체 초기화'; }, 3000); return; }
  try { indexedDB.deleteDatabase('xau-scalper'); localStorage.clear(); } catch {}
  location.reload();
});
async function applyWake() {
  try {
    if (S.settings.wake && 'wakeLock' in navigator && document.visibilityState === 'visible') S.wakeLock = await navigator.wakeLock.request('screen');
    else if (S.wakeLock) { await S.wakeLock.release(); S.wakeLock = null; }
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    applyWake();
    // catch up on bars missed while the app was in the background
    if (S.feed && S.rows.length) {
      S.feed.history(Math.min(5000, Math.floor(Date.now() / 60000) - S.rows[S.rows.length - 1].t + 10)).then((rows) => {
        const lastT = S.rows[S.rows.length - 1].t;
        const fresh = rows.filter((r) => r.t > lastT);
        for (let k = 0; k < fresh.length; k++) {
          const b = fresh[k];
          S.rows.push(b); if (S.series) S.series.update({ time: b.t * 60, open: b.o, high: b.h, low: b.l, close: b.c });
          if (S.pos && S.pos.open) for (const ev of S.pos.onBar({ ...b, sp: spreadAt(S.active.spreadModel, b.t, b.c) * COST_PROFILES[S.settings.cost].spreadMult })) onPosEvent(ev);
        }
        if (fresh.length) { if (S.feed) S.feed.closedT = S.rows[S.rows.length - 1].t; savePosition(); evaluate(fresh.length > 3); }
      }).catch(() => {});
    }
  }
});

async function refreshSpot() { try { S.spot = await spotPrice(); renderPrice(); } catch {} }

// ---------------- boot ----------------
(async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  let tab = 'live'; try { tab = localStorage.getItem('tab') || 'live'; } catch {}
  await loadSettings();
  await loadStrategies();
  show(tab);
  startWorker();
  renderJournal();
  refreshSpot(); setInterval(refreshSpot, 60000);
  setInterval(() => renderMarket(marketStatus()), 30000);
  applyWake();
  await startFeed();
})();
