const OFFLINE_QUEUE_KEY = "wb_ghp_offline_queue_v1";
const STAGE_DRAFTS_KEY = "wb_ghp_stage_drafts_v1";
const GAS_URL_KEY = "wb_gas_url_v1";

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
  { key: "need_height", label: "待度高・坐高", color: "#334155", match: (a) => a.flow_status === "scheduled" },
  { key: "need_weight", label: "待磅重", color: "#1d4ed8", match: (a) => a.flow_status === "height_done" },
  { key: "ready", label: "可上機", color: "#b45309", match: (a) => ["weight_done", "room_ready"].includes(a.flow_status) },
  { key: "testing", label: "測試中", color: "#0e7490", match: (a) => a.flow_status === "testing" },
  { key: "completed", label: "已完成", color: "#15803d", match: (a) => a.flow_status === "completed" },
  { key: "out", label: "缺席 / 中止", color: "#b91c1c", match: (a) => ["dns", "dnf"].includes(a.flow_status) },
];

const state = {
  token: localStorage.getItem("wb_ghp_token") || "",
  user: null,
  sessions: [],
  currentSessionId: Number(localStorage.getItem("wb_ghp_session_id")) || null,
  board: null,
  activeTab: "dashboard",
  dashGroup: "ALL",
  batchFilter: "ALL",
  searchText: "",
  selectedAthleteA: null,
  selectedAthleteB: null,
  visibleBikes: JSON.parse(localStorage.getItem("wb_ghp_visible_bikes") || "[1,2,3,4,5,6]"),
  selectedStagePerExec: {},
  stageDrafts: JSON.parse(localStorage.getItem(STAGE_DRAFTS_KEY) || "{}"),
  offlineQueue: JSON.parse(localStorage.getItem(OFFLINE_QUEUE_KEY) || "[]"),
  soundEnabled: true,
  alertedTimers: new Set(),
  athletesAll: [],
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

function beep(freq = 880, durationMs = 180) {
  if (!state.soundEnabled) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    gain.gain.value = 0.12;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    setTimeout(() => { osc.stop(); ctx.close(); }, durationMs);
  } catch (_) {}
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
  document.getElementById("user-display-name").textContent = state.user.display_name;
  document.getElementById("user-role-badge").textContent = state.user.role === "admin" ? "行政管理員" : "教練/工作人員";
  document.getElementById("default-pw-banner").classList.toggle("hidden", !(SHOW_DEFAULT_PW_BANNER && state.user.using_default_password));

  await loadSessions();
  await loadBoard();
  flushOfflineQueue();
  renderCurrentTab();
}

