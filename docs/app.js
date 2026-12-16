const OFFLINE_QUEUE_KEY = "wb_ghp_offline_queue_v1";
const STAGE_DRAFTS_KEY = "wb_ghp_stage_drafts_v1";
const GAS_URL_KEY = "wb_gas_url_v1";
const LOCAL_REST_TIMERS_KEY = "wb_ghp_local_rest_timers_v1";
const WAKELOCK_PREF_KEY = "wb_ghp_wakelock_v1";

// Support ?api=https://script.google.com/... query param for easy one-link coach onboarding
(function captureApiParam() {
  const params = new URLSearchParams(location.search);
  const apiParam = params.get("api");
  if (apiParam && apiParam.startsWith("https://script.google.com/")) {
    localStorage.setItem(GAS_URL_KEY, apiParam.trim());
  }
})();

// 連線網址優先使用 config.js 內固定的網址；只有 config.js 留空時，才使用瀏覽器內手動儲存的網址
function isGasUrlFixed() {
  return Boolean(String(window.WATTBIKE_GAS_URL || "").trim());
}

function getGasUrl() {
  return (String(window.WATTBIKE_GAS_URL || "").trim() || localStorage.getItem(GAS_URL_KEY) || "").trim();
}

// 預設密碼提示橫幅：訪客 / 管理員的固定密碼為刻意設定，不需每次提醒
const SHOW_DEFAULT_PW_BANNER = false;

const STATUS_LABELS = {
  scheduled: "未報到",
  height_done: "已度高・坐高",
  weight_done: "已磅重・可上機",
  room_ready: "可上機",
  testing: "測試中",
  completed: "已完成",
  dns: "缺席 (DNS)",
  dnf: "中途退出 (DNF)",
};

const PROGRESS_GROUPS = [
  { key: "need_measure", label: "未度高 / 磅重", shortLabel: "待度磅", color: "#334155", match: (a) => a.needs_anthropometry && a.flow_status !== "dns" && a.flow_status !== "dnf" && a.exec_status !== "completed" },
  { key: "not_tested", label: "未測試", shortLabel: "未測", color: "#b45309", match: (a) => a.is_ready_to_test },
  { key: "testing", label: "目前測試中", shortLabel: "測試中", color: "#0e7490", match: (a) => a.flow_status === "testing" },
  { key: "completed", label: "已完成", shortLabel: "完成", color: "#15803d", match: (a) => a.flow_status === "completed" },
  { key: "out", label: "缺席 / 中止", shortLabel: "缺止", color: "#b91c1c", match: (a) => ["dns", "dnf"].includes(a.flow_status) },
];

const state = {
  token: localStorage.getItem("wb_ghp_token") || "",
  user: null,
  sessions: [],
  allSessions: [],
  currentSessionId: Number(localStorage.getItem("wb_ghp_session_id")) || null,
  board: null,
  activeTab: "dashboard",
  dashGroup: "ALL",
  batchFilter: "ALL",
  searchText: "",
  selectedAthleteA: null,
  selectedAthleteB: null,
  testingScope: "mine",
  collapsedExecs: {},
  selectedStagePerExec: {},
  stageDrafts: JSON.parse(localStorage.getItem(STAGE_DRAFTS_KEY) || "{}"),
  localRestTimers: JSON.parse(localStorage.getItem(LOCAL_REST_TIMERS_KEY) || "{}"),
  offlineQueue: JSON.parse(localStorage.getItem(OFFLINE_QUEUE_KEY) || "[]"),
  soundEnabled: true,
  wakeLockEnabled: localStorage.getItem(WAKELOCK_PREF_KEY) !== "0",
  alertedTimers: new Set(),
  athletesAll: [],
  inFlightWrites: 0,
};

// ---------------- Utilities ----------------
function esc(val) {
  if (val === null || val === undefined) return "";
  return String(val)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function toast(msg, type = "info") {
  const el = document.createElement("div");
  el.className = `toast ${type === "ok" ? "ok" : type === "err" ? "err" : ""}`;
  el.textContent = msg;
  document.getElementById("toast-container").appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

let sharedAudioCtx = null;
let wakeLockSentinel = null;

function unlockAudio() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
    if (sharedAudioCtx.state === "suspended") sharedAudioCtx.resume().catch(() => {});
    return sharedAudioCtx;
  } catch (_) {
    return null;
  }
}

function playTone(freq = 880, durationMs = 180, delayMs = 0, volume = 0.24) {
  try {
    const ctx = unlockAudio();
    if (!ctx) return;
    const startAt = ctx.currentTime + delayMs / 1000;
    const stopAt = startAt + durationMs / 1000;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, startAt);
    gain.gain.setValueAtTime(volume, startAt);
    gain.gain.exponentialRampToValueAtTime(0.0001, stopAt);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startAt);
    osc.stop(stopAt + 0.02);
  } catch (_) {}
}

function beep(freq = 880, durationMs = 180) {
  if (!state.soundEnabled) return;
  playTone(freq, durationMs, 0, 0.2);
}

function safeVibrate(pattern) {
  try {
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
    navigator.vibrate?.(pattern);
  } catch (_) {}
}

function playTimerAlert(kind) {
  if (kind === "pre10") {
    if (state.soundEnabled) {
      playTone(740, 160, 0, 0.24);
      playTone(740, 160, 220, 0.24);
    }
    safeVibrate([120, 80, 120]);
  } else if (kind === "tick321") {
    if (state.soundEnabled) {
      playTone(880, 110, 0, 0.22);
    }
    safeVibrate(60);
  } else if (kind === "done") {
    if (state.soundEnabled) {
      playTone(880, 160, 0, 0.28);
      playTone(1175, 180, 190, 0.28);
      playTone(1568, 280, 400, 0.3);
    }
    safeVibrate([220, 100, 220, 100, 350]);
  }
}

function saveLocalRestTimers() {
  try {
    localStorage.setItem(LOCAL_REST_TIMERS_KEY, JSON.stringify(state.localRestTimers));
  } catch (_) {}
}

function getActiveRestInfo(occ, stagesMeta = []) {
  if (!occ) return null;
  const execId = occ.execution_id;
  if (occ.exec_status === "completed" || occ.flow_status === "dnf") {
    if (state.localRestTimers[execId]) {
      delete state.localRestTimers[execId];
      saveLocalRestTimers();
    }
    return null;
  }
  const local = state.localRestTimers[execId];
  const results = [...(occ.stage_results || [])].sort((a, b) => Number(a.stage_order) - Number(b.stage_order));
  if (local) {
    const localSr = results.find((s) => Number(s.stage_order) === Number(local.stageOrder));
    if (localSr?.rest_ends_at && local.optimistic) {
      local.endsAt = localSr.rest_ends_at;
      local.optimistic = false;
      saveLocalRestTimers();
    }
  }
  for (let i = results.length - 1; i >= 0; i--) {
    const s = results[i];
    const order = Number(s.stage_order);
    const meta = stagesMeta.find((m) => Number(m.stage_order) === order);
    if (!meta || Number(meta.rest_after_sec) <= 0) continue;
    const endsAt = s.rest_ends_at || (local && Number(local.stageOrder) === order ? local.endsAt : null);
    if (!endsAt) continue;
    const laterStarted = results.some((o) => Number(o.stage_order) > order && (o.rest_started_at != null || o.stage_status === "completed"))
      || (local && Number(local.stageOrder) > order);
    if (laterStarted) continue;
    return {
      stageOrder: order,
      stageName: meta.stage_name || s.stage_key,
      endsAt,
      rem: secondsUntil(endsAt),
      stageSaved: s.stage_status === "completed",
    };
  }
  return null;
}

function hasActiveRestTimer() {
  if (state.activeTab !== "station-d" || !state.board) return false;
  const stagesMeta = state.board.stages || [];
  return (state.board.athletes || []).some((a) => {
    if (a.exec_status !== "in_progress") return false;
    const info = getActiveRestInfo(a, stagesMeta);
    return Boolean(info && secondsUntil(info.endsAt) > -30);
  });
}

async function syncWakeLock() {
  if (!("wakeLock" in navigator)) return;
  const needLock = state.wakeLockEnabled && !document.hidden && hasActiveRestTimer();
  if (needLock) {
    if (!wakeLockSentinel) {
      try {
        wakeLockSentinel = await navigator.wakeLock.request("screen");
        wakeLockSentinel.addEventListener("release", () => { wakeLockSentinel = null; });
      } catch (_) {}
    }
  } else if (wakeLockSentinel) {
    try { await wakeLockSentinel.release(); } catch (_) {}
    wakeLockSentinel = null;
  }
}

function formatSeconds(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function secondsUntil(isoStr) {
  if (!isoStr) return 0;
  return Math.ceil((new Date(isoStr).getTime() - Date.now()) / 1000);
}

function saveDrafts() {
  localStorage.setItem(STAGE_DRAFTS_KEY, JSON.stringify(state.stageDrafts));
}

function queueOffline(action, payload) {
  state.offlineQueue.push({ id: Date.now() + Math.random(), action, payload, queuedAt: new Date().toISOString() });
  localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(state.offlineQueue));
  updateOfflineBadge();
}

function updateOfflineBadge() {
  const badge = document.getElementById("offline-badge");
  const cnt = document.getElementById("offline-count");
  if (!badge || !cnt) return;
  cnt.textContent = String(state.offlineQueue.length);
  badge.classList.toggle("hidden", state.offlineQueue.length === 0);
}

async function flushOfflineQueue() {
  if (!state.offlineQueue.length || !state.token || !getGasUrl()) return;
  const remaining = [];
  let synced = 0;
  for (const item of state.offlineQueue) {
    try {
      await gasApi(item.action, item.payload);
      synced++;
    } catch (err) {
      if (err.status === 409) synced++;
      else remaining.push(item);
    }
  }
  state.offlineQueue = remaining;
  localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(remaining));
  updateOfflineBadge();
  if (synced > 0) {
    toast(`已自動補傳 ${synced} 筆離線紀錄至 Google Sheets`, "ok");
    await loadBoard();
  }
}

async function gasApi(action, payload = {}) {
  const url = getGasUrl();
  if (!url) throw new Error("請先設定 Google Apps Script 網頁應用程式網址");
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ action, token: state.token, ...payload }),
  });
  const data = await res.json();
  if (data.status === 401) {
    logout();
    throw new Error(data.detail || "登入已逾時，請重新登入");
  }
  if (data.ok === false) {
    const err = new Error(data.detail || "操作失敗");
    err.status = data.status || 400;
    throw err;
  }
  return data;
}

async function withBusy(btn, busyText, fn) {
  if (btn && btn.dataset.busy === "1") return;
  const origText = btn ? btn.textContent : "";
  if (btn) {
    btn.dataset.busy = "1";
    btn.disabled = true;
    btn.classList.add("is-busy");
    if (busyText) btn.textContent = busyText;
  }
  state.inFlightWrites += 1;
  try {
    return await fn();
  } finally {
    state.inFlightWrites = Math.max(0, state.inFlightWrites - 1);
    if (btn) {
      btn.dataset.busy = "0";
      btn.disabled = false;
      btn.classList.remove("is-busy");
      if (busyText && btn.isConnected) btn.textContent = origText;
    }
  }
}

function isUserActivelyTyping() {
  const el = document.activeElement;
  return Boolean(el && ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) && el.closest("#main-content"));
}

// ---------------- Auth & Boot ----------------
async function bootstrap() {
  updateOfflineBadge();
  const hasUrl = Boolean(getGasUrl());
  document.getElementById("gas-url-panel").classList.toggle("hidden", hasUrl);
  document.getElementById("gas-url-input").value = getGasUrl();
  document.getElementById("edit-gas-url-link").parentElement.classList.toggle("hidden", isGasUrlFixed());

  if (!state.token || !hasUrl) {
    showLogin();
    return;
  }
  try {
    const me = await gasApi("me");
    state.user = me.user;
    await enterApp();
  } catch (_) {
    showLogin();
  }
}

function showLogin() {
  document.getElementById("login-screen").classList.remove("hidden");
  document.getElementById("app-shell").classList.add("hidden");
}

function logout() {
  state.token = "";
  state.user = null;
  localStorage.removeItem("wb_ghp_token");
  showLogin();
}

async function enterApp() {
  document.getElementById("login-screen").classList.add("hidden");
  document.getElementById("app-shell").classList.remove("hidden");
  const isAdmin = state.user.role === "admin";
  document.getElementById("user-display-name").textContent = state.user.display_name;
  document.getElementById("user-role-badge").textContent = isAdmin ? "管理員" : "教練";
  document.getElementById("admin-tab-btn").classList.toggle("hidden", !isAdmin);
  document.getElementById("default-pw-banner").classList.add("hidden");
  if (!isAdmin && state.activeTab === "admin") state.activeTab = "dashboard";

  await loadSessions();
  await loadBoard();
  flushOfflineQueue();
  renderCurrentTab();
}

async function loadSessions() {
  const res = await gasApi("list_sessions");
  state.allSessions = res.sessions || [];
  state.sessions = state.allSessions.filter((s) => s.status !== "archived");
  if (!state.sessions.length && state.allSessions.length) {
    state.sessions = [state.allSessions[0]];
  }
  if (!state.currentSessionId || !state.sessions.some((s) => s.id === state.currentSessionId)) {
    const active = state.sessions.find((s) => s.status === "active") || state.sessions[0];
    state.currentSessionId = active ? active.id : null;
    if (state.currentSessionId) localStorage.setItem("wb_ghp_session_id", String(state.currentSessionId));
  }
  const sel = document.getElementById("session-select");
  sel.innerHTML = state.sessions
    .map((s) => `<option value="${s.id}" ${s.id === state.currentSessionId ? "selected" : ""}>${esc(s.session_date)}｜${esc(s.title)} (${s.completed_count}/${s.athlete_count})</option>`)
    .join("");
}

async function loadBoard() {
  if (!state.currentSessionId) return;
  const badge = document.getElementById("ws-badge");
  try {
    state.board = await gasApi("get_board", { session_id: state.currentSessionId });
    const stagesMeta = state.board.stages || [];
    (state.board.athletes || []).forEach((a) => {
      if (a.execution_id && state.localRestTimers[a.execution_id]) {
        getActiveRestInfo(a, stagesMeta);
      }
    });
    syncWakeLock();
    if (badge) badge.classList.add("hidden");
  } catch (err) {
    if (badge) {
      badge.className = "badge badge-offline";
      badge.textContent = "○ 同步異常";
      badge.classList.remove("hidden");
    }
    throw err;
  }
}

