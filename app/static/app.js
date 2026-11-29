"use strict";
const $ = (id) => document.getElementById(id);
let TOKEN = localStorageGet("token") || "";
let chart, candles, eqChart, eqSeries, entryLine = null, slLine = null, lastBarsKey = "";
let tradesTimer = 0;

function localStorageGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localStorageSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

async function api(path, method = "GET", body) {
  const res = await fetch(path, {
    method, headers: { "Content-Type": "application/json", "X-Token": TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || res.statusText);
  return data;
}
const fmt = (v, d = 2) => (v === null || v === undefined || Number.isNaN(v) ? "-" : Number(v).toFixed(d));
const pct = (v) => (v === null || v === undefined ? "-" : (v * 100).toFixed(1) + "%");
const signCls = (v) => (v > 0 ? "pos" : v < 0 ? "neg" : "");
const tstr = (t) => (t ? new Date(t * 1000).toISOString().replace("T", " ").slice(5, 19) : "-");

// ---------------- 연결 폼 ----------------
function updateModeUI() {
  const mt5 = $("mode").value === "mt5";
  document.querySelectorAll(".mt5only").forEach((e) => e.classList.toggle("hidden", !mt5));
  document.querySelectorAll(".paperonly").forEach((e) => e.classList.toggle("hidden", mt5));
}
$("mode").addEventListener("change", updateModeUI);
$("token").addEventListener("change", async () => {
  TOKEN = $("token").value.trim(); localStorageSet("token", TOKEN);
  try { await loadConfig(); } catch (e) { alert("토큰 확인 실패: " + e.message); }
});

$("btnConnect").onclick = async () => {
  if ($("token").value) { TOKEN = $("token").value; localStorageSet("token", TOKEN); }
  const body = {
    mode: $("mode").value, symbol: $("symbol").value.trim(), login: $("login").value.trim(),
    password: $("password").value, server: $("server").value.trim(), terminal_path: $("tpath").value.trim(),
    paper_balance: parseFloat($("pbal").value) || 10000,
  };
  $("btnConnect").disabled = true; $("btnConnect").textContent = "연결 중...";
  try {
    await api("/api/connect", "POST", body);
    $("password").value = "";
    localStorageSet("conn", JSON.stringify({ mode: body.mode, symbol: body.symbol, login: body.login, server: body.server, tpath: body.terminal_path }));
  } catch (e) { alert("연결 실패: " + e.message); }
  $("btnConnect").disabled = false; $("btnConnect").textContent = "연결";
};
$("btnDisconnect").onclick = () => api("/api/disconnect", "POST").catch((e) => alert(e.message));
$("btnStart").onclick = () => api("/api/start", "POST").catch((e) => alert(e.message));
$("btnStop").onclick = () => {
  const close = confirm("보유 포지션도 청산할까요?\n[확인] 청산 후 중지  /  [취소] 포지션 유지(트레일링 계속)");
  api("/api/stop", "POST", { close_positions: close }).catch((e) => alert(e.message));
};
$("btnCloseAll").onclick = () => confirm("모든 포지션을 시장가로 청산합니다.") && api("/api/close_all", "POST").catch((e) => alert(e.message));
$("btnAiReset").onclick = () => confirm("AI 학습 내용을 모두 지웁니다.") && api("/api/ai/reset", "POST").catch((e) => alert(e.message));
$("showVirtual").onchange = loadTrades;

// ---------------- 설정 폼 ----------------
async function loadConfig() {
  const { values, schema } = await api("/api/config");
  const f = $("cfgForm"); f.innerHTML = "";
  for (const s of schema) {
    const lab = document.createElement("label");
    lab.title = s.help || "";
    let input;
    if (s.type === "bool") {
      lab.className = "inline";
      input = document.createElement("input"); input.type = "checkbox"; input.checked = !!values[s.key];
      lab.append(input, document.createTextNode(s.label));
    } else {
      input = document.createElement("input");
      input.type = s.type === "str" ? "text" : "number";
      if (s.type === "float") input.step = "any";
      if (s.min !== undefined) { input.min = s.min; input.max = s.max; }
      input.value = values[s.key];
      lab.append(document.createTextNode(s.label + " "));
      if (s.help) { const sm = document.createElement("small"); sm.textContent = s.help; lab.append(sm); }
      lab.append(input);
    }
    input.dataset.key = s.key; input.dataset.type = s.type;
    f.append(lab);
  }
}
$("btnSaveCfg").onclick = async () => {
  const data = {};
  $("cfgForm").querySelectorAll("input").forEach((i) => {
    data[i.dataset.key] = i.dataset.type === "bool" ? i.checked : i.value;
  });
  try { await api("/api/config", "POST", data); await loadConfig(); alert("저장/적용되었습니다."); }
  catch (e) { alert(e.message); }
};

// ---------------- 차트 ----------------
function initCharts() {
  if (!window.LightweightCharts) { $("chart").textContent = "차트 라이브러리를 불러오지 못했습니다."; return; }
  const opts = (h) => ({
    height: h, layout: { background: { color: "#161b22" }, textColor: "#8b949e" },
    grid: { vertLines: { color: "#21262d" }, horzLines: { color: "#21262d" } },
    timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#2a313c" },
    rightPriceScale: { borderColor: "#2a313c" }, crosshair: { mode: 0 },
  });
  chart = LightweightCharts.createChart($("chart"), opts($("chart").clientHeight || 380));
  candles = chart.addCandlestickSeries({ upColor: "#2ea043", downColor: "#da3633", borderVisible: false, wickUpColor: "#2ea043", wickDownColor: "#da3633" });
  eqChart = LightweightCharts.createChart($("eqChart"), opts(180));
  eqSeries = eqChart.addAreaSeries({ lineColor: "#2f81f7", topColor: "#2f81f744", bottomColor: "#2f81f705", lineWidth: 2 });
  const ro = new ResizeObserver(() => {
    chart.applyOptions({ width: $("chart").clientWidth });
    eqChart.applyOptions({ width: $("eqChart").clientWidth });
  });
  ro.observe($("chart")); ro.observe($("eqChart"));
}

function setLine(old, price, color, title) {
  if (!candles) return null;
  if (old) candles.removePriceLine(old);
  if (!price) return null;
  return candles.createPriceLine({ price, color, lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title });
}

// ---------------- 렌더 ----------------
function render(s) {
  const pill = $("statusPill");
  const connected = !!s.status && !["disconnected", "error", "stopped"].includes(s.status);
  $("connectCard").classList.toggle("connected", connected);
  if (s.status === "disconnected" || !s.status) {
    pill.textContent = "연결 안 됨"; pill.className = "pill"; return;
  }
  const statusKo = { connecting: "연결 중", monitoring: "모니터링", error: "오류", stopped: "중지됨" }[s.status] || s.status;
  pill.textContent = `${s.mode === "live" ? "MT5" : "모의"} · ${statusKo}${s.trading_enabled ? " · 자동매매 ON" : ""}`;
  pill.className = "pill " + (s.status === "error" ? "err" : s.trading_enabled ? "live" : "on");

  const a = s.account || {};
  $("kBal").textContent = fmt(a.balance) + " " + (a.currency || "");
  $("kEq").textContent = fmt(a.equity);
  const st = s.stats || {}, all = st.all || {}, today = st.today || {};
  $("kToday").textContent = fmt(today.pnl); $("kToday").className = signCls(today.pnl);
  $("kWin").textContent = all.trades ? `${pct(all.win_rate)} (${all.trades})` : "-";
  $("kPF").textContent = fmt(all.profit_factor);
  $("kR").textContent = fmt(all.avg_r);
  $("blockReason").textContent = s.block_reason ? "⛔ " + s.block_reason : "";

  // 차트
  $("chartTitle").textContent = `${s.symbol} 차트`;
  if (s.tick) $("priceNow").textContent = `Bid ${s.tick.bid}  Ask ${s.tick.ask}`;
  if (candles && s.bars && s.bars.length) {
    const key = s.bars.length + ":" + s.bars[0][0];
    const data = s.bars.map((b) => ({ time: b[0], open: b[1], high: b[2], low: b[3], close: b[4] }));
    if (key !== lastBarsKey) { candles.setData(data); lastBarsKey = key; }
    else candles.update(data[data.length - 1]);
  }
  const p = s.position;
  entryLine = setLine(entryLine, p && p.entry, "#8b949e", "진입");
  slLine = setLine(slLine, p && p.sl, "#ff7b72", "SL");

  // 신호
  const sg = s.signal || {};
  const d = sg.confirmed || 0, raw = sg.raw_dir || 0;
  $("sigDir").textContent = d === 1 ? "▲ 롱 (확정)" : d === -1 ? "▼ 숏 (확정)" : raw === 1 ? "▲ 롱 후보" : raw === -1 ? "▼ 숏 후보" : "관망";
  $("sigDir").className = "dir " + ((d || raw) === 1 ? "long" : (d || raw) === -1 ? "short" : "");
  $("sigBar").style.width = Math.round((sg.score || 0) * 100) + "%";
  const f = sg.features || {};
  $("sigInfo").textContent = `신호강도 ${fmt(sg.score)} · 확정 ${sg.count || 0}틱 · AI 상승확률 ${pct(sg.prob_up)} · AI 승리확률 ${pct(sg.prob_win)}\n`
    + `EMA갭 ${fmt(f.gap)} · 모멘텀 ${fmt(f.mom)} · 효율비 ${fmt(f.er)} · ATR ${fmt(f.atr, 5)} · 스프레드 ${fmt(f.spread_atr)}ATR`;
  if (p) {
    const side = p.side === 1 ? "BUY" : "SELL";
    $("posBox").innerHTML = `<b class="${p.side === 1 ? "pos" : "neg"}">${side}</b> ${p.volume}랏 #${p.ticket}${p.adopted ? " (인수됨)" : ""}<br>`
      + `진입 ${p.entry} · SL ${p.sl} (초기 ${p.init_sl})<br>`
      + `손익 <b class="${signCls(p.profit)}">${fmt(p.profit)}</b> · 현재 ${fmt(p.r_now)}R · 최대 ${fmt(p.mfe_r)}R · SL 잠금 ${p.locked_r === null ? "-" : fmt(p.locked_r) + "R"}<br>`
      + `파라미터 SL ${p.params.sl_atr}ATR · 트레일 ${p.params.trail_atr}ATR · 본전 ${p.params.breakeven_trigger_atr}ATR`;
  } else $("posBox").textContent = `없음 · 가상거래 학습 중 ${s.virtual_open || 0}건`;

  // AI
  const ai = s.ai || {};
  if (ai.trade_model) {
    $("aiTS").textContent = ai.trade_model.samples; $("aiTA").textContent = pct(ai.trade_model.accuracy);
    $("aiDS").textContent = ai.dir_model.samples; $("aiDA").textContent = pct(ai.dir_model.accuracy);
    $("aiRV").textContent = `${ai.real_trades} / ${ai.virtual_trades}`;
    $("aiBest").textContent = ai.best_arm ? `SL ${ai.best_arm.sl_atr} · 트레일 ${ai.best_arm.trail_atr} · 본전 ${ai.best_arm.breakeven_trigger_atr}` : "탐색 중";
    const ws = ai.trade_model.weights.slice(0, 8);
    const mx = Math.max(0.01, ...ws.map((w) => Math.abs(w.w)));
    $("aiWeights").innerHTML = ws.map((w) => `<div class="wbar"><span>${w.name}</span><div class="b ${w.w >= 0 ? "p" : "n"}" style="width:${Math.abs(w.w) / mx * 100}%"></div><span class="mono">${w.w}</span></div>`).join("");
    $("banditTbl").innerHTML = "<tr><th>SL</th><th>트레일</th><th>본전</th><th>횟수</th><th>평균R</th></tr>"
      + ai.bandit.map((b) => `<tr><td>${b.sl_atr}</td><td>${b.trail_atr}</td><td>${b.breakeven_trigger_atr}</td><td>${b.n}</td><td class="${signCls(b.mean_r)}">${b.mean_r}</td></tr>`).join("");
  }
  // 자산곡선
  if (eqSeries && s.equity_curve && s.equity_curve.length) {
    const seen = new Set(), pts = [];
    for (const [t, , eq] of s.equity_curve) if (!seen.has(t) && eq != null) { seen.add(t); pts.push({ time: t, value: eq }); }
    eqSeries.setData(pts);
  }
  // 로그
  $("logs").innerHTML = (s.logs || []).slice().reverse().map((l) =>
    `<div class="${l.level}">${tstr(l.t)} ${escapeHtml(l.msg)}</div>`).join("");
  if (Date.now() - tradesTimer > 3000) { tradesTimer = Date.now(); loadTrades(); }
}
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

const REASONS = { sl: "손절", trailing: "트레일링", reverse: "방향전환", manual: "수동", virtual: "가상", end: "종료" };
async function loadTrades() {
  try {
    const v = $("showVirtual").checked;
    const rows = await api(`/api/trades?limit=200&virtual=${v}`);
    $("tradesTbl").innerHTML = "<tr><th>종료시각</th><th>방향</th><th>랏</th><th>진입</th><th>청산</th><th>최종SL</th><th>손익</th><th>R</th><th>AI확률</th><th>사유</th></tr>"
      + rows.map((r) => `<tr><td>${tstr(r.close_time)}</td><td class="${r.side === 1 ? "pos" : "neg"}">${r.side === 1 ? "BUY" : "SELL"}</td>`
        + `<td>${r.volume || "-"}</td><td>${r.entry}</td><td>${r.exit}</td><td>${fmt(r.sl_final, 5)}</td>`
        + `<td class="${signCls(r.profit)}">${v ? "-" : fmt(r.profit)}</td><td class="${signCls(r.r_mult)}">${fmt(r.r_mult)}</td>`
        + `<td>${pct(r.prob)}</td><td>${REASONS[r.reason] || r.reason}</td></tr>`).join("");
  } catch {}
}

// ---------------- WebSocket ----------------
function connectWS() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(TOKEN)}`);
  ws.onmessage = (ev) => { try { render(JSON.parse(ev.data)); } catch (e) { console.error(e); } };
  ws.onclose = () => setTimeout(connectWS, 1500);
}

async function boot() {
  initCharts();
  try {
    const saved = JSON.parse(localStorageGet("conn") || "{}");
    if (saved.mode) $("mode").value = saved.mode;
    if (saved.symbol) $("symbol").value = saved.symbol;
    if (saved.login) $("login").value = saved.login;
    if (saved.server) $("server").value = saved.server;
    if (saved.tpath) $("tpath").value = saved.tpath;
  } catch {}
  updateModeUI();
  try {
    const meta = await api("/api/meta");
    $("servers").innerHTML = meta.servers.map((s) => `<option value="${s}">`).join("");
    if (meta.auth) { $("tokenWrap").classList.remove("hidden"); $("token").value = TOKEN; }
    await loadConfig().catch(() => {});
  } catch (e) {
    $("tokenWrap").classList.remove("hidden");
  }
  connectWS();
}
boot();