async function loadSessions() {
  const res = await gasApi("list_sessions");
  state.sessions = res.sessions || [];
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
  state.board = await gasApi("get_board", { session_id: state.currentSessionId });
  const badge = document.getElementById("ws-badge");
  if (badge) {
    badge.className = "badge badge-live";
    badge.textContent = "● Google Sheets 同步";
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
    <div class="card row-wrap" style="margin-bottom:14px;">
      <input id="filter-search" class="input" style="max-width:240px;" type="search" placeholder="搜尋編號或姓名..." value="${esc(state.searchText)}" />
      <select id="filter-batch" class="input" style="max-width:210px;">
        <option value="ALL">全部組別 (${state.board?.athletes.length || 0}人)</option>
        ${batches.map((b) => `<option value="${esc(b.id)}" ${state.batchFilter === String(b.id) ? "selected" : ""}>${esc(b.scheduled_time)} ${esc(b.batch_name)}</option>`).join("")}
      </select>
      <button type="button" class="btn btn-outline btn-sm" id="manual-refresh-btn">↻ 重新同步</button>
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
  if (a.flow_status === "testing" && a.bike_station_no) {
    const resting = a.stage_results.find((s) => s.stage_status === "resting");
    const done = a.stage_results.filter((s) => s.stage_status === "completed").length;
    let txt = `<b>Bike #${a.bike_station_no}</b> (${esc(a.bike_model)}) · 已完成 ${done}/4 段`;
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
          ${members.map((a) => `
            <div class="ath-line">
              <div class="who"><b>${esc(a.squad_code)} ${esc(a.name)}</b> <small style="color:#64748b;">${esc(a.gender)} · ${esc(a.squad_group)}</small></div>
              <div class="meta">${athleteProgressMeta(a)}</div>
              <div class="act">
                <span class="status-chip st-${esc(a.flow_status)}">${STATUS_LABELS[a.flow_status] || a.flow_status}</span>
                ${["scheduled", "height_done", "weight_done", "room_ready"].includes(a.flow_status)
                  ? `<button type="button" class="btn btn-outline btn-sm" data-mark-dns="${a.athlete_id}">缺席</button>`
                  : a.flow_status === "dns"
                    ? `<button type="button" class="btn btn-outline btn-sm" data-undo-dns="${a.athlete_id}:${restoreStatusFor(a)}">取消缺席</button>`
                    : ""}
              </div>
            </div>
          `).join("")}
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
        <div class="stat-label">全部</div><div class="pipe-num">${list.length}</div>
      </button>
      ${PROGRESS_GROUPS.map((g) => `
        <button type="button" class="pipe-card ${state.dashGroup === g.key ? "active" : ""}" data-dash-group="${g.key}">
          <div class="stat-label">${g.label}</div><div class="pipe-num" style="color:${g.color};">${groupCounts[g.key]}</div>
        </button>
      `).join("")}
    </div>

    <div class="card" style="margin-bottom:12px;">
      <div class="row-between" style="margin-bottom:8px;">
        <h3 style="margin:0;">單車機台即時狀況</h3>
        <span style="font-size:12px; color:#64748b;">點擊機台前往 Wattbike 測試頁</span>
      </div>
      <div class="bike-strip">
        ${state.board.bikes.map((b) => {
          const occ = b.occupied_by;
          if (!occ) {
            return `<button type="button" class="bike-mini free" data-goto-bikes="1"><b>Bike #${b.bike_no}</b><div style="font-size:12px;">${esc(b.default_model)} · 空閒</div></button>`;
          }
          const resting = occ.stage_results.find((s) => s.stage_status === "resting");
          const cur = state.board.stages.find((s) => Number(s.stage_order) === occ.current_stage_order);
          const done = occ.stage_results.filter((s) => s.stage_status === "completed").length;
          return `
            <button type="button" class="bike-mini ${resting ? "rest" : "busy"}" data-goto-bikes="1">
              <b>Bike #${b.bike_no}</b> <small>${esc(occ.bike_model)}</small>
              <div style="font-size:13px; font-weight:700;">${esc(occ.name)}</div>
              <div style="font-size:12px;">${resting?.rest_ends_at
                ? `<span data-countdown-ends="${esc(resting.rest_ends_at)}">休 ${formatSeconds(secondsUntil(resting.rest_ends_at))}</span>`
                : `${esc(cur?.stage_name || "")}`} · ${done}/4</div>
            </button>
          `;
        }).join("")}
      </div>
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

// ---------------- Tab 2: Height + Sitting Height ----------------
function renderStationA(container) {
  const list = getFilteredAthletes();
  const sel = list.find((a) => a.athlete_id === state.selectedAthleteA) || state.board.athletes.find((a) => a.athlete_id === state.selectedAthleteA) || list[0];
  if (sel) state.selectedAthleteA = sel.athlete_id;

  container.innerHTML = `
    ${renderFilterBar()}
    <div class="grid-2">
      <div class="card stack-sm pick-list">
        <div class="row-between">
          <h3 style="margin:0;">度高・坐高</h3>
          <span class="badge st-height_done">待量度 ${list.filter((a) => a.height_cm == null).length} 人</span>
        </div>
        ${list.map((a) => `
          <button type="button" class="athlete-row-btn ${sel?.athlete_id === a.athlete_id ? "selected" : ""}" data-pick-a="${a.athlete_id}">
            <div>
              <div><b>${esc(a.squad_code)} ${esc(a.name)}</b> <small style="color:#64748b;">(${esc(a.batch_name || "")} ${esc(a.scheduled_time || "")})</small></div>
              <div style="font-size:12px; color:#475569;">身高: ${a.height_cm ?? "未輸入"} cm ｜ 坐高: ${a.sitting_height_cm ?? "未輸入"} cm</div>
            </div>
            <span class="status-chip ${a.height_cm != null ? "st-completed" : "st-scheduled"}">${a.height_cm != null ? "已量度" : "待量度"}</span>
          </button>
        `).join("")}
      </div>

      <div class="card stack-md entry-panel">
        ${sel ? `
          <div class="row-between">
            <div>
              <h2 style="margin:0;">${esc(sel.name)} <small style="color:#64748b;">${esc(sel.squad_code)}</small></h2>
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
              <span>90° 坐高 Sitting Height (cm) — 只供紀錄及成長追蹤，不顯示於測試機台</span>
              <input id="inp-sitting" class="input-lg" type="number" step="0.1" inputmode="decimal" value="${sel.sitting_height_cm ?? ""}" placeholder="例如 90.2" required />
            </label>
            <button type="submit" class="btn btn-primary btn-lg">儲存身高及坐高 (並跳至下一位)</button>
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
        const nextPending = state.board.athletes.find((a) => a.height_cm == null && (state.batchFilter === "ALL" || String(a.batch_id) === state.batchFilter));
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
    };
  }
}

// ---------------- Tab 3: Weight + Auto Resistance ----------------
function renderStationB(container) {
  const list = getFilteredAthletes();
  const sel = list.find((a) => a.athlete_id === state.selectedAthleteB) || state.board.athletes.find((a) => a.athlete_id === state.selectedAthleteB) || list[0];
  if (sel) state.selectedAthleteB = sel.athlete_id;

  const matrix = sel?.resistance_matrix || { Pro: {}, Trainer: {} };
  const hasWeight = sel?.weight_kg != null;

  container.innerHTML = `
    ${renderFilterBar()}
    <div class="grid-2">
      <div class="card stack-sm pick-list">
        <div class="row-between">
          <h3 style="margin:0;">磅重・配阻</h3>
          <span class="badge st-weight_done">待磅重 ${list.filter((a) => a.weight_kg == null).length} 人</span>
        </div>
        ${list.map((a) => `
          <button type="button" class="athlete-row-btn ${sel?.athlete_id === a.athlete_id ? "selected" : ""}" data-pick-b="${a.athlete_id}">
            <div>
              <div><b>${esc(a.squad_code)} ${esc(a.name)}</b> <small>(${esc(a.gender)})</small></div>
              <div style="font-size:12px; color:#475569;">身高: ${a.height_cm ?? "-"} cm ｜ 體重: <b>${a.weight_kg ?? "待磅重"} kg</b></div>
            </div>
            <span class="status-chip ${a.weight_kg != null ? "st-completed" : a.height_cm != null ? "st-height_done" : "st-scheduled"}">
              ${a.weight_kg != null ? "已配阻" : a.height_cm != null ? "已度高・待磅重" : "未度高"}
            </span>
          </button>
        `).join("")}
      </div>

      <div class="card stack-md entry-panel">
        ${sel ? `
          <div class="row-between">
            <div>
              <h2 style="margin:0;">${esc(sel.name)} <small style="color:#64748b;">${esc(sel.squad_code)} (${esc(sel.gender)})</small></h2>
              <div style="font-size:13px; color:#475569;">${esc(sel.squad_group)} ｜ 身高：${sel.height_cm ?? "未量度"} cm</div>
            </div>
            <span class="status-chip st-${esc(sel.flow_status)}">${STATUS_LABELS[sel.flow_status]}</span>
          </div>

          <form id="station-b-form" class="stack-sm">
            <label class="field">
              <span>實測體重 Weight (kg)</span>
              <input id="inp-weight" class="input-lg" type="number" step="0.1" inputmode="decimal" value="${sel.weight_kg ?? ""}" placeholder="例如 56.4" required />
            </label>
            <button type="submit" class="btn btn-primary btn-lg">儲存體重並計算風門 / 阻力</button>
          </form>

          <div class="stack-sm">
            <div style="font-weight:700; font-size:14px;">自動配對建議設定（已同步至測試室平板）：</div>
            ${["Pro", "Trainer"].map((model) => `
              <div class="res-box ${model === "Pro" ? "res-box-pro" : "res-box-trainer"}">
                <div class="row-between">
                  <b>Wattbike ${model}</b>
                  <small>${hasWeight ? `${sel.gender} · ${sel.weight_kg} kg` : "輸入體重後顯示"}</small>
                </div>
                <div class="res-grid">
                  ${["10s", "1min", "5min"].map((sk) => {
                    const rule = matrix[model]?.[sk];
                    return `
                      <div class="res-pill">
                        <div class="lbl">${sk}</div>
                        <div class="num">${rule ? `風 ${rule.air_brake} / 阻 ${rule.magnet_brake}` : "-"}</div>
                      </div>
                    `;
                  }).join("")}
                </div>
              </div>
            `).join("")}
          </div>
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
      const weight_kg = Number(document.getElementById("inp-weight").value);
      const payload = {
        session_id: state.currentSessionId,
        athlete_id: sel.athlete_id,
        weight_kg,
        expected_version: sel.measurement_version ?? 1,
      };
      try {
        await gasApi("save_weight", payload);
        toast(`已儲存 ${sel.name} 體重 (${weight_kg} kg) 並完成配阻`, "ok");
        await loadBoard();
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
    };
  }
}