// ---------------- Filtering & Tabs ----------------
function getFilteredAthletes() {
  if (!state.board) return [];
  const q = state.searchText.trim().toLowerCase();
  return state.board.athletes.filter((a) => {
    if (state.batchFilter !== "ALL" && String(a.batch_id || "NONE") !== state.batchFilter) return false;
    if (q && !a.name.toLowerCase().includes(q) && !a.squad_code.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderFilterBar() {
  const batches = state.board?.batches || [];
  return `
    <div class="card filter-bar" style="margin-bottom:12px;">
      <select id="filter-batch" class="input filter-batch" aria-label="篩選組別">
        <option value="ALL">全部組別 (${state.board?.athletes.length || 0}人)</option>
        ${batches.map((b) => `<option value="${esc(b.id)}" ${state.batchFilter === String(b.id) ? "selected" : ""}>${esc(b.scheduled_time)} ${esc(b.batch_name)}</option>`).join("")}
      </select>
      <input id="filter-search" class="input filter-search" type="search" placeholder="搜尋編號/姓名" aria-label="搜尋編號或姓名" value="${esc(state.searchText)}" />
      <button type="button" class="btn btn-outline btn-sm filter-sync" id="manual-refresh-btn" title="重新同步" aria-label="重新同步"><span aria-hidden="true">↻</span><span class="sync-label"> 重新同步</span></button>
    </div>
  `;
}

function bindFilterBarEvents() {
  const search = document.getElementById("filter-search");
  const batch = document.getElementById("filter-batch");
  const ref = document.getElementById("manual-refresh-btn");
  if (search) search.oninput = (e) => { state.searchText = e.target.value; renderCurrentTab(); const inp = document.getElementById("filter-search"); if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); } };
  if (batch) batch.onchange = (e) => { state.batchFilter = e.target.value; renderCurrentTab(); };
  if (ref) ref.onclick = async () => { await loadBoard(); renderCurrentTab(); toast("已同步 Google Sheets 最新數據", "ok"); };
}

function switchTab(tab) {
  document.querySelectorAll("#main-tabs .tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  state.activeTab = tab;
  renderCurrentTab();
  syncWakeLock();
}

function renderCurrentTab() {
  const container = document.getElementById("main-content");
  if (!state.board && state.activeTab !== "history" && state.activeTab !== "admin") {
    container.innerHTML = `<div class="card">尚未建立測試場次，請先至「管理」建立場次。</div>`;
    return;
  }
  switch (state.activeTab) {
    case "dashboard": renderDashboard(container); break;
    case "station-a": renderStationA(container); break;
    case "station-b": renderStationB(container); break;
    case "station-d": renderStationD(container); break;
    case "history": renderHistoryTab(container); break;
    case "admin": renderAdminTab(container); break;
  }
}

// ---------------- Tab 1: Progress Dashboard ----------------
function restoreStatusFor(a) {
  if (a.weight_kg != null) return "weight_done";
  if (a.height_cm != null) return "height_done";
  return "scheduled";
}

function athleteProgressMeta(a) {
  const parts = [`身高 ${a.height_cm ?? "-"} / 坐高 ${a.sitting_height_cm ?? "-"} cm`, `體重 <b>${a.weight_kg ?? "-"}</b> kg`];
  if (a.flow_status === "testing") {
    const resting = a.stage_results.find((s) => s.stage_status === "resting");
    const done = a.stage_results.filter((s) => s.stage_status === "completed").length;
    const total = state.board?.stages?.length || 4;
    let txt = `<b>${esc(a.active_coach_name || "教練")}</b> · ${esc(a.bike_model)} · ${done}/${total} 段`;
    if (resting?.rest_ends_at) {
      txt += ` · <span class="badge badge-warn" data-countdown-ends="${esc(resting.rest_ends_at)}">休 ${formatSeconds(secondsUntil(resting.rest_ends_at))}</span>`;
    }
    parts.push(txt);
  }
  if (a.flow_status === "completed") {
    const s1 = a.stage_results.find((s) => s.stage_key === "10s_1");
    const s4 = a.stage_results.find((s) => s.stage_key === "5min");
    parts.push(`10s(1) Peak <b>${s1?.peak_w_per_kg ?? "-"}</b> W/kg · 5min Avg <b>${s4?.avg_w_per_kg ?? "-"}</b> W/kg`);
  }
  if (a.flow_status === "dnf" && a.dnf_reason) parts.push(`中止原因：${esc(a.dnf_reason)}`);
  return parts.join(" ｜ ");
}

function renderDashboard(container) {
  const list = state.board.athletes;
  const groupCounts = Object.fromEntries(PROGRESS_GROUPS.map((g) => [g.key, list.filter(g.match).length]));
  const activeTotal = list.length - groupCounts.out;
  const pct = activeTotal > 0 ? Math.round((groupCounts.completed / activeTotal) * 100) : 0;

  const activeGroup = PROGRESS_GROUPS.find((g) => g.key === state.dashGroup);
  const filtered = getFilteredAthletes().filter((a) => !activeGroup || activeGroup.match(a));
  const batches = state.board.batches || [];
  const activeTesting = list.filter((a) => a.flow_status === "testing");
  const totalStages = state.board.stages?.length || 4;

  const batchBlocks = batches
    .map((b) => {
      const members = filtered.filter((a) => (a.batch_id ?? null) === b.id);
      if (!members.length) return "";
      const all = list.filter((a) => (a.batch_id ?? null) === b.id);
      const done = all.filter((a) => ["completed", "dns", "dnf"].includes(a.flow_status)).length;
      const bPct = all.length ? Math.round((done / all.length) * 100) : 0;
      return `
        <div class="card batch-card">
          <div class="row-between">
            <h3 style="margin:0;">${esc(b.scheduled_time)} ${esc(b.batch_name)}</h3>
            <span style="font-size:13px; font-weight:700; color:#475569;">完成 ${done} / ${all.length}</span>
          </div>
          <div class="progress-track" style="margin:8px 0 4px;"><div class="progress-fill" style="width:${bPct}%;"></div></div>
          ${members.map((a) => {
            let chipLabel = STATUS_LABELS[a.flow_status] || a.flow_status;
            let chipClass = `st-${esc(a.flow_status)}`;
            if (a.needs_anthropometry && a.flow_status !== "dns" && a.flow_status !== "dnf" && a.flow_status !== "completed") {
              chipLabel = a.height_cm == null ? "未度高" : "未磅重";
            } else if (a.is_ready_to_test) {
              chipLabel = "未測試 (已就緒)";
            }
            return `
              <div class="ath-line">
                <div class="who"><b>#${esc(a.squad_code)} ${esc(a.name)}</b>${a.english_name ? ` <small style="color:#475569;">${esc(a.english_name)}</small>` : ""} <small style="color:#64748b;">${esc(a.gender)} · ${esc(a.squad_group)}</small></div>
                <div class="meta">${athleteProgressMeta(a)}</div>
                <div class="act">
                  <span class="status-chip ${chipClass}">${chipLabel}</span>
                  ${state.user?.role === "admin" && ["scheduled", "height_done", "weight_done", "room_ready"].includes(a.flow_status)
                    ? `<button type="button" class="btn btn-outline btn-sm" data-mark-dns="${a.athlete_id}">缺席</button>`
                    : state.user?.role === "admin" && a.flow_status === "dns"
                      ? `<button type="button" class="btn btn-outline btn-sm" data-undo-dns="${a.athlete_id}:${restoreStatusFor(a)}">取消缺席</button>`
                      : ""}
                </div>
              </div>
            `;
          }).join("")}
        </div>
      `;
    })
    .join("");

  container.innerHTML = `
    <div class="card" style="margin-bottom:12px;">
      <div class="row-between">
        <h3 style="margin:0;">整體進度</h3>
        <span style="font-weight:800; font-size:18px; color:#15803d;">${groupCounts.completed} / ${activeTotal} 已完成 (${pct}%)</span>
      </div>
      <div class="progress-track" style="margin-top:8px; height:14px;"><div class="progress-fill" style="width:${pct}%;"></div></div>
    </div>

    <div class="pipeline" style="margin-bottom:12px;">
      <button type="button" class="pipe-card ${state.dashGroup === "ALL" ? "active" : ""}" data-dash-group="ALL">
        <div class="stat-label"><span class="lbl-full">全部</span><span class="lbl-short">全部</span></div><div class="pipe-num">${list.length}</div>
      </button>
      ${PROGRESS_GROUPS.map((g) => `
        <button type="button" class="pipe-card ${state.dashGroup === g.key ? "active" : ""}" data-dash-group="${g.key}">
          <div class="stat-label"><span class="lbl-full">${g.label}</span><span class="lbl-short">${g.shortLabel}</span></div><div class="pipe-num" style="color:${g.color};">${groupCounts[g.key]}</div>
        </button>
      `).join("")}
    </div>

    <div class="card" style="margin-bottom:12px;">
      <div class="row-between" style="margin-bottom:8px;">
        <h3 style="margin:0;">目前測試中名單 (${activeTesting.length})</h3>
        <button type="button" class="btn btn-outline btn-sm" data-goto-bikes="1">前往 Wattbike 測試 →</button>
      </div>
      ${activeTesting.length ? `
        <div class="bike-strip">
          ${activeTesting.map((a) => {
            const resting = a.stage_results.find((s) => s.stage_status === "resting");
            const cur = state.board.stages.find((s) => Number(s.stage_order) === a.current_stage_order);
            const done = a.stage_results.filter((s) => s.stage_status === "completed").length;
            return `
              <button type="button" class="testing-pill ${resting ? "resting" : ""}" data-goto-bikes="1">
                <div class="row-between" style="width:100%;">
                  <b>#${esc(a.squad_code)} ${esc(a.name)}</b>
                  <small class="badge st-scheduled">${esc(a.bike_model)}</small>
                </div>
                <div style="font-size:12px; color:#475569;">教練：<b>${esc(a.active_coach_name || "未指定")}</b></div>
                <div style="font-size:12px;">${resting?.rest_ends_at
                  ? `<span data-countdown-ends="${esc(resting.rest_ends_at)}">休 ${formatSeconds(secondsUntil(resting.rest_ends_at))}</span>`
                  : `${esc(cur?.stage_name || "")}`} · ${done}/${totalStages}</div>
              </button>
            `;
          }).join("")}
        </div>
      ` : `<div style="font-size:13px; color:#64748b;">目前未有運動員進行中（尚有 <b>${groupCounts.not_tested}</b> 人已完成度高・磅重等待測試）</div>`}
    </div>

    ${renderFilterBar()}
    ${batchBlocks || `<div class="card" style="color:#64748b;">沒有符合條件的運動員</div>`}
  `;

  bindFilterBarEvents();
  container.querySelectorAll("[data-dash-group]").forEach((btn) => {
    btn.onclick = () => { state.dashGroup = btn.dataset.dashGroup; renderDashboard(container); };
  });
  container.querySelectorAll("[data-goto-bikes]").forEach((btn) => {
    btn.onclick = () => switchTab("station-d");
  });
  container.querySelectorAll("[data-mark-dns]").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm("確定標記此運動員為缺席？")) return;
      await gasApi("dispatch", { session_id: state.currentSessionId, athlete_id: Number(btn.dataset.markDns), flow_status: "dns" });
      await loadBoard();
      renderCurrentTab();
    };
  });
  container.querySelectorAll("[data-undo-dns]").forEach((btn) => {
    btn.onclick = async () => {
      const [aid, restore] = btn.dataset.undoDns.split(":");
      await gasApi("dispatch", { session_id: state.currentSessionId, athlete_id: Number(aid), flow_status: restore });
      await loadBoard();
      renderCurrentTab();
    };
  });
}

// ---------------- Tab 2: Height + Sitting Height (度高) ----------------
function renderStationA(container) {
  const list = getFilteredAthletes();
  const sel = list.find((a) => a.athlete_id === state.selectedAthleteA) || state.board.athletes.find((a) => a.athlete_id === state.selectedAthleteA) || list[0];
  if (sel) state.selectedAthleteA = sel.athlete_id;

  container.innerHTML = `
    ${renderFilterBar()}
    <div class="grid-2">
      <div class="card stack-sm pick-list">
        <div class="row-between">
          <h3 style="margin:0;">度高</h3>
          <span class="badge st-height_done">待量度 ${list.filter((a) => a.height_cm == null || a.sitting_height_cm == null).length} 人</span>
        </div>
        ${list.map((a) => `
          <button type="button" class="athlete-row-btn ${sel?.athlete_id === a.athlete_id ? "selected" : ""}" data-pick-a="${a.athlete_id}">
            <div>
              <div><b>#${esc(a.squad_code)} ${esc(a.name)}</b> <small style="color:#64748b;">(${esc(a.batch_name || "")} ${esc(a.scheduled_time || "")})</small></div>
              <div style="font-size:12px; color:#475569;">身高: ${a.height_cm ?? "未輸入"} cm ｜ 坐高: ${a.sitting_height_cm ?? "未輸入"} cm</div>
            </div>
            <span class="status-chip ${a.height_cm != null && a.sitting_height_cm != null ? "st-completed" : "st-scheduled"}">${a.height_cm != null && a.sitting_height_cm != null ? "已量度" : "待量度"}</span>
          </button>
        `).join("")}
      </div>

      <div class="card stack-md entry-panel">
        ${sel ? `
          <div class="row-between">
            <div>
              <h2 style="margin:0;">${esc(sel.name)} <small style="color:#64748b;">#${esc(sel.squad_code)}</small></h2>
              <div style="font-size:13px; color:#475569;">${esc(sel.gender)} ｜ ${esc(sel.squad_group)} ｜ ${esc(sel.batch_name || "")} ${esc(sel.scheduled_time || "")}</div>
            </div>
            <span class="status-chip st-${esc(sel.flow_status)}">${STATUS_LABELS[sel.flow_status]}</span>
          </div>
          <form id="station-a-form" class="stack-md">
            <label class="field">
              <span>站立身高 Height (cm)</span>
              <input id="inp-height" class="input-lg" type="number" step="0.1" inputmode="decimal" value="${sel.height_cm ?? ""}" placeholder="例如 172.5" required />
            </label>
            <label class="field">
              <span>90° 坐高 Sitting Height (cm) — 只供紀錄，不顯示於測試頁</span>
              <input id="inp-sitting" class="input-lg" type="number" step="0.1" inputmode="decimal" value="${sel.sitting_height_cm ?? ""}" placeholder="例如 90.2" required />
            </label>
            <button type="submit" id="save-height-btn" class="btn btn-primary btn-lg">儲存身高及坐高 (並跳至下一位)</button>
          </form>
        ` : `<p>沒有符合篩選條件的運動員</p>`}
      </div>
    </div>
  `;

  bindFilterBarEvents();
  container.querySelectorAll("[data-pick-a]").forEach((btn) => {
    btn.onclick = () => { state.selectedAthleteA = Number(btn.dataset.pickA); renderStationA(container); };
  });

  const form = document.getElementById("station-a-form");
  if (form && sel) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const saveBtn = document.getElementById("save-height-btn");
      await withBusy(saveBtn, "儲存中...", async () => {
        const payload = {
          session_id: state.currentSessionId,
          athlete_id: sel.athlete_id,
          height_cm: Number(document.getElementById("inp-height").value),
          sitting_height_cm: Number(document.getElementById("inp-sitting").value),
          expected_version: sel.measurement_version ?? 1,
        };
        try {
          await gasApi("save_height", payload);
          toast(`已儲存 ${sel.name} 身高及坐高`, "ok");
          await loadBoard();
          const nextPending = state.board.athletes.find((a) => (a.height_cm == null || a.sitting_height_cm == null) && (state.batchFilter === "ALL" || String(a.batch_id) === state.batchFilter));
          if (nextPending) state.selectedAthleteA = nextPending.athlete_id;
          renderStationA(container);
        } catch (err) {
          if (err.status === 409) {
            toast(err.message, "err");
            await loadBoard();
            renderStationA(container);
          } else if (!navigator.onLine || err.message.includes("Failed to fetch")) {
            queueOffline("save_height", payload);
            toast("網絡離線，已暫存至本地待自動同步", "info");
          } else {
            toast(err.message, "err");
          }
        }
      });
    };
  }
}

// ---------------- Tab 3: Weight (磅重 — 極簡無配阻顯示) ----------------
function renderStationB(container) {
  const list = [...getFilteredAthletes()].sort((a, b) => {
    const rank = (x) => (x.weight_kg == null && x.height_cm != null ? 0 : x.weight_kg == null ? 1 : 2);
    return rank(a) - rank(b);
  });
  const sel = list.find((a) => a.athlete_id === state.selectedAthleteB) || state.board.athletes.find((a) => a.athlete_id === state.selectedAthleteB) || list[0];
  if (sel) state.selectedAthleteB = sel.athlete_id;

  container.innerHTML = `
    ${renderFilterBar()}
    <div class="grid-2">
      <div class="card stack-sm pick-list">
        <div class="row-between">
          <h3 style="margin:0;">磅重</h3>
          <span class="badge st-weight_done">待磅重 ${list.filter((a) => a.weight_kg == null).length} 人</span>
        </div>
        ${list.map((a) => `
          <button type="button" class="athlete-row-btn ${sel?.athlete_id === a.athlete_id ? "selected" : ""}" data-pick-b="${a.athlete_id}">
            <div>
              <div><b>#${esc(a.squad_code)} ${esc(a.name)}</b> <small>(${esc(a.gender)})</small></div>
              <div style="font-size:12px; color:#475569;">身高: ${a.height_cm ?? "未度高"} cm ｜ 體重: <b>${a.weight_kg ?? "待磅重"} kg</b></div>
            </div>
            <span class="status-chip ${a.weight_kg != null ? "st-completed" : a.height_cm != null ? "st-height_done" : "st-scheduled"}">
              ${a.weight_kg != null ? "已磅重" : a.height_cm != null ? "已度高・待磅重" : "未度高"}
            </span>
          </button>
        `).join("")}
      </div>

      <div class="card stack-md entry-panel">
        ${sel ? `
          <div class="row-between">
            <div>
              <h2 style="margin:0;">${esc(sel.name)} <small style="color:#64748b;">#${esc(sel.squad_code)} (${esc(sel.gender)})</small></h2>
              <div style="font-size:13px; color:#475569;">${esc(sel.squad_group)} ｜ 身高：${sel.height_cm ?? "未量度"} cm</div>
            </div>
            <span class="status-chip st-${esc(sel.flow_status)}">${STATUS_LABELS[sel.flow_status]}</span>
          </div>

          <form id="station-b-form" class="stack-md">
            <label class="field">
              <span>實測體重 Weight (kg)</span>
              <input id="inp-weight" class="input-lg" type="number" step="0.1" inputmode="decimal" value="${sel.weight_kg ?? ""}" placeholder="例如 56.4" required />
            </label>
            <button type="submit" id="save-weight-btn" class="btn btn-primary btn-lg">儲存體重 (並跳至下一位)</button>
          </form>
        ` : `<p>沒有符合篩選條件的運動員</p>`}
      </div>
    </div>
  `;

  bindFilterBarEvents();
  container.querySelectorAll("[data-pick-b]").forEach((btn) => {
    btn.onclick = () => { state.selectedAthleteB = Number(btn.dataset.pickB); renderStationB(container); };
  });

  const form = document.getElementById("station-b-form");
  if (form && sel) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const saveBtn = document.getElementById("save-weight-btn");
      await withBusy(saveBtn, "儲存中...", async () => {
        const weight_kg = Number(document.getElementById("inp-weight").value);
        const payload = {
          session_id: state.currentSessionId,
          athlete_id: sel.athlete_id,
          weight_kg,
          expected_version: sel.measurement_version ?? 1,
        };
        try {
          await gasApi("save_weight", payload);
          toast(`已儲存 ${sel.name} 體重 (${weight_kg} kg)`, "ok");
          await loadBoard();
          const nextPending = state.board.athletes.find((a) => a.weight_kg == null && a.height_cm != null && (state.batchFilter === "ALL" || String(a.batch_id) === state.batchFilter))
            || state.board.athletes.find((a) => a.weight_kg == null && (state.batchFilter === "ALL" || String(a.batch_id) === state.batchFilter));
          if (nextPending) state.selectedAthleteB = nextPending.athlete_id;
          renderStationB(container);
        } catch (err) {
          if (err.status === 409) {
            toast(err.message, "err");
            await loadBoard();
            renderStationB(container);
          } else if (!navigator.onLine || err.message.includes("Failed to fetch")) {
            queueOffline("save_weight", payload);
            toast("網絡離線，體重已暫存等待同步", "info");
          } else {
            toast(err.message, "err");
          }
        }
      });
    };
  }
}