// ---------------- Tab 4: Wattbike Multi-Bike Testing ----------------
function renderStationD(container) {
  const bikes = state.board.bikes;
  const stagesMeta = state.board.stages;
  const assignable = state.board.athletes.filter(
    (a) => a.flow_status !== "completed" && a.flow_status !== "dnf" && a.flow_status !== "dns"
  );
  const visible = bikes.filter((b) => state.visibleBikes.includes(b.bike_no));

  container.innerHTML = `
    <div class="card row-between" style="margin-bottom:14px;">
      <div class="row-wrap">
        <b>顯示機台（勾選自己負責的單車）：</b>
        ${bikes.map((b) => `
          <label style="display:inline-flex; align-items:center; gap:5px; font-weight:700; cursor:pointer; padding:4px 8px; background:#f1f5f9; border-radius:8px;">
            <input type="checkbox" data-toggle-bike="${b.bike_no}" ${state.visibleBikes.includes(b.bike_no) ? "checked" : ""} />
            Bike #${b.bike_no}
          </label>
        `).join("")}
      </div>
      <button type="button" class="btn btn-outline btn-sm" id="refresh-bikes-btn">↻ 同步室況</button>
    </div>

    <div class="grid-bikes">
      ${visible.map((b) => renderBikeCard(b, stagesMeta, assignable)).join("")}
    </div>
  `;

  container.querySelectorAll("[data-toggle-bike]").forEach((chk) => {
    chk.onchange = () => {
      const no = Number(chk.dataset.toggleBike);
      if (chk.checked) { if (!state.visibleBikes.includes(no)) state.visibleBikes.push(no); }
      else { state.visibleBikes = state.visibleBikes.filter((x) => x !== no); }
      state.visibleBikes.sort((a, b) => a - b);
      localStorage.setItem("wb_ghp_visible_bikes", JSON.stringify(state.visibleBikes));
      renderStationD(container);
    };
  });

  document.getElementById("refresh-bikes-btn").onclick = async () => { await loadBoard(); renderStationD(container); };
  bindBikeCardEvents(container);
}