// ---------------- Tab 4: Wattbike Testing (Ready Queue + Collapsible Cards) ----------------
function renderStationD(container) {
  const stagesMeta = state.board.stages || [];
  const allFiltered = getFilteredAthletes();
  const readyList = allFiltered.filter((a) => a.is_ready_to_test);
  const allTesting = state.board.athletes.filter((a) => a.exec_status === "in_progress");
  const myTesting = allTesting.filter((a) => a.active_coach_id === state.user?.id);
  const shownTesting = state.testingScope === "all" ? allTesting : (myTesting.length || state.testingScope === "mine" ? myTesting : allTesting);

  const sortedForBar = [...shownTesting].sort((a, b) => {
    const ra = getActiveRestInfo(a, stagesMeta);
    const rb = getActiveRestInfo(b, stagesMeta);
    if (ra && !rb) return -1;
    if (!ra && rb) return 1;
    if (ra && rb) return ra.rem - rb.rem;
    return 0;
  });

  const wakeSupported = "wakeLock" in navigator;
  const stickyTimerBarHtml = shownTesting.length ? `
    <div class="sticky-timer-bar" aria-label="進行中測試倒數總覽">
      <div class="timer-nav-strip">
        ${sortedForBar.map((occ) => {
          const info = getActiveRestInfo(occ, stagesMeta);
          if (info) {
            const cls = info.rem <= 0 ? "is-ready" : info.rem <= 10 ? "is-urgent" : "is-resting";
            const txt = info.rem <= 0 ? "可開波 ✓" : `休 ${formatSeconds(info.rem)}`;
            return `<button type="button" class="timer-nav-pill ${cls}" data-jump-exec="${esc(occ.execution_id)}"><span>#${esc(occ.squad_code)} ${esc(occ.name)}</span><span data-countdown-ends="${esc(info.endsAt)}" data-pill-mode="short">${txt}</span></button>`;
          }
          const done = occ.stage_results.filter((x) => x.stage_status === "completed").length;
          return `<button type="button" class="timer-nav-pill" data-jump-exec="${esc(occ.execution_id)}"><span>#${esc(occ.squad_code)} ${esc(occ.name)}</span><span>${done}/${stagesMeta.length} 段</span></button>`;
        }).join("")}
      </div>
      ${wakeSupported ? `<button type="button" class="btn btn-outline btn-sm wakelock-btn" id="wakelock-toggle-btn" title="倒數期間防止手機自動鎖屏">${state.wakeLockEnabled ? "🔆 防鎖屏：開" : "🌙 防鎖屏：關"}</button>` : ""}
    </div>
  ` : "";

  container.innerHTML = `
    ${renderFilterBar()}

    <div class="card stack-sm" style="margin-bottom:14px;">
      <div class="row-between">
        <div>
          <h3 style="margin:0;">已準備好測試（已完成度高・坐高及磅重：${readyList.length} 人）</h3>
          <div style="font-size:12px; color:#64748b;">點選運動員並選擇 Wattbike Pro / Trainer 即開始測試</div>
        </div>
      </div>
      ${readyList.length ? `
        <div class="ready-grid">
          ${readyList.map((a) => `
            <button type="button" class="ready-chip" data-pick-ready="${a.athlete_id}">
              <b>#${esc(a.squad_code)} ${esc(a.name)}</b>
              <span class="sub">${esc(a.batch_name || "")} ${esc(a.scheduled_time || "")} · ${esc(a.gender)} · <b>${a.weight_kg} kg</b></span>
            </button>
          `).join("")}
        </div>
      ` : `<div style="font-size:13px; color:#64748b;">目前沒有已就緒的待測運動員（須先完成「度高」及「磅重」）。</div>`}
    </div>

    <div class="row-between" style="margin-bottom:10px;">
      <div class="scope-toggle">
        <button type="button" class="${state.testingScope === "mine" ? "active" : ""}" data-scope="mine">我負責緊 (${myTesting.length})</button>
        <button type="button" class="${state.testingScope === "all" ? "active" : ""}" data-scope="all">全部測試中 (${allTesting.length})</button>
      </div>
      <div class="row-wrap">
        <button type="button" class="btn btn-outline btn-sm" id="collapse-all-btn">全部收合</button>
        <button type="button" class="btn btn-outline btn-sm" id="expand-all-btn">全部展開</button>
      </div>
    </div>

    ${stickyTimerBarHtml}

    ${shownTesting.length ? `
      <div class="grid-bikes">
        ${shownTesting.map((occ) => renderTestingCard(occ, stagesMeta)).join("")}
      </div>
    ` : `
      <div class="card" style="color:#64748b;">
        ${state.testingScope === "mine" && allTesting.length > 0
          ? `你目前未開啟測試卡片（場內尚有 <b>${allTesting.length}</b> 位運動員由其他教練測試中，可切換「全部測試中」查看）。`
          : `目前未有測試中運動員，請從上方「已準備好測試」名單點選運動員開始。`}
      </div>
    `}
  `;

  bindFilterBarEvents();

  container.querySelectorAll("[data-pick-ready]").forEach((btn) => {
    btn.onclick = () => {
      const ath = state.board.athletes.find((a) => a.athlete_id === Number(btn.dataset.pickReady));
      if (ath) openStartModelModal(ath, container);
    };
  });

  container.querySelectorAll("[data-scope]").forEach((btn) => {
    btn.onclick = () => { state.testingScope = btn.dataset.scope; renderStationD(container); };
  });

  document.getElementById("collapse-all-btn").onclick = () => {
    shownTesting.forEach((o) => { state.collapsedExecs[o.execution_id] = true; });
    renderStationD(container);
  };
  document.getElementById("expand-all-btn").onclick = () => {
    shownTesting.forEach((o) => { state.collapsedExecs[o.execution_id] = false; });
    renderStationD(container);
  };

  const wakeBtn = document.getElementById("wakelock-toggle-btn");
  if (wakeBtn) {
    wakeBtn.onclick = () => {
      state.wakeLockEnabled = !state.wakeLockEnabled;
      localStorage.setItem(WAKELOCK_PREF_KEY, state.wakeLockEnabled ? "1" : "0");
      wakeBtn.textContent = state.wakeLockEnabled ? "🔆 防鎖屏：開" : "🌙 防鎖屏：關";
      syncWakeLock();
      toast(state.wakeLockEnabled ? "倒數期間將自動防止手機鎖屏" : "已關閉自動防鎖屏", "info");
    };
  }

  container.querySelectorAll("[data-jump-exec]").forEach((btn) => {
    btn.onclick = () => {
      const execId = btn.dataset.jumpExec;
      const wasCollapsed = Boolean(state.collapsedExecs[execId]);
      if (wasCollapsed) {
        state.collapsedExecs[execId] = false;
        renderStationD(container);
      }
      const card = container.querySelector(`[data-exec-card="${CSS.escape(execId)}"]`);
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "center" });
        card.classList.add("card-flash");
        setTimeout(() => card.classList.remove("card-flash"), 1400);
      }
    };
  });

  bindTestingCardEvents(container);
  syncWakeLock();
}

function openStartModelModal(ath, stationContainer) {
  showModal(`開始 Wattbike 測試 — #${ath.squad_code} ${ath.name}`, `
    <div class="stack-md">
      <div style="font-size:14px; color:#475569;">
        組別：<b>${esc(ath.batch_name || "")}</b> ｜ 性別：<b>${esc(ath.gender)}</b> ｜ 體重：<b>${ath.weight_kg} kg</b>
      </div>
      <div style="font-size:14px; font-weight:700;">請選擇此運動員使用的 Wattbike 型號：</div>
      <div class="grid-2">
        <button type="button" class="btn btn-primary btn-lg" data-choose-model="Pro">Wattbike Pro</button>
        <button type="button" class="btn btn-success btn-lg" data-choose-model="Trainer">Wattbike Trainer</button>
      </div>
    </div>
  `);
  document.querySelectorAll("[data-choose-model]").forEach((btn) => {
    btn.onclick = async () => {
      const model = btn.dataset.chooseModel;
      await withBusy(btn, "開啟中...", async () => {
        try {
          const res = await gasApi("assign_bike", {
            session_id: state.currentSessionId,
            athlete_id: ath.athlete_id,
            bike_station_no: null,
            bike_model: model,
          });
          state.collapsedExecs[res.execution_id] = false;
          state.testingScope = "mine";
          closeModal();
          toast(`${ath.name} 已開始測試 (${model})`, "ok");
          await loadBoard();
          renderStationD(stationContainer);
        } catch (err) {
          toast(err.message, "err");
        }
      });
    };
  });
}

function renderTestingCard(occ, stagesMeta) {
  const execId = occ.execution_id;
  const activeOrder = state.selectedStagePerExec[execId] || occ.current_stage_order || 1;
  const stMeta = stagesMeta.find((s) => Number(s.stage_order) === activeOrder) || stagesMeta[0];
  const sr = occ.stage_results.find((s) => Number(s.stage_order) === activeOrder) || occ.stage_results[0];

  const recRes = occ.resistance_matrix?.[occ.bike_model]?.[stMeta.stage_key] || {};
  const isFreeRes = recRes.mode === "free" || stMeta.resistance_rule === "free";
  const displayAir = sr?.air_brake ?? recRes.air_brake ?? "-";
  const displayMag = sr?.magnet_brake ?? recRes.magnet_brake ?? "-";
  const lockedByOther = occ.lock_active && occ.active_coach_id && occ.active_coach_id !== state.user.id;
  const lockedCompleted = occ.exec_status === "completed" && state.user.role !== "admin";
  const readOnly = lockedByOther || lockedCompleted;

  const localTimer = state.localRestTimers[execId];
  const localForStage = localTimer && Number(localTimer.stageOrder) === Number(activeOrder) ? localTimer : null;
  const isResting = sr?.rest_started_at != null || Boolean(localForStage);
  const stageEndsAt = sr?.rest_ends_at || localForStage?.endsAt || null;
  const restRem = stageEndsAt ? secondsUntil(stageEndsAt) : 0;
  const hasRestPhase = Number(stMeta.rest_after_sec) > 0;
  const isCollapsed = Boolean(state.collapsedExecs[execId]);
  const doneCount = occ.stage_results.filter((x) => x.stage_status === "completed").length;

  const activeRest = getActiveRestInfo(occ, stagesMeta);
  const incomingRest = !isResting && activeRest && activeRest.stageOrder === Number(activeOrder) - 1 ? activeRest : null;

  const headRestBadge = activeRest
    ? `<span class="badge ${activeRest.rem <= 0 ? "st-completed" : "badge-warn"}" data-countdown-ends="${esc(activeRest.endsAt)}">${activeRest.rem <= 0 ? "休息完 ✓" : `休 ${formatSeconds(activeRest.rem)}`}</span>`
    : `<span class="badge st-testing">${doneCount}/${stagesMeta.length} 段</span>`;

  let cardClass = "bike-card active";
  if (isCollapsed) cardClass += " collapsed";
  if (activeRest && activeRest.rem <= 0) cardClass += " rest-done";
  else if (activeRest && activeRest.rem > 0 && activeRest.rem <= 10) cardClass += " resting-urgent";

  const draftKey = `${execId}:${activeOrder}`;
  const draft = state.stageDrafts[draftKey] || {};
  const valAir = draft.air_brake ?? (sr?.air_brake ?? recRes.air_brake ?? "");
  const valMag = draft.magnet_brake ?? (sr?.magnet_brake ?? recRes.magnet_brake ?? "");
  const valPP = draft.peak_power_w ?? (sr?.peak_power_w ?? "");
  const valAP = draft.avg_power_w ?? (sr?.avg_power_w ?? "");
  const valPC = draft.peak_cadence_rpm ?? (sr?.peak_cadence_rpm ?? "");
  const valAC = draft.avg_cadence_rpm ?? (sr?.avg_cadence_rpm ?? "");
  const restMinutes = hasRestPhase ? Number(stMeta.rest_after_sec) / 60 : 0;

  return `
    <div class="${cardClass}" data-exec-card="${esc(execId)}">
      <div class="bike-head">
        <div>
          <b>#${esc(occ.squad_code)} ${esc(occ.name)}</b>
          <div class="bike-head-meta">
            <span>${esc(occ.bike_model)}</span>
            <span>· 教練：${esc(occ.active_coach_name || "未認領")}</span>
            ${headRestBadge}
          </div>
        </div>
        <div class="row-wrap" style="gap:6px;">
          <div class="model-toggle">
            <button type="button" class="${occ.bike_model === "Pro" ? "active" : ""}" data-switch-model="${esc(execId)}:Pro">Pro</button>
            <button type="button" class="${occ.bike_model === "Trainer" ? "active" : ""}" data-switch-model="${esc(execId)}:Trainer">Trainer</button>
          </div>
          <button type="button" class="collapse-btn" data-toggle-collapse="${esc(execId)}">${isCollapsed ? "展開 ▼" : "收合 ▲"}</button>
        </div>
      </div>

      <div class="bike-body">
        <div class="setup-banner">
          <div>
            <div style="font-size:11px; color:#475569; font-weight:700;">運動員體重 (${esc(occ.gender)})</div>
            <div class="setup-val">${occ.weight_kg ?? "未磅重"} kg</div>
          </div>
          <div>
            <div style="font-size:11px; color:#475569; font-weight:700;">${esc(occ.bike_model)} · ${esc(stMeta.stage_name)} 建議設定${recRes.mode === "table+1" ? " (左表+1)" : ""}</div>
            <div class="setup-val">${isFreeRes ? `自選阻力${stMeta.cadence_note ? " · " + esc(stMeta.cadence_note) : ""}` : `風門 ${displayAir} ／ 阻力 ${displayMag}`}</div>
          </div>
        </div>

        <div class="row-between" style="font-size:12px;">
          <span>負責教練：<b>${esc(occ.active_coach_name || "未認領")}</b></span>
          ${lockedByOther
            ? `<button type="button" class="btn btn-warn btn-sm" data-takeover-btn="1" data-exec-id="${esc(execId)}" data-athlete-id="${occ.athlete_id}" data-model="${esc(occ.bike_model)}">接手測試</button>`
            : `<span style="color:#15803d; font-weight:700;">● 可操作</span>`}
        </div>

        <div class="stage-stepper">
          ${occ.stage_results.map((s) => {
            const meta = stagesMeta.find((m) => Number(m.stage_order) === Number(s.stage_order));
            let cls = "step-pill";
            if (Number(s.stage_order) === activeOrder) cls += " current";
            else if (s.stage_status === "completed") cls += " done";
            else if (s.stage_status === "resting") cls += " resting";
            const mark = s.stage_status === "completed" ? "✓ " : s.stage_status === "resting" ? "⏱ " : "";
            return `<button type="button" class="${cls}" data-pick-stage="${esc(execId)}:${s.stage_order}">${mark}${esc((meta?.stage_name || s.stage_key).replace(" Test", ""))}</button>`;
          }).join("")}
        </div>

        ${!isResting ? (incomingRest ? `
          <div class="timer-box ${incomingRest.rem <= 0 ? "ready" : incomingRest.rem <= 10 ? "urgent" : ""}" data-timer-box-ends="${esc(incomingRest.endsAt)}" data-athlete-label="#${esc(occ.squad_code)} ${esc(occ.name)}" data-next-stage="${esc(stMeta.stage_name)}">
            <div style="font-size:12px; font-weight:700;" data-timer-status="1">
              ${incomingRest.rem <= 0 ? `休息時間已達標 — 可以開始 ${esc(stMeta.stage_name)}！` : `休息倒數中 — 距離 ${esc(stMeta.stage_name)} 開始還有`}
            </div>
            <div class="timer-clock" data-countdown-ends="${esc(incomingRest.endsAt)}">${incomingRest.rem <= 0 ? "00:00" : formatSeconds(incomingRest.rem)}</div>
          </div>

          <div class="next-prep-box">
            <div class="next-prep-title">下一段準備：${esc(stMeta.stage_name)}${recRes.mode === "table+1" ? " (左表+1)" : ""}</div>
            <div class="next-prep-setting">${isFreeRes ? `自選阻力${stMeta.cadence_note ? " · " + esc(stMeta.cadence_note) : ""}` : `風門 ${displayAir} ／ 阻力 ${displayMag}`}</div>
            <div class="next-prep-cue">趁休息調整好單車設定</div>
          </div>

          <button type="button"
            class="${incomingRest.rem <= 0 ? "btn btn-success btn-lg btn-ready-pulse" : "btn btn-outline-warn btn-lg"}"
            data-start-rest="${esc(execId)}:${activeOrder}"
            data-prev-rest-ends="${esc(incomingRest.endsAt)}"
            data-stage-name="${esc(stMeta.stage_name)}"
            data-rest-min="${restMinutes}"
            data-ready-btn="1"
            data-was-waiting="${incomingRest.rem > 0 ? "1" : "0"}"
            ${lockedByOther ? "disabled" : ""}>
            ${incomingRest.rem <= 0
              ? (hasRestPhase ? `完成「${esc(stMeta.stage_name)}」及開始休息 (${restMinutes} 分鐘倒數)` : `完成「${esc(stMeta.stage_name)}」並輸入最後成績`)
              : (hasRestPhase ? `提早完成「${esc(stMeta.stage_name)}」並開始休息` : `提早完成「${esc(stMeta.stage_name)}」並輸入成績`)}
          </button>
        ` : `
          <div class="stack-sm" style="background:#f8fafc; padding:12px; border-radius:12px; border:1px solid #e2e8f0;">
            <div class="row-between">
              <b>目前階段：${esc(stMeta.stage_name)}</b>
              <span style="font-size:12px; color:#475569;">${hasRestPhase ? `完成後自動休息 ${restMinutes} 分鐘` : "最後一段測試"}</span>
            </div>
            <button type="button" class="btn btn-success btn-lg" data-start-rest="${esc(execId)}:${activeOrder}" data-stage-name="${esc(stMeta.stage_name)}" ${lockedByOther ? "disabled" : ""}>
              ${hasRestPhase ? `完成及開始休息 (${restMinutes} 分鐘倒數)` : "完成測試並輸入最後成績"}
            </button>
          </div>
        `) : `
          ${hasRestPhase && stageEndsAt ? `
            <div class="timer-box ${restRem <= 0 ? "ready" : restRem <= 10 ? "urgent" : ""}" data-timer-box-ends="${esc(stageEndsAt)}" data-athlete-label="#${esc(occ.squad_code)} ${esc(occ.name)}" data-stage-name="${esc(stMeta.stage_name)}">
              <div style="font-size:12px; font-weight:700;" data-timer-status="1">
                ${restRem <= 0 ? "休息時間已達標 — 可開始下一段測試" : `休息倒數中 (${esc(stMeta.stage_name)} 完成)`}
              </div>
              <div class="timer-clock" data-countdown-ends="${esc(stageEndsAt)}">${restRem <= 0 ? "00:00" : formatSeconds(restRem)}</div>
              ${restRem <= 0 && sr?.stage_status !== "completed" ? `<div style="font-size:12px; color:#b45309; font-weight:700;">請記得按下方「儲存本段成績」</div>` : ""}
            </div>
          ` : `<div class="alert alert-info">請輸入 ${esc(stMeta.stage_name)} 測試成績並按「儲存並完成全部測試」</div>`}

          <form class="stack-sm" data-save-stage-form="${esc(execId)}:${activeOrder}" data-version="${sr?.version ?? 1}">
            <div class="metrics-grid">
              <label class="field"><span>風門 (Air)</span><input type="number" step="0.5" inputmode="decimal" name="air_brake" value="${esc(valAir)}" /></label>
              <label class="field"><span>阻力 (Magnet)</span><input type="number" step="0.5" inputmode="decimal" name="magnet_brake" value="${esc(valMag)}" /></label>
              ${stMeta.metrics_mode === "power4" ? `
                <label class="field"><span>Peak Power (W)</span><input type="number" step="1" inputmode="decimal" name="peak_power_w" value="${esc(valPP)}" required /></label>
                <label class="field"><span>Average Power (W)</span><input type="number" step="1" inputmode="decimal" name="avg_power_w" value="${esc(valAP)}" required /></label>
                <label class="field"><span>Peak Cadence (rpm)</span><input type="number" step="1" inputmode="decimal" name="peak_cadence_rpm" value="${esc(valPC)}" required /></label>
                <label class="field"><span>Average Cadence (rpm)</span><input type="number" step="1" inputmode="decimal" name="avg_cadence_rpm" value="${esc(valAC)}" required /></label>
              ` : `
                <label class="field"><span>Average Power (W)</span><input type="number" step="1" inputmode="decimal" name="avg_power_w" value="${esc(valAP)}" required /></label>
                <label class="field"><span>Average Cadence (rpm)</span><input type="number" step="1" inputmode="decimal" name="avg_cadence_rpm" value="${esc(valAC)}" required /></label>
              `}
            </div>
            <div class="row-wrap">
              <button type="submit" class="btn btn-primary" style="flex:1;" ${readOnly ? "disabled" : ""}>
                ${lockedCompleted ? "已完成並鎖定 (僅管理員可改)" : sr?.stage_status === "completed" ? "更新本段成績" : activeOrder === stagesMeta.length ? "儲存並完成全部測試" : "儲存本段成績"}
              </button>
              ${sr?.stage_status === "completed" && activeOrder < stagesMeta.length ? `<button type="button" class="btn btn-outline" data-pick-stage="${esc(execId)}:${activeOrder + 1}">前往下一段 →</button>` : ""}
            </div>
          </form>
        `}

        <div class="row-between" style="padding-top:6px; border-top:1px solid #e2e8f0;">
          <small style="color:#64748b;">已完成 ${doneCount} / ${stagesMeta.length} 段</small>
          <button type="button" class="btn btn-danger btn-sm" data-dnf-exec="${esc(execId)}" ${lockedByOther ? "disabled" : ""}>中止 (DNF)</button>
        </div>
      </div>
    </div>
  `;
}

function bindTestingCardEvents(container) {
  container.querySelectorAll("[data-toggle-collapse]").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.toggleCollapse;
      state.collapsedExecs[id] = !state.collapsedExecs[id];
      renderStationD(container);
    };
  });

  container.querySelectorAll("[data-takeover-btn]").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm("確定接手此運動員的測試控制權？")) return;
      await withBusy(btn, "接手中...", async () => {
        try {
          await gasApi("assign_bike", {
            session_id: state.currentSessionId,
            athlete_id: Number(btn.dataset.athleteId),
            bike_station_no: null,
            bike_model: btn.dataset.model,
            force_takeover: true,
          });
          toast("已接手測試", "ok");
          await loadBoard();
          renderStationD(container);
        } catch (err) { toast(err.message, "err"); }
      });
    };
  });

  container.querySelectorAll("[data-switch-model]").forEach((btn) => {
    btn.onclick = async () => {
      const idx = btn.dataset.switchModel.lastIndexOf(":");
      const execId = btn.dataset.switchModel.slice(0, idx);
      const model = btn.dataset.switchModel.slice(idx + 1);
      await withBusy(btn, null, async () => {
        try {
          await gasApi("switch_bike_model", { execution_id: execId, bike_model: model });
          await loadBoard();
          renderStationD(container);
        } catch (err) { toast(err.message, "err"); }
      });
    };
  });

  container.querySelectorAll("[data-pick-stage]").forEach((btn) => {
    btn.onclick = () => {
      const idx = btn.dataset.pickStage.lastIndexOf(":");
      const execId = btn.dataset.pickStage.slice(0, idx);
      const order = Number(btn.dataset.pickStage.slice(idx + 1));
      state.selectedStagePerExec[execId] = order;
      renderStationD(container);
    };
  });

  container.querySelectorAll("[data-start-rest]").forEach((btn) => {
    btn.onclick = async () => {
      const idx = btn.dataset.startRest.lastIndexOf(":");
      const execId = btn.dataset.startRest.slice(0, idx);
      const order = Number(btn.dataset.startRest.slice(idx + 1));
      const prevRestEnds = btn.dataset.prevRestEnds;
      const stageName = btn.dataset.stageName || `第 ${order} 段`;

      if (prevRestEnds) {
        const remPrev = secondsUntil(prevRestEnds);
        if (remPrev > 0) {
          if (!confirm(`休息尚餘 ${formatSeconds(remPrev)}，確定要提早完成「${stageName}」並進入下一段？`)) return;
        }
      }

      unlockAudio();
      beep(660, 140);

      const stagesMeta = state.board?.stages || [];
      const stMeta = stagesMeta.find((s) => Number(s.stage_order) === order);
      const occ = state.board?.athletes?.find((a) => a.execution_id === execId);
      const sr = occ?.stage_results?.find((s) => Number(s.stage_order) === order);
      const restSec = Number(stMeta?.rest_after_sec || 0);
      const nowIso = new Date().toISOString();
      const endsIso = restSec > 0 ? new Date(Date.now() + restSec * 1000).toISOString() : null;

      if (sr) {
        sr.rest_started_at = nowIso;
        if (endsIso) sr.rest_ends_at = endsIso;
        if (sr.stage_status !== "completed") sr.stage_status = "resting";
      }
      state.localRestTimers[execId] = { stageOrder: order, startedAt: nowIso, endsAt: endsIso, optimistic: true };
      saveLocalRestTimers();
      state.selectedStagePerExec[execId] = order;

      renderStationD(container);
      syncWakeLock();

      state.inFlightWrites += 1;
      try {
        await gasApi("start_rest", { execution_id: execId, stage_order: order });
        await loadBoard();
        if (!isUserActivelyTyping() && state.activeTab === "station-d") {
          renderStationD(container);
        }
      } catch (err) {
        if (!navigator.onLine || (err.message && err.message.includes("Failed to fetch"))) {
          queueOffline("start_rest", { execution_id: execId, stage_order: order });
          toast("網絡離線，倒數繼續進行，恢復連線後自動同步", "info");
        } else {
          delete state.localRestTimers[execId];
          saveLocalRestTimers();
          toast(err.message || "啟動倒數失敗", "err");
          try {
            await loadBoard();
            if (state.activeTab === "station-d") renderStationD(container);
          } catch (_) {}
        }
      } finally {
        state.inFlightWrites = Math.max(0, state.inFlightWrites - 1);
      }
    };
  });

  container.querySelectorAll("[data-save-stage-form]").forEach((form) => {
    const raw = form.dataset.saveStageForm;
    const idx = raw.lastIndexOf(":");
    const execId = raw.slice(0, idx);
    const order = Number(raw.slice(idx + 1));
    const draftKey = `${execId}:${order}`;

    form.querySelectorAll("input").forEach((inp) => {
      inp.oninput = () => {
        state.stageDrafts[draftKey] = state.stageDrafts[draftKey] || {};
        state.stageDrafts[draftKey][inp.name] = inp.value;
        saveDrafts();
      };
    });

    form.onsubmit = async (e) => {
      e.preventDefault();
      unlockAudio();
      const submitBtn = form.querySelector('button[type="submit"]');
      await withBusy(submitBtn, "儲存中...", async () => {
        const fd = new FormData(form);
        const numOrNull = (k) => (fd.get(k) !== null && String(fd.get(k)).trim() !== "" ? Number(fd.get(k)) : null);
        const payload = {
          execution_id: execId,
          stage_order: order,
          air_brake: numOrNull("air_brake"),
          magnet_brake: numOrNull("magnet_brake"),
          peak_power_w: numOrNull("peak_power_w"),
          avg_power_w: numOrNull("avg_power_w"),
          peak_cadence_rpm: numOrNull("peak_cadence_rpm"),
          avg_cadence_rpm: numOrNull("avg_cadence_rpm"),
          expected_version: Number(form.dataset.version),
        };
        const stagesMeta = state.board?.stages || [];
        const stMeta = stagesMeta.find((s) => Number(s.stage_order) === order);
        const occ = state.board?.athletes?.find((a) => a.execution_id === execId);
        const sr = occ?.stage_results?.find((s) => Number(s.stage_order) === order);
        const existingLocal = state.localRestTimers[execId];
        const preservedEnds = sr?.rest_ends_at || (existingLocal && Number(existingLocal.stageOrder) === order ? existingLocal.endsAt : null);

        try {
          const res = await gasApi("save_stage", payload);
          delete state.stageDrafts[draftKey];
          saveDrafts();
          if (res.exec_status === "completed") {
            delete state.localRestTimers[execId];
            saveLocalRestTimers();
            toast("已完成全部測試並鎖定成績！", "ok");
            playTimerAlert("done");
          } else {
            if (Number(stMeta?.rest_after_sec || 0) > 0 && preservedEnds) {
              state.localRestTimers[execId] = {
                stageOrder: order,
                startedAt: sr?.rest_started_at || new Date().toISOString(),
                endsAt: preservedEnds,
                optimistic: false,
              };
              saveLocalRestTimers();
            }
            if (order < stagesMeta.length) {
              state.selectedStagePerExec[execId] = order + 1;
              toast(`第 ${order} 段成績已儲存，已進入下一段準備`, "ok");
            } else {
              toast(`第 ${order} 段成績已儲存`, "ok");
            }
          }
          await loadBoard();
          renderStationD(container);
        } catch (err) {
          if (err.status === 409) {
            toast(err.message, "err");
            await loadBoard();
            renderStationD(container);
          } else if (!navigator.onLine || err.message.includes("Failed to fetch")) {
            queueOffline("save_stage", payload);
            toast("網絡暫時中斷，成績已暫存待自動同步", "info");
          } else { toast(err.message, "err"); }
        }
      });
    };
  });

  container.querySelectorAll("[data-dnf-exec]").forEach((btn) => {
    btn.onclick = async () => {
      const reason = prompt("請輸入中止 (DNF) 原因：", "身體不適");
      if (!reason) return;
      await withBusy(btn, "處理中...", async () => {
        try {
          await gasApi("mark_dnf", { execution_id: btn.dataset.dnfExec, reason });
          toast("已標記中止 (DNF)", "info");
          await loadBoard();
          renderStationD(container);
        } catch (err) { toast(err.message, "err"); }
      });
    };
  });
}

// ---------------- Tab 5: Athlete History & CSV Export ----------------
async function renderHistoryTab(container) {
  container.innerHTML = `<div class="card">載入運動員檔案中...</div>`;
  const res = await gasApi("list_athletes");
  state.athletesAll = res.athletes || [];

  container.innerHTML = `
    <div class="card stack-md">
      <div class="row-between">
        <h3 style="margin:0;">運動員資料庫與歷史追蹤 (${state.athletesAll.length} 人)</h3>
        <div class="row-wrap">
          <input id="ath-hist-search" class="input" style="max-width:240px;" type="search" placeholder="搜尋編號或姓名..." />
          ${state.user?.role === "admin" ? `<button type="button" class="btn btn-primary btn-sm" id="export-session-xlsx">匯出最終測試結果 (.xlsx)</button>` : ""}
          <button type="button" class="btn btn-outline btn-sm" id="export-session-csv">匯出本場次 CSV (備用)</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>編號</th><th>姓名</th><th>性別</th><th>出生年份</th><th>梯隊</th><th>最近測試日</th><th>最新身高</th><th>最新體重</th><th>操作</th></tr>
          </thead>
          <tbody id="ath-hist-tbody"></tbody>
        </table>
      </div>
    </div>
  `;

  const renderRows = (q = "") => {
    const low = q.trim().toLowerCase();
    const rows = state.athletesAll.filter((a) => !low || a.name.toLowerCase().includes(low) || a.squad_code.toLowerCase().includes(low));
    document.getElementById("ath-hist-tbody").innerHTML = rows.map((a) => `
      <tr>
        <td><b>${esc(a.squad_code)}</b></td>
        <td><b>${esc(a.name)}</b></td>
        <td>${esc(a.gender)}</td>
        <td>${a.birth_year ?? "-"}</td>
        <td>${esc(a.squad_group)}</td>
        <td>${esc(a.latest_test_date || "-")}</td>
        <td>${a.latest_height_cm ?? "-"}</td>
        <td>${a.latest_weight_kg ?? "-"}</td>
        <td><button type="button" class="btn btn-primary btn-sm" data-view-hist="${a.id}">查看歷史</button></td>
      </tr>
    `).join("");

    document.querySelectorAll("[data-view-hist]").forEach((btn) => {
      btn.onclick = () => openAthleteHistoryModal(Number(btn.dataset.viewHist));
    });
  };

  renderRows();
  document.getElementById("ath-hist-search").oninput = (e) => renderRows(e.target.value);
  const xlsxBtn = document.getElementById("export-session-xlsx");
  if (xlsxBtn) xlsxBtn.onclick = () => withBusy(xlsxBtn, "匯出中...", () => exportCurrentSessionTemplateXlsx());
  document.getElementById("export-session-csv").onclick = exportCurrentSessionCsv;
}

function colToLetter(n) {
  let s = "";
  let num = n;
  while (num > 0) {
    const m = (num - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    num = Math.floor((num - 1) / 26);
  }
  return s;
}

function formatTemplateDate(isoDate) {
  const m = String(isoDate || "").trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return String(isoDate || "");
  return `${Number(m[3])}/${Number(m[2])}/${m[1]}`;
}

function normalizeDobStr(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return s;
}

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`無法載入 ${src}`));
    document.head.appendChild(s);
  });
}

async function ensureExcelJS() {
  if (window.ExcelJS?.Workbook) return window.ExcelJS;
  try {
    await loadScriptOnce("./vendor/exceljs.min.js");
  } catch (_) {
    await loadScriptOnce("https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js");
  }
  if (!window.ExcelJS?.Workbook) throw new Error("ExcelJS 匯出模組載入失敗");
  return window.ExcelJS;
}

async function exportCurrentSessionTemplateXlsx() {
  if (state.user?.role !== "admin") {
    toast("僅管理員可匯出最終測試結果", "err");
    return;
  }
  if (!state.board) {
    toast("尚未載入測試場次資料", "err");
    return;
  }

  const ExcelJS = await ensureExcelJS();
  const sess = state.board.session || {};
  const athletes = state.board.athletes || [];
  const rawStages = [...(state.board.stages || [])].sort((a, b) => Number(a.stage_order) - Number(b.stage_order));
  const stages = rawStages.length ? rawStages : [
    { stage_order: 1, stage_key: "10s_1", stage_name: "6-Second Test - Attempt 1", metrics_mode: "power4" },
    { stage_order: 2, stage_key: "10s_2", stage_name: "6-Second Test - Attempt 2", metrics_mode: "power4" },
    { stage_order: 3, stage_key: "1min", stage_name: "60-Second Test", metrics_mode: "power4" },
    { stage_order: 4, stage_key: "5min", stage_name: "5-Minute Test", metrics_mode: "power2" },
  ];

  const wb = new ExcelJS.Workbook();
  wb.creator = "HK Cycling Squad Wattbike System";
  wb.created = new Date();
  const ws = wb.addWorksheet("Test Result");

  const fixedHeaders = [
    "Group", "No.", "Chinese Name", "English Name", "Gender", "BOD",
    "Age", "Height (cm)", "Sitting Height (cm)", "Weight (kg)", "Bike Model",
  ];
  const fixedWidths = [10, 8, 14, 24, 8, 13, 7, 12, 16, 12, 12];
  const stageColors = ["FFA4C2F4", "FFCFE2F3", "FFB4A7D6", "FFF7B4AE"];

  // Row 1 & Row 2 metadata
  ws.getCell("A1").value = `Test：${sess.title || ""}`;
  ws.mergeCells("A1:K1");
  ws.getCell("A1").font = { name: "Calibri", size: 13, bold: true, color: { argb: "FF0F172A" } };
  ws.getCell("A1").alignment = { vertical: "middle", horizontal: "left" };
  ws.getRow(1).height = 24;

  ws.getCell("A2").value = `Date：${formatTemplateDate(sess.session_date)}`;
  ws.mergeCells("A2:K2");
  ws.getCell("A2").font = { name: "Calibri", size: 11, bold: true, color: { argb: "FF334155" } };
  ws.getCell("A2").alignment = { vertical: "middle", horizontal: "left" };
  ws.getRow(2).height = 20;

  // Build Row 3 stage merge headers + Row 4 column headers
  const headersRow4 = [...fixedHeaders];
  const colWidths = [...fixedWidths];
  const stageDescriptors = [];
  let curCol = fixedHeaders.length + 1;

  ws.getRow(3).height = 24;
  stages.forEach((st, idx) => {
    const isPower2 = st.metrics_mode === "power2";
    const span = isPower2 ? 3 : 8;
    const startCol = curCol;
    const endCol = curCol + span - 1;
    const fillArgb = stageColors[idx % stageColors.length];

    ws.mergeCells(3, startCol, 3, endCol);
    const hdr3Cell = ws.getCell(3, startCol);
    hdr3Cell.value = st.stage_name || st.stage_key || `Stage ${idx + 1}`;
    for (let c = startCol; c <= endCol; c++) {
      const cell = ws.getCell(3, c);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fillArgb } };
      cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FF0F172A" } };
      cell.alignment = { vertical: "middle", horizontal: "center" };
      cell.border = {
        top: { style: "thin", color: { argb: "FF94A3B8" } },
        bottom: { style: "thin", color: { argb: "FF94A3B8" } },
        left: { style: "thin", color: { argb: "FF94A3B8" } },
        right: { style: "thin", color: { argb: "FF94A3B8" } },
      };
    }

    if (isPower2) {
      headersRow4.push("Avg Power (W)", "Power/Weight (W/kg)", "Average Cadence (rpm)");
      colWidths.push(13, 14, 15);
    } else {
      headersRow4.push(
        "Air", "Magnet", "Peak Cadence (rpm)", "Average Cadence (rpm)",
        "Peak Power (W)", "Power/Weight (W/kg)", "Average Power (W)", "Power/Weight (W/kg)"
      );
      colWidths.push(8, 9, 14, 15, 13, 14, 14, 14);
    }
    stageDescriptors.push({ st, isPower2, startCol });
    curCol += span;
  });

  const totalCols = headersRow4.length;
  const row4 = ws.getRow(4);
  row4.height = 34;
  headersRow4.forEach((txt, i) => {
    const cell = row4.getCell(i + 1);
    cell.value = txt;
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF4285F4" } };
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    cell.border = {
      top: { style: "thin", color: { argb: "FFCBD5E1" } },
      bottom: { style: "thin", color: { argb: "FFCBD5E1" } },
      left: { style: "thin", color: { argb: "FFCBD5E1" } },
      right: { style: "thin", color: { argb: "FFCBD5E1" } },
    };
  });

  const yearMatch = String(sess.session_date || "").match(/^(\d{4})/);
  const sessionYear = yearMatch ? Number(yearMatch[1]) : new Date().getFullYear();

  athletes.forEach((a, idx) => {
    const r = 5 + idx;
    const row = ws.getRow(r);
    row.height = 20;

    const isDns = a.flow_status === "dns";
    const isDnf = a.flow_status === "dnf";
    const dobStr = normalizeDobStr(a.dob || "");
    const dobYearMatch = dobStr.match(/^(\d{4})/);
    const dobYear = dobYearMatch ? Number(dobYearMatch[1]) : null;
    const rawNo = String(a.test_id || a.squad_code || "").trim();
    const athleteNo = /^\d+$/.test(rawNo) ? Number(rawNo) : rawNo;
    const genderCode = a.gender === "男" ? "M" : a.gender === "女" ? "F" : (a.gender || "");
    const weightVal = isDns ? "ABS" : (a.weight_kg != null && a.weight_kg !== "" ? Number(a.weight_kg) : "");

    row.getCell(1).value = a.batch_name || "";
    row.getCell(2).value = athleteNo;
    row.getCell(3).value = a.chinese_name || a.name || "";
    row.getCell(4).value = a.english_name || "";
    row.getCell(5).value = genderCode;
    row.getCell(6).value = dobStr;

    const ageCell = row.getCell(7);
    ageCell.value = {
      formula: `IF(F${r}="","",${sessionYear}-VALUE(LEFT(F${r},4)))`,
      result: dobYear ? sessionYear - dobYear : "",
    };
    ageCell.numFmt = "0";

    const hCell = row.getCell(8);
    hCell.value = a.height_cm != null && a.height_cm !== "" ? Number(a.height_cm) : (isDns ? "ABS" : "");
    if (typeof hCell.value === "number") hCell.numFmt = "0.0";

    const shCell = row.getCell(9);
    shCell.value = a.sitting_height_cm != null && a.sitting_height_cm !== "" ? Number(a.sitting_height_cm) : (isDns ? "ABS" : "");
    if (typeof shCell.value === "number") shCell.numFmt = "0.0";

    const wCell = row.getCell(10);
    wCell.value = weightVal;
    if (typeof wCell.value === "number") wCell.numFmt = "0.0";

    row.getCell(11).value = a.bike_model || (isDns ? "ABS" : "");

    const setMetricCell = (colIdx, val, numFmt) => {
      const cell = row.getCell(colIdx);
      cell.value = val;
      if (typeof val === "number" && numFmt) cell.numFmt = numFmt;
    };

    const setWkgCell = (colIdx, pColIdx, powerVal) => {
      const pColLetter = colToLetter(pColIdx);
      let cached = "";
      if (isDns || powerVal === "ABS") cached = "ABS";
      else if (powerVal === "DNF") cached = "DNF";
      else if (typeof powerVal === "number" && typeof weightVal === "number" && weightVal > 0) {
        cached = Number((powerVal / weightVal).toFixed(4));
      }
      const cell = row.getCell(colIdx);
      cell.value = {
        formula: `IF(OR($J${r}="ABS",${pColLetter}${r}="ABS"),"ABS",IF(OR($J${r}="DNF",${pColLetter}${r}="DNF"),"DNF",IF(OR($J${r}="",${pColLetter}${r}="",$J${r}=0),"",${pColLetter}${r}/$J${r})))`,
        result: cached,
      };
      cell.numFmt = "0.0";
    };

    stageDescriptors.forEach(({ st, isPower2, startCol }) => {
      const sr = (a.stage_results || []).find(
        (s) => s.stage_key === st.stage_key || Number(s.stage_order) === Number(st.stage_order)
      );
      const stageCompleted = Boolean(sr && (sr.stage_status === "completed" || sr.avg_power_w != null || sr.peak_power_w != null));
      const fallback = isDns ? "ABS" : (isDnf && !stageCompleted ? "DNF" : "");
      const valOrFallback = (v) => {
        if (isDns) return "ABS";
        if (v != null && v !== "") return Number(v);
        return fallback;
      };

      if (isPower2) {
        const avgP = valOrFallback(sr?.avg_power_w);
        const avgC = valOrFallback(sr?.avg_cadence_rpm);
        setMetricCell(startCol, avgP, "0");
        setWkgCell(startCol + 1, startCol, avgP);
        setMetricCell(startCol + 2, avgC, "0");
      } else {
        const air = valOrFallback(sr?.air_brake);
        const mag = valOrFallback(sr?.magnet_brake);
        const peakC = valOrFallback(sr?.peak_cadence_rpm);
        const avgC = valOrFallback(sr?.avg_cadence_rpm);
        const peakP = valOrFallback(sr?.peak_power_w);
        const avgP = valOrFallback(sr?.avg_power_w);

        setMetricCell(startCol, air, "0.#");
        setMetricCell(startCol + 1, mag, "0.#");
        setMetricCell(startCol + 2, peakC, "0");
        setMetricCell(startCol + 3, avgC, "0");
        setMetricCell(startCol + 4, peakP, "0");
        setWkgCell(startCol + 5, startCol + 4, peakP);
        setMetricCell(startCol + 6, avgP, "0");
        setWkgCell(startCol + 7, startCol + 6, avgP);
      }
    });

    for (let c = 1; c <= totalCols; c++) {
      const cell = row.getCell(c);
      const rawVal = cell.value && typeof cell.value === "object" && "result" in cell.value ? cell.value.result : cell.value;
      const isAlertTag = rawVal === "ABS" || rawVal === "DNF";
      cell.alignment = { vertical: "middle", horizontal: c === 3 || c === 4 ? "left" : "center" };
      cell.font = isAlertTag
        ? { name: "Calibri", size: 10, bold: true, color: { argb: "FFB91C1C" } }
        : { name: "Calibri", size: 10, color: { argb: "FF0F172A" } };
      cell.border = {
        top: { style: "thin", color: { argb: "FFE2E8F0" } },
        bottom: { style: "thin", color: { argb: "FFE2E8F0" } },
        left: { style: "thin", color: { argb: "FFE2E8F0" } },
        right: { style: "thin", color: { argb: "FFE2E8F0" } },
      };
    }
  });

  colWidths.forEach((w, i) => {
    ws.getColumn(i + 1).width = w;
  });

  ws.views = [{ state: "frozen", xSplit: 4, ySplit: 4 }];
  ws.autoFilter = {
    from: { row: 4, column: 1 },
    to: { row: Math.max(4, 4 + athletes.length), column: totalCols },
  };

  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `Wattbike_Results_${sess.session_date || "export"}.xlsx`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`已匯出 ${athletes.length} 位運動員測試結果 (.xlsx)`, "ok");
}

function exportCurrentSessionCsv() {
  if (!state.board) return;
  const headers = [
    "運動員編號", "姓名", "性別", "梯隊", "組別", "測試日期",
    "身高(cm)", "體重(kg)", "坐高(cm)", "機型(Pro/Trainer)",
    "10s(1) 風門", "10s(1) 阻力", "10s(1) Peak(W)", "10s(1) Avg(W)", "10s(1) Peak Cad", "10s(1) Avg Cad", "10s(1) Peak W/kg", "10s(1) Avg W/kg",
    "10s(2) 風門", "10s(2) 阻力", "10s(2) Peak(W)", "10s(2) Avg(W)", "10s(2) Peak Cad", "10s(2) Avg Cad", "10s(2) Peak W/kg", "10s(2) Avg W/kg",
    "1min 風門", "1min 阻力", "1min Peak(W)", "1min Avg(W)", "1min Peak Cad", "1min Avg Cad", "1min Peak W/kg", "1min Avg W/kg",
    "5min 風門", "5min 阻力", "5min Avg(W)", "5min Avg Cad", "5min Avg W/kg", "狀態",
  ];
  const lines = [headers.join(",")];
  state.board.athletes.forEach((a) => {
    const g = (k) => a.stage_results.find((s) => s.stage_key === k) || {};
    const s1 = g("10s_1"), s2 = g("10s_2"), s3 = g("1min"), s4 = g("5min");
    const row = [
      a.squad_code, a.name, a.gender, a.squad_group, a.batch_name || "", state.board.session.session_date,
      a.height_cm ?? "", a.weight_kg ?? "", a.sitting_height_cm ?? "", a.bike_model || "",
      s1.air_brake ?? "", s1.magnet_brake ?? "", s1.peak_power_w ?? "", s1.avg_power_w ?? "", s1.peak_cadence_rpm ?? "", s1.avg_cadence_rpm ?? "", s1.peak_w_per_kg ?? "", s1.avg_w_per_kg ?? "",
      s2.air_brake ?? "", s2.magnet_brake ?? "", s2.peak_power_w ?? "", s2.avg_power_w ?? "", s2.peak_cadence_rpm ?? "", s2.avg_cadence_rpm ?? "", s2.peak_w_per_kg ?? "", s2.avg_w_per_kg ?? "",
      s3.air_brake ?? "", s3.magnet_brake ?? "", s3.peak_power_w ?? "", s3.avg_power_w ?? "", s3.peak_cadence_rpm ?? "", s3.avg_cadence_rpm ?? "", s3.peak_w_per_kg ?? "", s3.avg_w_per_kg ?? "",
      s4.air_brake ?? "", s4.magnet_brake ?? "", s4.avg_power_w ?? "", s4.avg_cadence_rpm ?? "", s4.avg_w_per_kg ?? "", a.flow_status,
    ];
    lines.push(row.map((v) => `"${String(v).replaceAll('"', '""')}"`).join(","));
  });
  const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `Wattbike測試成績_${state.board.session.session_date}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

async function openAthleteHistoryModal(athleteId) {
  const data = await gasApi("athlete_history", { athlete_id: athleteId });
  const a = data.athlete;
  const html = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>測試日期</th><th>身高/坐高</th><th>體重</th><th>機型</th><th>10s(1) Peak/Avg</th><th>10s(2) Peak/Avg</th><th>1min Peak/Avg</th><th>5min Avg (W/kg)</th></tr>
        </thead>
        <tbody>
          ${data.history.map((h) => {
            const g = (k) => h.stages.find((s) => s.stage_key === k) || {};
            const s1 = g("10s_1"), s2 = g("10s_2"), s3 = g("1min"), s4 = g("5min");
            return `
              <tr>
                <td><b>${esc(h.session_date)}</b></td>
                <td>${h.height_cm ?? "-"} / ${h.sitting_height_cm ?? "-"}</td>
                <td>${h.weight_kg ?? "-"} kg</td>
                <td>${esc(h.bike_model)}</td>
                <td>${s1.peak_power_w ?? "-"} / ${s1.avg_power_w ?? "-"} W</td>
                <td>${s2.peak_power_w ?? "-"} / ${s2.avg_power_w ?? "-"} W</td>
                <td>${s3.peak_power_w ?? "-"} / ${s3.avg_power_w ?? "-"} W</td>
                <td>${s4.avg_power_w ?? "-"} W (${s4.avg_w_per_kg ?? "-"})</td>
              </tr>
            `;
          }).join("") || `<tr><td colspan="8">暫無歷史測試紀錄</td></tr>`}
        </tbody>
      </table>
    </div>
  `;
  showModal(`${a.squad_code} ${a.name} — 歷史檔案`, html);
}

// ---------------- Tab 6: Admin Center (V3.0 Full Management) ----------------
async function renderAdminTab(container) {
  const isAdmin = state.user.role === "admin";
  if (!isAdmin) {
    container.innerHTML = `<div class="card"><div class="alert alert-warn">目前以教練身分（${esc(state.user.display_name)}）登入，管理功能僅限管理員（Admin）存取。</div></div>`;
    return;
  }

  const sess = state.board?.session;
  const athletes = state.board?.athletes || [];

  container.innerHTML = `
    <div class="grid-2">
      <!-- 1. Excel Athlete Import -> New Testing Session -->
      <div class="card stack-md">
        <h3 style="margin:0;">1. 匯入運動員 Excel 建立新測試場次</h3>
        <p style="margin:0; font-size:13px; color:#475569;">支援 <code>Template.xlsx</code>（欄位：Test Time / Group / Test ID / Chinese Name / English Name / Gender / DOB）。匯入前可預覽、修改、新增或刪除運動員，不會覆蓋任何歷史場次。</p>
        <div class="grid-2">
          <label class="field"><span>新場次日期</span><input id="imp-sess-date" type="date" value="${new Date().toISOString().slice(0, 10)}" /></label>
          <label class="field"><span>單車機台數</span><input id="imp-sess-bikes" type="number" value="6" min="1" max="12" /></label>
        </div>
        <label class="field"><span>新場次名稱</span><input id="imp-sess-title" type="text" value="Junior Squad Wattbike Testing" /></label>
        <label class="field">
          <span>選擇運動員名單檔案 (.xlsx / .csv)</span>
          <input id="imp-athletes-file" type="file" accept=".xlsx,.xls,.csv" />
        </label>
        <div class="row-wrap">
          <button type="button" class="btn btn-primary" id="preview-athletes-btn">預覽並匯入運動員 (Template.xlsx)</button>
          <button type="button" class="btn btn-outline btn-sm" id="dl-tpl-athletes-btn">下載 Template.xlsx 範本</button>
        </div>
      </div>

      <!-- 2. Wattbike Resistance Settings Excel Import (No Inline Editing) -->
      <div class="card stack-md">
        <h3 style="margin:0;">2. Wattbike 阻力設定匯入 (僅限 Excel 匯入)</h3>
        <p style="margin:0; font-size:13px; color:#475569;">支援官方 <code>Wattbike 建議阻力設定.xlsx</code>（體重先四捨五入至整數 kg；10秒(2) 自動為左表+1；5 分鐘自選阻力）。為確保準確性，不可於系統內直接改數值，如需更改請修改原 Excel 後重新匯入。</p>
        <label class="field">
          <span>套用目標</span>
          <select id="imp-res-target">
            <option value="${state.currentSessionId || 0}">僅套用至目前場次 (${esc(sess?.title || "目前場次")})</option>
            <option value="0">更新為系統預設阻力表 (供未來新場次沿用)</option>
          </select>
        </label>
        <label class="field">
          <span>選擇阻力設定 Excel (.xlsx / .csv)</span>
          <input id="imp-res-file" type="file" accept=".xlsx,.xls,.csv" />
        </label>
        <div class="row-wrap">
          <button type="button" class="btn btn-primary" id="preview-res-btn">預覽並匯入阻力設定</button>
          <button type="button" class="btn btn-outline btn-sm" id="view-res-readonly-btn">檢視現行阻力表</button>
          <button type="button" class="btn btn-outline btn-sm" id="dl-tpl-res-btn">下載阻力表範本 (.xlsx)</button>
        </div>
      </div>
    </div>

    <div class="grid-2" style="margin-top:14px;">
      <!-- 3. Test Protocol Management + Direct Excel Import -->
      <div class="card stack-md">
        <div class="row-between">
          <h3 style="margin:0;">3. 匯入及管理 Test Protocol</h3>
          <button type="button" class="btn btn-outline btn-sm" id="open-protocol-btn">手動編輯 / 調整順序</button>
        </div>
        <p style="margin:0; font-size:13px; color:#475569;">可直接上傳 Test Protocol Excel 預覽並套用至本場次或系統預設程序（不影響歷史場次）。</p>
        <label class="field">
          <span>選擇 Test Protocol Excel (.xlsx / .csv)</span>
          <input id="imp-proto-file" type="file" accept=".xlsx,.xls,.csv" />
        </label>
        <div class="row-wrap">
          <button type="button" class="btn btn-primary" id="preview-proto-btn">預覽並匯入 Test Protocol</button>
          <button type="button" class="btn btn-outline btn-sm" id="dl-tpl-proto-btn">下載 Protocol 範本 (.xlsx)</button>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>順序</th><th>項目名稱</th><th>測試時間</th><th>休息倒數</th><th>阻力規則</th></tr></thead>
            <tbody>
              ${(state.board?.stages || []).map((st) => `
                <tr>
                  <td>${st.stage_order}</td>
                  <td><b>${esc(st.stage_name)}</b></td>
                  <td>${st.work_duration_sec}s</td>
                  <td>${st.rest_after_sec}s</td>
                  <td>${st.resistance_rule === "table+1" ? "左表 +1" : st.resistance_rule === "free" ? "自選阻力" : "左表"}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>

      <!-- 4. Security, Export & Audit -->
      <div class="card stack-md">
        <h3 style="margin:0;">4. 權限密碼、匯出與稽核</h3>
        <div class="row-wrap">
          <button type="button" class="btn btn-primary btn-sm" id="admin-export-xlsx">匯出最終測試結果 (.xlsx)</button>
          <button type="button" class="btn btn-outline btn-sm" id="admin-export-csv">匯出本場次 CSV (備用)</button>
          <button type="button" class="btn btn-outline btn-sm" id="admin-change-pw-btn">更改 Admin 密碼</button>
          <button type="button" class="btn btn-outline btn-sm" id="admin-coach-pw-btn">更改 Coach 共用密碼</button>
          <button type="button" class="btn btn-outline btn-sm" id="admin-audit-btn">查看操作稽核紀錄</button>
        </div>
        <hr style="border:none; border-top:1px solid #e2e8f0; width:100%;" />
        <div class="row-between">
          <h3 style="margin:0;">快速建立空白新場次</h3>
          <button type="button" class="btn btn-outline btn-sm" id="quick-new-sess-btn">+ 建立空白場次</button>
        </div>
        <hr style="border:none; border-top:1px solid #e2e8f0; width:100%;" />
        <h4 style="margin:0; font-size:14px;">場次封存管理（封存後不在上方下拉選單顯示，資料完整保留）</h4>
        <div class="table-wrap" style="max-height:210px; overflow-y:auto;">
          <table>
            <thead><tr><th>日期</th><th>場次名稱</th><th>狀態</th><th>操作</th></tr></thead>
            <tbody>
              ${(state.allSessions || state.sessions || []).map((s) => `
                <tr>
                  <td>${esc(s.session_date)}</td>
                  <td><b>${esc(s.title)}</b> <span style="color:#64748b;font-size:12px;">(${s.completed_count}/${s.athlete_count})</span></td>
                  <td><span class="badge ${s.status === "archived" ? "st-absent" : "st-completed"}">${s.status === "archived" ? "已封存" : "啟用中"}</span></td>
                  <td>
                    ${s.status === "archived"
                      ? `<button type="button" class="btn btn-outline btn-sm" data-sess-status="${s.id}:active">還原啟用</button>`
                      : `<button type="button" class="btn btn-warn btn-sm" data-sess-status="${s.id}:archived">封存</button>`}
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- 5. In-Session Athlete List Management -->
    <div class="card stack-md" style="margin-top:14px;">
      <div class="row-between">
        <h3 style="margin:0;">5. 本場次運動員名單管理 (${esc(sess?.title || "")} · 共 ${athletes.length} 人)</h3>
        <button type="button" class="btn btn-primary btn-sm" id="add-sess-ath-btn">+ 新增運動員至本場次</button>
      </div>
      <div class="table-wrap" style="max-height:360px; overflow-y:auto;">
        <table>
          <thead><tr><th>Test ID</th><th>時間</th><th>組別</th><th>中文姓名</th><th>英文姓名</th><th>性別</th><th>狀態</th><th>管理操作</th></tr></thead>
          <tbody>
            ${athletes.map((a) => `
              <tr>
                <td><b>${esc(a.test_id || a.squad_code)}</b></td>
                <td>${esc(a.time_label || a.scheduled_time || "-")}</td>
                <td>${esc(a.batch_name || "-")}</td>
                <td><b>${esc(a.chinese_name || a.name)}</b></td>
                <td>${esc(a.english_name || "-")}</td>
                <td>${esc(a.gender)}</td>
                <td><span class="status-chip st-${esc(a.flow_status)}">${STATUS_LABELS[a.flow_status] || a.flow_status}</span></td>
                <td class="row-wrap">
                  <button type="button" class="btn btn-outline btn-sm" data-edit-ath="${a.athlete_id}">編輯</button>
                  ${a.exec_status === "not_started"
                    ? `<button type="button" class="btn btn-danger btn-sm" data-del-ath="${a.athlete_id}:${esc(a.name)}">移除</button>`
                    : `<button type="button" class="btn btn-warn btn-sm" data-del-rec="${a.athlete_id}:${esc(a.name)}">重設/刪成績</button>`}
                </td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById("admin-export-xlsx").onclick = (e) => withBusy(e.currentTarget, "匯出中...", () => exportCurrentSessionTemplateXlsx());
  document.getElementById("admin-export-csv").onclick = exportCurrentSessionCsv;
  document.getElementById("admin-change-pw-btn").onclick = openChangePasswordModal;
  document.getElementById("admin-coach-pw-btn").onclick = (e) => {
    const npw = prompt("請輸入新的 Coach 共用登入密碼（至少 4 位）：");
    if (!npw) return;
    withBusy(e.currentTarget, "更新中...", async () => {
      try {
        await gasApi("update_coach_passcode", { new_passcode: npw });
        toast("Coach 共用密碼已更新", "ok");
      } catch (err) { toast(err.message, "err"); }
    });
  };
  document.getElementById("admin-audit-btn").onclick = async () => {
    const res = await gasApi("audit_logs", { limit: 60 });
    showModal("操作稽核紀錄 (Audit Logs)", `
      <div style="max-height:60vh; overflow-y:auto; font-size:12px;">
        ${(res.logs || []).map((l) => `
          <div style="padding:7px 0; border-bottom:1px solid #e2e8f0;">
            <b>${esc(l.changed_by)}</b> · <span class="badge st-scheduled">${esc(l.action)}</span> · ${esc(l.target_table)} #${esc(l.record_id)}
            <div style="color:#64748b;">${esc(l.changed_at)} ｜ ${esc(l.detail)}</div>
          </div>
        `).join("") || "暫無紀錄"}
      </div>
    `);
  };

  document.getElementById("quick-new-sess-btn").onclick = (e) => {
    const title = prompt("請輸入新測試場次名稱：", "Junior Squad Wattbike Testing");
    if (!title) return;
    const date = prompt("請輸入測試日期 (YYYY-MM-DD)：", new Date().toISOString().slice(0, 10));
    if (!date) return;
    withBusy(e.currentTarget, "建立中...", async () => {
      try {
        const res = await gasApi("create_session", { session_date: date, title, bike_count: 6 });
        state.currentSessionId = res.id;
        localStorage.setItem("wb_ghp_session_id", String(res.id));
        toast("已建立新獨立測試場次", "ok");
        await loadSessions();
        await loadBoard();
        renderAdminTab(container);
      } catch (err) { toast(err.message, "err"); }
    });
  };

  container.querySelectorAll("[data-sess-status]").forEach((btn) => {
    btn.onclick = () => {
      const [sidStr, nextStatus] = btn.dataset.sessStatus.split(":");
      const label = nextStatus === "archived" ? "封存此場次（封存後不在測試選單顯示，但資料完整保留）" : "還原啟用此場次";
      if (!confirm(`確定要${label}？`)) return;
      withBusy(btn, "處理中...", async () => {
        try {
          await gasApi("update_session_status", { session_id: Number(sidStr), status: nextStatus });
          toast(nextStatus === "archived" ? "場次已封存" : "場次已還原啟用", "ok");
          await loadSessions();
          await loadBoard();
          renderAdminTab(container);
        } catch (err) { toast(err.message, "err"); }
      });
    };
  });

  // Excel Athlete Import Preview
  document.getElementById("preview-athletes-btn").onclick = async () => {
    const fileInput = document.getElementById("imp-athletes-file");
    if (!fileInput.files.length) { toast("請先選擇運動員 Excel 檔案", "err"); return; }
    try {
      const buf = await fileInput.files[0].arrayBuffer();
      const parsed = window.WattbikeExcel.parseAthleteWorkbook(buf);
      openAthleteImportPreviewModal(
        parsed.rows,
        parsed.errors,
        document.getElementById("imp-sess-date").value,
        document.getElementById("imp-sess-title").value,
        Number(document.getElementById("imp-sess-bikes").value || 6),
        container
      );
    } catch (err) { toast(err.message, "err"); }
  };

  // Resistance Excel Import Preview
  document.getElementById("preview-res-btn").onclick = async () => {
    const fileInput = document.getElementById("imp-res-file");
    if (!fileInput.files.length) { toast("請先選擇阻力設定 Excel 檔案", "err"); return; }
    const targetSid = Number(document.getElementById("imp-res-target").value);
    try {
      const buf = await fileInput.files[0].arrayBuffer();
      const parsed = window.WattbikeExcel.parseResistanceWorkbook(buf);
      openResistancePreviewModal(parsed.rules, parsed.errors, targetSid);
    } catch (err) { toast(err.message, "err"); }
  };

  document.getElementById("view-res-readonly-btn").onclick = async () => {
    const res = await gasApi("get_rules", { session_id: state.currentSessionId });
    showModal("本場次現行 Wattbike 阻力對照表（唯讀）", `
      <p style="margin:0 0 10px; font-size:12px; color:#475569;">體重先四捨五入至整數 kg（例：55.4 → 55；55.5 → 56）。如需修改請更新原 Excel 並重新匯入。</p>
      <div class="table-wrap" style="max-height:60vh;">
        <table>
          <thead><tr><th>機型</th><th>性別</th><th>體重區間 (kg)</th><th>Air 風門</th><th>Mag 阻力</th></tr></thead>
          <tbody>
            ${(res.rules || []).map((r) => `
              <tr><td>${esc(r.bike_model)}</td><td>${esc(r.gender)}</td><td>${r.min_weight_kg}–${r.max_weight_kg >= 999 ? "以上" : r.max_weight_kg}</td><td><b>${r.air_brake}</b></td><td><b>${r.magnet_brake}</b></td></tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    `);
  };

  document.getElementById("open-protocol-btn").onclick = () => openProtocolManagerModal(container);
  document.getElementById("preview-proto-btn").onclick = async () => {
    const fileInput = document.getElementById("imp-proto-file");
    if (!fileInput.files.length) { toast("請先選擇 Test Protocol Excel 檔案", "err"); return; }
    try {
      const parsed = window.WattbikeExcel.parseProtocolWorkbook(await fileInput.files[0].arrayBuffer());
      if (parsed.errors.length) { toast(parsed.errors[0], "err"); return; }
      openProtocolManagerModal(container, parsed.stages);
    } catch (err) { toast(err.message, "err"); }
  };
  document.getElementById("dl-tpl-athletes-btn").onclick = downloadAthleteTemplateXlsx;
  document.getElementById("dl-tpl-proto-btn").onclick = downloadProtocolTemplateXlsx;
  document.getElementById("dl-tpl-res-btn").onclick = downloadResistanceTemplateXlsx;
  document.getElementById("add-sess-ath-btn").onclick = () => openSessionAthleteModal(null, container);

  container.querySelectorAll("[data-edit-ath]").forEach((btn) => {
    btn.onclick = () => {
      const ath = athletes.find((a) => a.athlete_id === Number(btn.dataset.editAth));
      if (ath) openSessionAthleteModal(ath, container);
    };
  });

  container.querySelectorAll("[data-del-ath]").forEach((btn) => {
    btn.onclick = () => {
      const [aid, name] = btn.dataset.delAth.split(":");
      if (!confirm(`確定從本場次移除尚未開始測試的「${name}」？`)) return;
      withBusy(btn, "移除中...", async () => {
        try {
          await gasApi("remove_session_athlete", { session_id: state.currentSessionId, athlete_id: Number(aid) });
          toast(`已移除 ${name}`, "ok");
          await loadBoard();
          renderAdminTab(container);
        } catch (err) { toast(err.message, "err"); }
      });
    };
  });

  container.querySelectorAll("[data-del-rec]").forEach((btn) => {
    btn.onclick = () => {
      const [aid, name] = btn.dataset.delRec.split(":");
      if (!confirm(`警告：確定由管理員刪除「${name}」在本場次的測試成績紀錄？（歷史場次不受影響）`)) return;
      withBusy(btn, "重設中...", async () => {
        try {
          await gasApi("admin_delete_record", { session_id: state.currentSessionId, athlete_id: Number(aid) });
          toast(`已重設 ${name} 本場次成績`, "ok");
          await loadBoard();
          renderAdminTab(container);
        } catch (err) { toast(err.message, "err"); }
      });
    };
  });
}

function openAthleteImportPreviewModal(initialRows, initialErrors, sessDate, sessTitle, bikeCount, adminContainer) {
  let rows = initialRows.map((r) => ({ ...r }));

  const renderModal = () => {
    const errors = [];
    const seen = new Set();
    rows.forEach((r, i) => {
      const tid = String(r.test_id || "").trim();
      if (!tid) errors.push(`第 ${i + 1} 列缺少 Test ID`);
      else if (seen.has(tid)) errors.push(`第 ${i + 1} 列 Test ID 重複: ${tid}`);
      else seen.add(tid);
      if (!r.chinese_name && !r.english_name) errors.push(`第 ${i + 1} 列缺少姓名`);
    });

    showModal(`匯入運動員預覽（共 ${rows.length} 人 → ${esc(sessDate)} ${esc(sessTitle)}）`, `
      <div class="stack-md">
        ${errors.length ? `<div class="alert alert-error">${errors.slice(0, 6).map(esc).join("<br/>")}${errors.length > 6 ? `<br/>...共 ${errors.length} 項錯誤` : ""}</div>` : `<div class="alert alert-info">資料驗證通過，可直接修改欄位、新增或刪除列，確認無誤後按下方按鈕建立獨立場次。</div>`}
        <div class="table-wrap" style="max-height:52vh;">
          <table>
            <thead><tr><th>開始時間</th><th>結束時間</th><th>組別</th><th>Test ID</th><th>中文姓名</th><th>英文姓名</th><th>性別</th><th>DOB</th><th></th></tr></thead>
            <tbody>
              ${rows.map((r, i) => `
                <tr>
                  <td><input class="input" style="width:74px;padding:4px;font-size:12px;" data-imp-f="${i}:start_time" value="${esc(r.start_time)}" /></td>
                  <td><input class="input" style="width:74px;padding:4px;font-size:12px;" data-imp-f="${i}:end_time" value="${esc(r.end_time)}" /></td>
                  <td><input class="input" style="width:66px;padding:4px;font-size:12px;" data-imp-f="${i}:group" value="${esc(r.group)}" /></td>
                  <td><input class="input" style="width:56px;padding:4px;font-size:12px;" data-imp-f="${i}:test_id" value="${esc(r.test_id)}" /></td>
                  <td><input class="input" style="width:88px;padding:4px;font-size:12px;" data-imp-f="${i}:chinese_name" value="${esc(r.chinese_name)}" /></td>
                  <td><input class="input" style="width:130px;padding:4px;font-size:12px;" data-imp-f="${i}:english_name" value="${esc(r.english_name)}" /></td>
                  <td><select class="input" style="width:58px;padding:4px;font-size:12px;" data-imp-f="${i}:gender"><option value="男" ${r.gender === "男" ? "selected" : ""}>男</option><option value="女" ${r.gender === "女" ? "selected" : ""}>女</option></select></td>
                  <td><input class="input" style="width:98px;padding:4px;font-size:12px;" data-imp-f="${i}:dob" value="${esc(r.dob)}" /></td>
                  <td><button type="button" class="btn btn-danger btn-sm" data-imp-del="${i}">✕</button></td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
        <div class="row-between">
          <button type="button" class="btn btn-outline btn-sm" id="imp-add-row">+ 新增一列</button>
          <button type="button" class="btn btn-primary" id="imp-confirm-btn" ${errors.length || !rows.length ? "disabled" : ""}>確認匯入並建立新場次 (${rows.length} 人)</button>
        </div>
      </div>
    `);

    document.querySelectorAll("[data-imp-f]").forEach((el) => {
      el.onchange = () => {
        const [i, field] = el.dataset.impF.split(":");
        rows[Number(i)][field] = el.value;
        if (field === "test_id") renderModal();
      };
    });
    document.querySelectorAll("[data-imp-del]").forEach((btn) => {
      btn.onclick = () => { rows.splice(Number(btn.dataset.impDel), 1); renderModal(); };
    });
    document.getElementById("imp-add-row").onclick = () => {
      rows.push({ start_time: "09:00", end_time: "09:15", group: "A組", test_id: String(rows.length + 1), chinese_name: "", english_name: "", gender: "男", dob: "" });
      renderModal();
    };
    document.getElementById("imp-confirm-btn").onclick = (e) => {
      withBusy(e.currentTarget, "正在寫入 Google Sheets...", async () => {
        try {
          const res = await gasApi("import_session_athletes", {
            session_date: sessDate,
            title: sessTitle,
            bike_count: bikeCount,
            athletes: rows,
          });
          state.currentSessionId = res.session_id;
          localStorage.setItem("wb_ghp_session_id", String(res.session_id));
          toast(`成功建立新場次並匯入 ${res.imported_count} 名運動員！`, "ok");
          closeModal();
          await loadSessions();
          await loadBoard();
          renderAdminTab(adminContainer);
        } catch (err) {
          toast(err.message, "err");
          renderModal();
        }
      });
    };
  };
  renderModal();
}

function openResistancePreviewModal(rules, errors, targetSid) {
  const targetLabel = targetSid === 0 ? "系統預設阻力表" : `目前場次 (#${targetSid})`;
  showModal(`Wattbike 阻力設定預覽（${rules.length} 條規則 → ${targetLabel}）`, `
    <div class="stack-md">
      ${errors.length ? `<div class="alert alert-error">${errors.map(esc).join("<br/>")}</div>` : `<div class="alert alert-info">已解析 Pro/Trainer 男女四表共 ${rules.length} 條級別規則（採整數 kg 四捨五入）。請確認後套用。</div>`}
      <div class="table-wrap" style="max-height:50vh;">
        <table>
          <thead><tr><th>機型</th><th>性別</th><th>體重區間 (kg)</th><th>Air 風門</th><th>Mag 阻力</th></tr></thead>
          <tbody>
            ${rules.map((r) => `<tr><td>${esc(r.bike_model)}</td><td>${esc(r.gender)}</td><td>${esc(r.band_label || (r.min_weight_kg + "–" + r.max_weight_kg))}</td><td><b>${r.air_brake}</b></td><td><b>${r.magnet_brake}</b></td></tr>`).join("")}
          </tbody>
        </table>
      </div>
      <button type="button" class="btn btn-primary" id="confirm-res-imp-btn" ${errors.length || !rules.length ? "disabled" : ""}>確認套用阻力設定至 ${targetLabel}</button>
    </div>
  `);

  document.getElementById("confirm-res-imp-btn").onclick = (e) => {
    withBusy(e.currentTarget, "正在套用...", async () => {
      try {
        await gasApi("import_resistance_rules", { session_id: targetSid, rules });
        toast(`已成功更新 ${targetLabel}（${rules.length} 條規則）`, "ok");
        closeModal();
        await loadBoard();
      } catch (err) { toast(err.message, "err"); }
    });
  };
}

function downloadAthleteTemplateXlsx() {
  if (!window.XLSX) { toast("Excel 模組未載入", "err"); return; }
  const aoa = [
    ["Test Time", "Test Time", "Group", "Test ID", "Chinese Name", "English Name", "Gender", "DOB yyyy/mm/dd"],
    ["09:00:00", "09:15:00", "A組", 1, "吳霆洭", "Ng Ting Hon", "M", "2005-05-14"],
    ["09:00:00", "09:15:00", "A組", 2, "林思穎", "Lam Sze Wing", "F", "2009-07-17"],
  ];
  const wb = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet(aoa), "Athletes");
  window.XLSX.writeFile(wb, "Template.xlsx");
}

function downloadProtocolTemplateXlsx() {
  if (!window.XLSX) { toast("Excel 模組未載入", "err"); return; }
  const current = state.board?.stages || [];
  const aoa = [
    ["項目名稱", "測試時間(秒)", "休息時間(秒)", "阻力規則(table/table+1/free)", "踏頻要求", "指標模式(power4/power2)"],
    ...current.map((s) => [s.stage_name, s.work_duration_sec, s.rest_after_sec, s.resistance_rule || "table", s.cadence_note || "", s.metrics_mode || "power4"]),
  ];
  const wb = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet(aoa), "TestProtocol");
  window.XLSX.writeFile(wb, "Test_Protocol_Template.xlsx");
}

async function downloadResistanceTemplateXlsx() {
  if (!window.XLSX) { toast("Excel 模組未載入", "err"); return; }
  const res = await gasApi("get_rules", { session_id: state.currentSessionId });
  const rules = res.rules || [];
  const pick = (model, gender) => rules.filter((r) => r.bike_model === model && r.gender === gender).sort((a, b) => Number(a.min_weight_kg) - Number(b.min_weight_kg));
  const pm = pick("Pro", "男"), pf = pick("Pro", "女"), tm = pick("Trainer", "男"), tf = pick("Trainer", "女");
  const fmtBand = (r) => !r ? "" : Number(r.min_weight_kg) === 0 ? `< ${Number(r.max_weight_kg) + 1}` : Number(r.max_weight_kg) >= 999 ? `≥ ${r.min_weight_kg}` : `${r.min_weight_kg}–${r.max_weight_kg}`;
  const aoa = [
    ["Wattbike 建議阻力設定（10 秒及 1 分鐘測試） Recommended Resistance Settings"],
    ["體重先四捨五入至整數 kg 再對應級別（例：55.4 kg → 55 kg → 51–55；55.5 kg → 56 kg → 56–60）"],
    ["Wattbike Pro · 男 Male", "", "", "Wattbike Pro · 女 Female", "", "", "Wattbike Trainer · 男 Male", "", "", "Wattbike Trainer · 女 Female", "", ""],
    ["體重 (kg)", "Air 風門", "Mag 阻力", "體重 (kg)", "Air 風門", "Mag 阻力", "體重 (kg)", "Air 風門", "Mag 阻力", "體重 (kg)", "Air 風門", "Mag 阻力"],
  ];
  const maxLen = Math.max(pm.length, pf.length, tm.length, tf.length);
  for (let i = 0; i < maxLen; i++) {
    aoa.push([
      fmtBand(pm[i]), pm[i]?.air_brake ?? "", pm[i]?.magnet_brake ?? "",
      fmtBand(pf[i]), pf[i]?.air_brake ?? "", pf[i]?.magnet_brake ?? "",
      fmtBand(tm[i]), tm[i]?.air_brake ?? "", tm[i]?.magnet_brake ?? "",
      fmtBand(tf[i]), tf[i]?.air_brake ?? "", tf[i]?.magnet_brake ?? "",
    ]);
  }
  const wb = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet(aoa), "Resistance");
  window.XLSX.writeFile(wb, "Wattbike 建議阻力設定.xlsx");
}

function openProtocolManagerModal(adminContainer, initialStages = null) {
  let stages = (initialStages || state.board?.stages || []).map((s) => ({ ...s }));

  const renderProto = () => {
    showModal("Test Protocol 測試程序管理（僅管理員）", `
      <div class="stack-md">
        <div class="row-wrap">
          <label class="field" style="flex:1;">
            <span>或從 Excel 匯入程序預覽 (.xlsx)</span>
            <input id="proto-excel-inp" type="file" accept=".xlsx,.xls,.csv" />
          </label>
          <button type="button" class="btn btn-outline btn-sm" id="proto-load-excel-btn">載入 Excel 預覽</button>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>序</th><th>項目名稱</th><th>測試(秒)</th><th>休息(秒)</th><th>阻力規則</th><th>指標</th><th>調序</th></tr></thead>
            <tbody>
              ${stages.map((st, i) => `
                <tr>
                  <td>${i + 1}</td>
                  <td><input class="input" style="width:96px;padding:4px;font-size:12px;" data-pf="${i}:stage_name" value="${esc(st.stage_name)}" /></td>
                  <td><input class="input" style="width:64px;padding:4px;font-size:12px;" type="number" data-pf="${i}:work_duration_sec" value="${st.work_duration_sec}" /></td>
                  <td><input class="input" style="width:68px;padding:4px;font-size:12px;" type="number" data-pf="${i}:rest_after_sec" value="${st.rest_after_sec}" /></td>
                  <td>
                    <select class="input" style="width:86px;padding:4px;font-size:12px;" data-pf="${i}:resistance_rule">
                      <option value="table" ${st.resistance_rule === "table" ? "selected" : ""}>左表</option>
                      <option value="table+1" ${st.resistance_rule === "table+1" ? "selected" : ""}>左表+1</option>
                      <option value="free" ${st.resistance_rule === "free" ? "selected" : ""}>自選阻力</option>
                    </select>
                  </td>
                  <td>
                    <select class="input" style="width:82px;padding:4px;font-size:12px;" data-pf="${i}:metrics_mode">
                      <option value="power4" ${st.metrics_mode === "power4" ? "selected" : ""}>4指標</option>
                      <option value="power2" ${st.metrics_mode === "power2" ? "selected" : ""}>2指標</option>
                    </select>
                  </td>
                  <td class="row-wrap">
                    <button type="button" class="btn btn-outline btn-sm" data-pmove="${i}:-1" ${i === 0 ? "disabled" : ""}>↑</button>
                    <button type="button" class="btn btn-outline btn-sm" data-pmove="${i}:1" ${i === stages.length - 1 ? "disabled" : ""}>↓</button>
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
        <div class="row-between">
          <button type="button" class="btn btn-outline" id="save-proto-default">儲存為系統預設程序 (Default)</button>
          <button type="button" class="btn btn-primary" id="save-proto-session">僅套用至本場次</button>
        </div>
      </div>
    `);

    document.querySelectorAll("[data-pf]").forEach((el) => {
      el.onchange = () => {
        const [i, f] = el.dataset.pf.split(":");
        stages[Number(i)][f] = f.includes("sec") ? Number(el.value) : el.value;
      };
    });
    document.querySelectorAll("[data-pmove]").forEach((btn) => {
      btn.onclick = () => {
        const [i, delta] = btn.dataset.pmove.split(":").map(Number);
        const j = i + delta;
        [stages[i], stages[j]] = [stages[j], stages[i]];
        renderProto();
      };
    });
    document.getElementById("proto-load-excel-btn").onclick = async () => {
      const inp = document.getElementById("proto-excel-inp");
      if (!inp.files.length) return;
      const parsed = window.WattbikeExcel.parseProtocolWorkbook(await inp.files[0].arrayBuffer());
      if (parsed.errors.length) { toast(parsed.errors[0], "err"); return; }
      stages = parsed.stages;
      renderProto();
    };
    const doSave = async (btn, sid) => {
      await withBusy(btn, "儲存中...", async () => {
        try {
          await gasApi("save_protocol", { session_id: sid, stages });
          toast(sid === 0 ? "已更新系統預設測試程序" : "已更新本場次獨立測試程序", "ok");
          closeModal();
          await loadBoard();
          renderAdminTab(adminContainer);
        } catch (err) { toast(err.message, "err"); }
      });
    };
    document.getElementById("save-proto-default").onclick = (e) => doSave(e.currentTarget, 0);
    document.getElementById("save-proto-session").onclick = (e) => doSave(e.currentTarget, state.currentSessionId);
  };
  renderProto();
}

function openSessionAthleteModal(ath, adminContainer) {
  const isEdit = Boolean(ath);
  showModal(isEdit ? `編輯場次運動員 (${ath.name})` : "新增運動員至本場次", `
    <form id="sess-ath-form" class="stack-sm">
      <div class="grid-2">
        <label class="field"><span>Test ID</span><input name="test_id" value="${esc(ath?.test_id || ath?.squad_code || "")}" required /></label>
        <label class="field"><span>組別 (Group)</span><input name="group" value="${esc(ath?.batch_name || "A組")}" required /></label>
        <label class="field"><span>開始時間</span><input name="start_time" value="${esc(ath?.scheduled_time || "09:00")}" /></label>
        <label class="field"><span>結束時間</span><input name="end_time" value="${esc(ath?.end_time || "09:15")}" /></label>
        <label class="field"><span>中文姓名</span><input name="chinese_name" value="${esc(ath?.chinese_name || ath?.name || "")}" required /></label>
        <label class="field"><span>英文姓名</span><input name="english_name" value="${esc(ath?.english_name || "")}" /></label>
        <label class="field"><span>性別</span><select name="gender"><option value="男" ${ath?.gender === "男" ? "selected" : ""}>男</option><option value="女" ${ath?.gender === "女" ? "selected" : ""}>女</option></select></label>
        <label class="field"><span>出生日期 (YYYY-MM-DD)</span><input name="dob" value="${esc(ath?.dob || "")}" /></label>
      </div>
      <button type="submit" class="btn btn-primary">${isEdit ? "儲存修改（僅影響本場次）" : "新增至本場次"}</button>
    </form>
  `);
  document.getElementById("sess-ath-form").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      session_id: state.currentSessionId,
      test_id: fd.get("test_id"),
      group: fd.get("group"),
      start_time: fd.get("start_time"),
      end_time: fd.get("end_time"),
      chinese_name: fd.get("chinese_name"),
      english_name: fd.get("english_name"),
      gender: fd.get("gender"),
      dob: fd.get("dob"),
    };
    try {
      if (isEdit) {
        await gasApi("update_session_athlete", { ...payload, athlete_id: ath.athlete_id });
        toast("已更新本場次運動員資料", "ok");
      } else {
        await gasApi("add_session_athlete", payload);
        toast("已新增運動員至本場次", "ok");
      }
      closeModal();
      await loadBoard();
      renderAdminTab(adminContainer);
    } catch (err) { toast(err.message, "err"); }
  };
}

function openChangePasswordModal() {
  showModal("修改 Admin 管理員密碼", `
    <form id="own-pw-form" class="stack-md">
      <label class="field"><span>原管理員密碼</span><input type="password" name="old_password" required /></label>
      <label class="field"><span>新密碼 (至少 4 位)</span><input type="password" name="new_password" minlength="4" required /></label>
      <label class="field"><span>再次確認新密碼</span><input type="password" name="confirm_password" minlength="4" required /></label>
      <button type="submit" class="btn btn-primary">確認修改密碼</button>
    </form>
  `);
  document.getElementById("own-pw-form").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    if (fd.get("new_password") !== fd.get("confirm_password")) { toast("兩次輸入的新密碼不一致", "err"); return; }
    try {
      await gasApi("change_password", { old_password: fd.get("old_password"), new_password: fd.get("new_password") });
      toast("管理員密碼已成功更新", "ok");
      closeModal();
    } catch (err) { toast(err.message, "err"); }
  };
}

// ---------------- Modals, Timers & Sync ----------------
function showModal(title, html) {
  document.getElementById("modal-title").textContent = title;
  document.getElementById("modal-body").innerHTML = html;
  document.getElementById("modal-backdrop").classList.remove("hidden");
}
function closeModal() { document.getElementById("modal-backdrop").classList.add("hidden"); }

setInterval(() => {
  // 1. Drift-proof alert evaluation for active testing athletes (works even if card is collapsed or offscreen)
  if (state.board?.athletes) {
    const stagesMeta = state.board.stages || [];
    const watched = state.board.athletes.filter((a) => {
      if (a.exec_status !== "in_progress") return false;
      return state.testingScope === "all" || a.active_coach_id === state.user?.id;
    });
    watched.forEach((occ) => {
      const info = getActiveRestInfo(occ, stagesMeta);
      if (!info) return;
      const ends = info.endsAt;
      const rem = secondsUntil(ends);
      if (rem <= 10 && rem > 3 && !state.alertedTimers.has(`${ends}:10`)) {
        state.alertedTimers.add(`${ends}:10`);
        playTimerAlert("pre10");
      }
      if ((rem === 3 || rem === 2 || rem === 1) && !state.alertedTimers.has(`${ends}:${rem}`)) {
        state.alertedTimers.add(`${ends}:${rem}`);
        playTimerAlert("tick321");
      }
      if (rem <= 0 && rem >= -5 && !state.alertedTimers.has(`${ends}:0`)) {
        state.alertedTimers.add(`${ends}:0`);
        playTimerAlert("done");
        toast(`⏰ #${occ.squad_code} ${occ.name} 休息完畢，可開始下一段！`, "ok");
      }
    });
  }

  // 2. Live DOM countdown updates (in-place without re-rendering inputs)
  document.querySelectorAll("[data-countdown-ends]").forEach((el) => {
    const ends = el.dataset.countdownEnds;
    const rem = secondsUntil(ends);
    if (el.classList.contains("timer-clock")) {
      el.textContent = rem <= 0 ? "00:00" : formatSeconds(rem);
      const box = el.closest("[data-timer-box-ends]");
      if (box) {
        box.classList.toggle("ready", rem <= 0);
        box.classList.toggle("urgent", rem > 0 && rem <= 10);
        const statusEl = box.querySelector("[data-timer-status]");
        if (statusEl && rem <= 0) {
          statusEl.textContent = box.dataset.nextStage
            ? `休息時間已達標 — 可以開始 ${box.dataset.nextStage}！`
            : "休息時間已達標 — 可開始下一段測試";
        }
      }
      const card = el.closest(".bike-card");
      if (card) {
        card.classList.toggle("rest-done", rem <= 0);
        card.classList.toggle("resting-urgent", rem > 0 && rem <= 10);
        const readyBtn = card.querySelector("[data-ready-btn]");
        if (readyBtn && rem <= 0 && readyBtn.dataset.wasWaiting === "1") {
          readyBtn.dataset.wasWaiting = "0";
          readyBtn.className = "btn btn-success btn-lg btn-ready-pulse";
          const stName = readyBtn.dataset.stageName || "下一段";
          const restMin = Number(readyBtn.dataset.restMin || 0);
          readyBtn.textContent = restMin > 0
            ? `完成「${stName}」及開始休息 (${restMin} 分鐘倒數)`
            : `完成「${stName}」並輸入最後成績`;
        }
      }
    } else if (el.closest(".timer-nav-pill")) {
      const pill = el.closest(".timer-nav-pill");
      el.textContent = rem <= 0 ? "可開波 ✓" : `休 ${formatSeconds(rem)}`;
      pill.classList.toggle("is-ready", rem <= 0);
      pill.classList.toggle("is-urgent", rem > 0 && rem <= 10);
      pill.classList.toggle("is-resting", rem > 10);
    } else {
      el.textContent = rem <= 0 ? "休息完 ✓" : `休 ${formatSeconds(rem)}`;
    }
  });

  syncWakeLock();
}, 500);