function renderBikeCard(bike, stagesMeta, assignable) {
  const occ = bike.occupied_by;
  if (!occ) {
    const sorted = [...assignable]
      .filter((a) => a.exec_status !== "in_progress")
      .sort((a, b) => {
        const sc = (x) => (x.flow_status === "weight_done" ? 0 : x.flow_status === "height_done" ? 1 : 2);
        return sc(a) - sc(b);
      });

    return `
      <div class="bike-card">
        <div class="bike-head">
          <div><b>Bike #${bike.bike_no}</b> · <small>空閒機台</small></div>
          <span class="badge st-completed">準備就緒</span>
        </div>
        <div class="bike-body stack-md">
          <div style="font-size:13px; color:#475569;">選擇已磅重運動員，開始既定測試（10s → R2m → 10s → R2m → 1m → R5m → 5m）：</div>
          <label class="field">
            <span>選擇運動員</span>
            <select class="input" id="assign-ath-${bike.bike_no}">
              <option value="">-- 請選擇運動員 --</option>
              ${sorted.map((a) => `<option value="${a.athlete_id}">${esc(a.squad_code)} ${esc(a.name)} (${a.weight_kg ? a.weight_kg + "kg" : "未磅重"}) [${STATUS_LABELS[a.flow_status]}]</option>`).join("")}
            </select>
          </label>
          <label class="field">
            <span>本機台型號 (可隨時切換)</span>
            <select class="input" id="assign-model-${bike.bike_no}">
              <option value="Pro" ${bike.default_model === "Pro" ? "selected" : ""}>Wattbike Pro</option>
              <option value="Trainer" ${bike.default_model === "Trainer" ? "selected" : ""}>Wattbike Trainer</option>
            </select>
          </label>
          <button type="button" class="btn btn-primary btn-lg" data-start-bike="${bike.bike_no}">上機並載入既定測試</button>
        </div>
      </div>
    `;
  }

  const execId = occ.execution_id;
  const activeOrder = state.selectedStagePerExec[execId] || occ.current_stage_order || 1;
  const stMeta = stagesMeta.find((s) => Number(s.stage_order) === activeOrder) || stagesMeta[0];
  const sr = occ.stage_results.find((s) => Number(s.stage_order) === activeOrder) || occ.stage_results[0];

  const recRes = occ.resistance_matrix?.[occ.bike_model]?.[stMeta.rule_stage_key] || {};
  const displayAir = sr?.air_brake ?? recRes.air_brake ?? "-";
  const displayMag = sr?.magnet_brake ?? recRes.magnet_brake ?? "-";
  const lockedByOther = occ.lock_active && occ.active_coach_id && occ.active_coach_id !== state.user.id;
  const isResting = sr?.rest_started_at != null;
  const restRem = sr?.rest_ends_at ? secondsUntil(sr.rest_ends_at) : 0;
  const hasRestPhase = Number(stMeta.rest_after_sec) > 0;

  let cardClass = "bike-card active";
  if (isResting && hasRestPhase && restRem <= 0 && sr.stage_status !== "completed") cardClass = "bike-card rest-done";
  else if (isResting && hasRestPhase && restRem <= 10) cardClass = "bike-card resting-urgent";

  const draftKey = `${execId}:${activeOrder}`;
  const draft = state.stageDrafts[draftKey] || {};
  const valAir = draft.air_brake ?? (sr?.air_brake ?? recRes.air_brake ?? "");
  const valMag = draft.magnet_brake ?? (sr?.magnet_brake ?? recRes.magnet_brake ?? "");
  const valPP = draft.peak_power_w ?? (sr?.peak_power_w ?? "");
  const valAP = draft.avg_power_w ?? (sr?.avg_power_w ?? "");
  const valPC = draft.peak_cadence_rpm ?? (sr?.peak_cadence_rpm ?? "");
  const valAC = draft.avg_cadence_rpm ?? (sr?.avg_cadence_rpm ?? "");

  return `
    <div class="${cardClass}" data-exec-card="${esc(execId)}">
      <div class="bike-head">
        <div><b>Bike #${bike.bike_no}</b> · <span>${esc(occ.squad_code)} <b>${esc(occ.name)}</b></span></div>
        <div class="model-toggle">
          <button type="button" class="${occ.bike_model === "Pro" ? "active" : ""}" data-switch-model="${esc(execId)}:Pro">Pro</button>
          <button type="button" class="${occ.bike_model === "Trainer" ? "active" : ""}" data-switch-model="${esc(execId)}:Trainer">Trainer</button>
        </div>
      </div>

      <div class="bike-body">
        <div class="setup-banner">
          <div>
            <div style="font-size:11px; color:#475569; font-weight:700;">運動員體重 (${esc(occ.gender)})</div>
            <div class="setup-val">${occ.weight_kg ?? "未磅重"} kg</div>
          </div>
          <div>
            <div style="font-size:11px; color:#475569; font-weight:700;">${esc(occ.bike_model)} · ${esc(stMeta.stage_name)} 建議設定</div>
            <div class="setup-val">風門 ${displayAir} ／ 阻力 ${displayMag}</div>
          </div>
        </div>

        <div class="row-between" style="font-size:12px;">
          <span>負責教練：<b>${esc(occ.active_coach_name || "未認領")}</b></span>
          ${lockedByOther
            ? `<button type="button" class="btn btn-warn btn-sm" data-takeover="${esc(execId)}:${bike.bike_no}:${occ.athlete_id}:${occ.bike_model}">接手機台</button>`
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

        ${!isResting ? `
          <div class="stack-sm" style="background:#f8fafc; padding:12px; border-radius:12px; border:1px solid #e2e8f0;">
            <div class="row-between">
              <b>目前階段：${esc(stMeta.stage_name)}</b>
              <span style="font-size:12px; color:#475569;">${hasRestPhase ? `完成後自動休息 ${Number(stMeta.rest_after_sec) / 60} 分鐘` : "最後一段測試"}</span>
            </div>
            <button type="button" class="btn btn-success btn-lg" data-start-rest="${esc(execId)}:${activeOrder}" ${lockedByOther ? "disabled" : ""}>
              ${hasRestPhase ? `完成及開始休息 (${Number(stMeta.rest_after_sec) / 60} 分鐘倒數)` : "完成測試並輸入最後成績"}
            </button>
          </div>
        ` : `
          ${hasRestPhase ? `
            <div class="timer-box ${restRem <= 0 ? "ready" : restRem <= 10 ? "urgent" : ""}" data-timer-box-ends="${esc(sr.rest_ends_at)}">
              <div style="font-size:12px; font-weight:700;">
                ${restRem <= 0 ? "休息時間已達標 — 可開始下一段測試" : `休息倒數中 (${esc(stMeta.stage_name)} 完成)`}
              </div>
              <div class="timer-clock" data-countdown-ends="${esc(sr.rest_ends_at)}">${restRem <= 0 ? "00:00" : formatSeconds(restRem)}</div>
              ${restRem <= 0 && sr.stage_status !== "completed" ? `<div style="font-size:12px; color:#b45309; font-weight:700;">請記得按下方「儲存本段成績」</div>` : ""}
            </div>
          ` : `<div class="alert alert-info">請輸入 5min 測試成績並按「儲存並完成全部測試」</div>`}

          <form class="stack-sm" data-save-stage-form="${esc(execId)}:${activeOrder}" data-version="${sr.version}">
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
              <button type="submit" class="btn btn-primary" style="flex:1;" ${lockedByOther ? "disabled" : ""}>
                ${sr.stage_status === "completed" ? "更新已儲存成績" : activeOrder === 4 ? "儲存並完成全部測試" : "儲存本段成績"}
              </button>
              ${sr.stage_status === "completed" && activeOrder < 4 ? `<button type="button" class="btn btn-outline" data-pick-stage="${esc(execId)}:${activeOrder + 1}">前往下一段 →</button>` : ""}
            </div>
          </form>
        `}

        <div class="row-between" style="padding-top:6px; border-top:1px solid #e2e8f0;">
          <small style="color:#64748b;">已完成 ${occ.stage_results.filter((x) => x.stage_status === "completed").length} / 4 段</small>
          <button type="button" class="btn btn-danger btn-sm" data-dnf-exec="${esc(execId)}">中止 (DNF)</button>
        </div>
      </div>
    </div>
  `;
}