// 6-second live sync with Google Sheets (pauses in background or during active writes/typing)
setInterval(async () => {
  if (document.hidden || state.inFlightWrites > 0) return;
  if (!state.token || !state.currentSessionId || !getGasUrl()) return;
  try {
    await loadBoard();
    if (!isUserActivelyTyping()) renderCurrentTab();
  } catch (_) {}
}, 6000);

// ---------------- Event Listeners ----------------
document.getElementById("save-gas-url-btn").onclick = () => {
  const val = document.getElementById("gas-url-input").value.trim();
  if (!val.startsWith("https://script.google.com/")) { toast("請輸入正確的 Apps Script 網址", "err"); return; }
  localStorage.setItem(GAS_URL_KEY, val);
  document.getElementById("gas-url-panel").classList.add("hidden");
  toast("Google Sheets API 網址已儲存", "ok");
};

document.getElementById("edit-gas-url-link").onclick = () => {
  document.getElementById("gas-url-input").value = getGasUrl();
  document.getElementById("gas-url-panel").classList.toggle("hidden");
};

document.getElementById("login-form").onsubmit = async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("login-error");
  errEl.classList.add("hidden");
  const submitBtn = e.target.querySelector('button[type="submit"]');
  await withBusy(submitBtn, "登入中...", async () => {
    try {
      const data = await gasApi("login", {
        username: document.getElementById("login-username").value,
        password: document.getElementById("login-password").value,
        remember_me: document.getElementById("login-remember").checked,
      });
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem("wb_ghp_token", data.token);
      await enterApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  });
};

document.getElementById("banner-change-pw-btn").onclick = openChangePasswordModal;
document.getElementById("logout-btn").onclick = logout;
document.getElementById("modal-close").onclick = closeModal;
document.getElementById("modal-backdrop").onclick = (e) => { if (e.target.id === "modal-backdrop") closeModal(); };
document.getElementById("sound-toggle-btn").onclick = (e) => {
  unlockAudio();
  state.soundEnabled = !state.soundEnabled;
  e.currentTarget.textContent = state.soundEnabled ? "🔔" : "🔕";
  if (state.soundEnabled) beep(880, 120);
};
document.addEventListener("pointerdown", unlockAudio, { once: true, passive: true });
document.addEventListener("visibilitychange", syncWakeLock);
document.getElementById("session-select").onchange = async (e) => {
  state.currentSessionId = Number(e.target.value);
  localStorage.setItem("wb_ghp_session_id", String(state.currentSessionId));
  await loadBoard();
  renderCurrentTab();
};
document.querySelectorAll("#main-tabs .tab-btn").forEach((btn) => {
  btn.onclick = () => switchTab(btn.dataset.tab);
});

window.addEventListener("online", flushOfflineQueue);
bootstrap();