function bindBikeCardEvents(container) {
  container.querySelectorAll("[data-start-bike]").forEach((btn) => {
    btn.onclick = async () => {
      const bikeNo = Number(btn.dataset.startBike);
      const athId = Number(document.getElementById(`assign-ath-${bikeNo}`).value);
      const model = document.getElementById(`assign-model-${bikeNo}`).value;
      if (!athId) { toast("請先選擇運動員", "err"); return; }
      try {
        await gasApi("assign_bike", { session_id: state.currentSessionId, athlete_id: athId, bike_station_no: bikeNo, bike_model: model });
        toast(`Bike #${bikeNo} 已開始測試`, "ok");
        await loadBoard();
        renderStationD(container);
      } catch (err) { toast(err.message, "err"); }
    };
  });

  container.querySelectorAll("[data-takeover]").forEach((btn) => {
    btn.onclick = async () => {
      const parts = btn.dataset.takeover.split(":");
      const bikeNo = Number(parts[2]);
      const athId = Number(parts[3]);
      const model = parts[4];
      if (!confirm("確定接手此機台的記錄控制權？")) return;
      try {
        await gasApi("assign_bike", { session_id: state.currentSessionId, athlete_id: athId, bike_station_no: bikeNo, bike_model: model, force_takeover: true });
        toast("已接手機台", "ok");
        await loadBoard();
        renderStationD(container);
      } catch (err) { toast(err.message, "err"); }
    };
  });

  container.querySelectorAll("[data-switch-model]").forEach((btn) => {
    btn.onclick = async () => {
      const idx = btn.dataset.switchModel.lastIndexOf(":");
      const execId = btn.dataset.switchModel.slice(0, idx);
      const model = btn.dataset.switchModel.slice(idx + 1);
      try {
        await gasApi("switch_bike_model", { execution_id: execId, bike_model: model });
        await loadBoard();
        renderStationD(container);
      } catch (err) { toast(err.message, "err"); }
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
      try {
        await gasApi("start_rest", { execution_id: execId, stage_order: order });
        state.selectedStagePerExec[execId] = order;
        beep(660, 140);
        await loadBoard();
        renderStationD(container);
      } catch (err) { toast(err.message, "err"); }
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
      try {
        await gasApi("save_stage", payload);
        delete state.stageDrafts[draftKey];
        saveDrafts();
        if (order === 4) { toast("已完成全部 4 段測試並計算 W/kg！", "ok"); beep(988, 220); }
        else { toast(`Stage ${order} 成績已儲存至 Google Sheets`, "ok"); }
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
    };
  });

  container.querySelectorAll("[data-dnf-exec]").forEach((btn) => {
    btn.onclick = async () => {
      const reason = prompt("請輸入中止 (DNF) 原因：", "身體不適");
      if (!reason) return;
      try {
        await gasApi("mark_dnf", { execution_id: btn.dataset.dnfExec, reason });
        toast("已標記中止並釋放單車機台", "info");
        await loadBoard();
        renderStationD(container);
      } catch (err) { toast(err.message, "err"); }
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
          <button type="button" class="btn btn-primary btn-sm" id="export-session-csv">匯出本場次 CSV (Excel 可直接開啟)</button>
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
  document.getElementById("export-session-csv").onclick = exportCurrentSessionCsv;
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

// ---------------- Tab 6: Admin ----------------
async function renderAdminTab(container) {
  const isAdmin = state.user.role === "admin";
  container.innerHTML = `
    <div class="grid-2">
      <div class="card stack-md">
        <h3 style="margin:0;">匯出成績與 Google Sheets 管理</h3>
        <p style="margin:0; font-size:13px; color:#475569;">所有測試名單、阻力規則及成績均直接儲存在你的 Google 試算表內（可直接於 Google Sheets 編輯 <code>Athletes</code> 與 <code>ResistanceRules</code> 分頁，或下載本場次 CSV）。</p>
        <div class="row-wrap">
          <button type="button" class="btn btn-primary" id="admin-export-csv">匯出本場次成績 CSV</button>
          <button type="button" class="btn btn-outline" id="admin-edit-gas">設定 Google Sheets API 網址</button>
        </div>
        ${isAdmin ? `
          <hr style="border:none; border-top:1px solid #e2e8f0; width:100%;" />
          <h3 style="margin:0;">建立新測試日場次</h3>
          <form id="new-session-form" class="stack-sm">
            <div class="grid-2">
              <label class="field"><span>測試日期</span><input type="date" name="session_date" value="${new Date().toISOString().slice(0, 10)}" required /></label>
              <label class="field"><span>單車機台數目</span><input type="number" name="bike_count" value="6" min="1" max="12" required /></label>
            </div>
            <label class="field"><span>場次名稱</span><input type="text" name="title" placeholder="例如：2027 新年梯隊測試" required /></label>
            <button type="submit" class="btn btn-primary btn-sm" style="align-self:flex-start;">建立場次</button>
          </form>
        ` : ""}
      </div>

      ${isAdmin ? `
        <div class="card stack-md">
          <div class="row-between">
            <h3 style="margin:0;">教練 / 工作人員帳號管理</h3>
            <button type="button" class="btn btn-primary btn-sm" id="add-user-btn">+ 新增帳號</button>
          </div>
          <div id="users-manage-list" style="max-height:260px; overflow-y:auto;">載入中...</div>
        </div>
      ` : `<div class="card"><div class="alert alert-warn">目前帳號為「教練/工作人員」，如需管理帳號或建立場次請以 admin 登入。</div></div>`}
    </div>
  `;

  document.getElementById("admin-export-csv").onclick = exportCurrentSessionCsv;
  if (isGasUrlFixed()) document.getElementById("admin-edit-gas").classList.add("hidden");
  document.getElementById("admin-edit-gas").onclick = () => {
    const val = prompt("請輸入 Google Apps Script 網頁應用程式網址：", getGasUrl());
    if (val !== null) {
      localStorage.setItem(GAS_URL_KEY, val.trim());
      toast("已更新連線網址", "ok");
    }
  };

  const formSess = document.getElementById("new-session-form");
  if (formSess) {
    formSess.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(formSess);
      try {
        const res = await gasApi("create_session", {
          session_date: fd.get("session_date"),
          title: fd.get("title"),
          bike_count: Number(fd.get("bike_count")),
        });
        state.currentSessionId = res.id;
        localStorage.setItem("wb_ghp_session_id", String(res.id));
        toast("已建立新測試場次", "ok");
        await loadSessions();
        await loadBoard();
        renderAdminTab(container);
      } catch (err) { toast(err.message, "err"); }
    };
  }

  if (isAdmin) {
    loadAdminUsersPanel();
    document.getElementById("add-user-btn").onclick = openAddUserModal;
  }
}

async function loadAdminUsersPanel() {
  const el = document.getElementById("users-manage-list");
  if (!el) return;
  const res = await gasApi("list_users");
  el.innerHTML = `
    <table>
      <thead><tr><th>帳號</th><th>名稱</th><th>權限</th><th>狀態</th><th>操作</th></tr></thead>
      <tbody>
        ${res.users.map((u) => `
          <tr>
            <td><b>${esc(u.username)}</b></td>
            <td>${esc(u.display_name)}</td>
            <td>${u.role === "admin" ? "管理員" : "教練/工作人員"}</td>
            <td><span class="status-chip ${u.is_active ? "st-completed" : "st-dns"}">${u.is_active ? "啟用" : "停用"}</span></td>
            <td class="row-wrap">
              <button type="button" class="btn btn-outline btn-sm" data-reset-pw="${u.id}:${esc(u.username)}">重設密碼</button>
              ${u.id !== state.user.id ? `<button type="button" class="btn btn-outline btn-sm" data-toggle-user="${u.id}:${u.is_active ? 0 : 1}">${u.is_active ? "停用" : "啟用"}</button>` : ""}
            </td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;

  el.querySelectorAll("[data-reset-pw]").forEach((btn) => {
    btn.onclick = async () => {
      const [uid, uname] = btn.dataset.resetPw.split(":");
      const npw = prompt(`請為帳號 ${uname} 設定新密碼（至少 6 個字元）：`);
      if (!npw) return;
      try {
        await gasApi("update_user", { user_id: Number(uid), new_password: npw });
        toast(`已更新 ${uname} 的密碼`, "ok");
      } catch (err) { toast(err.message, "err"); }
    };
  });

  el.querySelectorAll("[data-toggle-user]").forEach((btn) => {
    btn.onclick = async () => {
      const [uid, nextActive] = btn.dataset.toggleUser.split(":");
      try {
        await gasApi("update_user", { user_id: Number(uid), is_active: nextActive === "1" });
        loadAdminUsersPanel();
      } catch (err) { toast(err.message, "err"); }
    };
  });
}

function openAddUserModal() {
  showModal("新增教練 / 工作人員帳號", `
    <form id="add-user-form" class="stack-md">
      <label class="field"><span>登入帳號</span><input name="username" required /></label>
      <label class="field"><span>顯示名稱</span><input name="display_name" required /></label>
      <label class="field"><span>權限角色</span><select name="role"><option value="staff">教練 / 工作人員 (staff)</option><option value="admin">行政管理員 (admin)</option></select></label>
      <label class="field"><span>初始密碼 (至少 6 位)</span><input type="password" name="password" minlength="6" required /></label>
      <button type="submit" class="btn btn-primary">建立帳號</button>
    </form>
  `);
  document.getElementById("add-user-form").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await gasApi("create_user", { username: fd.get("username"), display_name: fd.get("display_name"), role: fd.get("role"), password: fd.get("password") });
      toast("帳號建立成功", "ok");
      closeModal();
      loadAdminUsersPanel();
    } catch (err) { toast(err.message, "err"); }
  };
}

function openChangePasswordModal() {
  showModal(`修改密碼 (${state.user.username})`, `
    <form id="own-pw-form" class="stack-md">
      <label class="field"><span>原密碼</span><input type="password" name="old_password" required /></label>
      <label class="field"><span>新密碼 (至少 6 位)</span><input type="password" name="new_password" minlength="6" required /></label>
      <label class="field"><span>再次確認新密碼</span><input type="password" name="confirm_password" minlength="6" required /></label>
      <button type="submit" class="btn btn-primary">確認修改密碼</button>
    </form>
  `);
  document.getElementById("own-pw-form").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    if (fd.get("new_password") !== fd.get("confirm_password")) { toast("兩次輸入的新密碼不一致", "err"); return; }
    try {
      await gasApi("change_password", { old_password: fd.get("old_password"), new_password: fd.get("new_password") });
      state.user.using_default_password = false;
      document.getElementById("default-pw-banner").classList.add("hidden");
      toast("密碼已成功更新", "ok");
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
  document.querySelectorAll("[data-countdown-ends]").forEach((el) => {
    const ends = el.dataset.countdownEnds;
    const rem = secondsUntil(ends);
    if (el.classList.contains("timer-clock")) {
      el.textContent = rem <= 0 ? "00:00" : formatSeconds(rem);
      const box = el.closest("[data-timer-box-ends]");
      if (box) { box.classList.toggle("ready", rem <= 0); box.classList.toggle("urgent", rem > 0 && rem <= 10); }
      if (rem === 10 && !state.alertedTimers.has(`${ends}:10`)) { state.alertedTimers.add(`${ends}:10`); beep(740, 150); }
      if (rem === 0 && !state.alertedTimers.has(`${ends}:0`)) { state.alertedTimers.add(`${ends}:0`); beep(1046, 300); }
    } else {
      el.textContent = rem <= 0 ? "休息完" : `休 ${formatSeconds(rem)}`;
    }
  });
}, 1000);

// 4-second live sync with Google Sheets
setInterval(async () => {
  if (!state.token || !state.currentSessionId || !getGasUrl()) return;
  try {
    await loadBoard();
    if (!isUserActivelyTyping()) renderCurrentTab();
  } catch (_) {}
}, 4000);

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
};

document.getElementById("change-pw-btn").onclick = openChangePasswordModal;
document.getElementById("banner-change-pw-btn").onclick = openChangePasswordModal;
document.getElementById("logout-btn").onclick = logout;
document.getElementById("modal-close").onclick = closeModal;
document.getElementById("modal-backdrop").onclick = (e) => { if (e.target.id === "modal-backdrop") closeModal(); };
document.getElementById("sound-toggle-btn").onclick = (e) => {
  state.soundEnabled = !state.soundEnabled;
  e.target.textContent = state.soundEnabled ? "🔔 提示音: 開" : "🔕 提示音: 關";
};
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
