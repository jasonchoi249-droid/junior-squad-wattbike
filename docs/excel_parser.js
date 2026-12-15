/**
 * Client-side Excel (.xlsx / .csv) parsers for:
 * 1. Athlete List (Template.xlsx)
 * 2. Official Wattbike Resistance Settings (Wattbike 建議阻力設定.xlsx)
 * 3. Test Protocol Excel
 */

function excelTimeToHHMM(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number") {
    const totalMin = Math.round(val * 24 * 60);
    const hh = Math.floor(totalMin / 60) % 24;
    const mm = totalMin % 60;
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }
  const s = String(val).trim();
  const m = s.match(/(\d{1,2}):(\d{2})/);
  if (m) return `${String(m[1]).padStart(2, "0")}:${m[2]}`;
  return s;
}

function excelDateToISO(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number" && window.XLSX?.SSF?.parse_date_code) {
    const d = window.XLSX.SSF.parse_date_code(val);
    if (d && d.y) return `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
  }
  const s = String(val).trim().replace(/\//g, "-");
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
  return s;
}

function normGender(val) {
  const s = String(val || "").trim().toUpperCase();
  if (s === "F" || s === "FEMALE" || s === "女") return "女";
  if (s === "M" || s === "MALE" || s === "男") return "男";
  return "";
}

function parseWeightBand(text) {
  const s = String(text || "").trim().replace(/\s+/g, "");
  if (!s) return null;
  let m = s.match(/^[<＜](\d+(?:\.\d+)?)$/);
  if (m) return { min: 0, max: Math.floor(Number(m[1])) - 1, label: s };
  m = s.match(/^(?:>=|≥|≧)(\d+(?:\.\d+)?)$/);
  if (m) return { min: Math.floor(Number(m[1])), max: 999, label: s };
  m = s.match(/^(\d+(?:\.\d+)?)[-–—~](\d+(?:\.\d+)?)$/);
  if (m) return { min: Number(m[1]), max: Number(m[2]), label: s };
  return null;
}

window.WattbikeExcel = {
  parseAthleteWorkbook(arrayBuffer) {
    if (!window.XLSX) throw new Error("Excel 解析模組未載入");
    const wb = window.XLSX.read(arrayBuffer, { type: "array" });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const matrix = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
    if (matrix.length < 2) return { rows: [], errors: ["檔案沒有資料列"] };

    // Find header row
    let headerIdx = 0;
    for (let i = 0; i < Math.min(5, matrix.length); i++) {
      const joined = matrix[i].join(" ").toLowerCase();
      if (joined.includes("test id") || joined.includes("group") || joined.includes("chinese name")) {
        headerIdx = i;
        break;
      }
    }
    const hdr = matrix[headerIdx].map((h) => String(h || "").trim().toLowerCase());
    // Support both 8-col (Test Time, Test Time, Group, Test ID, Chinese, English, Gender, DOB) and 7-col
    const hasTwoTimes = hdr[0].includes("time") && hdr[1].includes("time");
    const col = hasTwoTimes
      ? { start: 0, end: 1, group: 2, testId: 3, ch: 4, en: 5, gender: 6, dob: 7 }
      : { start: 0, end: -1, group: 1, testId: 2, ch: 3, en: 4, gender: 5, dob: 6 };

    const rows = [];
    const errors = [];
    const seen = new Set();

    for (let r = headerIdx + 1; r < matrix.length; r++) {
      const line = matrix[r];
      if (!line || line.every((c) => String(c || "").trim() === "")) continue;
      const test_id = String(line[col.testId] ?? "").trim();
      const chinese_name = String(line[col.ch] ?? "").trim();
      const english_name = String(line[col.en] ?? "").trim();
      const group = String(line[col.group] ?? "").trim() || "未分組";
      const gender = normGender(line[col.gender]);
      const start_time = excelTimeToHHMM(line[col.start]);
      const end_time = col.end >= 0 ? excelTimeToHHMM(line[col.end]) : "";
      const dob = excelDateToISO(line[col.dob]);

      if (!test_id) errors.push(`第 ${r + 1} 列缺少 Test ID`);
      else if (seen.has(test_id)) errors.push(`第 ${r + 1} 列 Test ID 重複: ${test_id}`);
      else seen.add(test_id);

      if (!chinese_name && !english_name) errors.push(`第 ${r + 1} 列缺少姓名`);
      if (!gender) errors.push(`第 ${r + 1} 列性別無效: "${line[col.gender]}"（請填 M/F 或 男/女）`);

      rows.push({ start_time, end_time, group, test_id, chinese_name, english_name, gender: gender || "男", dob });
    }
    return { rows, errors };
  },

  parseResistanceWorkbook(arrayBuffer) {
    if (!window.XLSX) throw new Error("Excel 解析模組未載入");
    const wb = window.XLSX.read(arrayBuffer, { type: "array" });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const matrix = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });

    const rules = [];
    const errors = [];

    // Detect official 4-table side-by-side format (Wattbike 建議阻力設定.xlsx)
    let startRow = -1;
    for (let i = 0; i < Math.min(10, matrix.length); i++) {
      const rowStr = matrix[i].map((c) => String(c || "")).join(" ");
      if (rowStr.includes("體重") && (rowStr.includes("Air") || rowStr.includes("風門"))) {
        startRow = i + 1;
        break;
      }
    }

    if (startRow > 0) {
      const blocks = [
        { gender: "男", bike_model: "Pro", cWeight: 0, cAir: 1, cMag: 2 },
        { gender: "女", bike_model: "Pro", cWeight: 3, cAir: 4, cMag: 5 },
        { gender: "男", bike_model: "Trainer", cWeight: 6, cAir: 7, cMag: 8 },
        { gender: "女", bike_model: "Trainer", cWeight: 9, cAir: 10, cMag: 11 },
      ];
      for (let r = startRow; r < matrix.length; r++) {
        const line = matrix[r];
        if (!line) continue;
        const firstText = String(line[0] || "").trim();
        if (firstText.startsWith("註") || firstText.startsWith("Note")) break;
        blocks.forEach((b) => {
          const band = parseWeightBand(line[b.cWeight]);
          if (!band) return;
          const air = Number(line[b.cAir]);
          const mag = Number(line[b.cMag]);
          if (Number.isNaN(air) || Number.isNaN(mag)) {
            errors.push(`第 ${r + 1} 列 (${b.bike_model} ${b.gender}) 數值無效`);
            return;
          }
          rules.push({
            gender: b.gender,
            bike_model: b.bike_model,
            stage_key: "base",
            band_label: band.label,
            min_weight_kg: band.min,
            max_weight_kg: band.max,
            air_brake: air,
            magnet_brake: mag,
          });
        });
      }
    } else {
      errors.push("無法識別阻力設定表格式，請確認使用標準「Wattbike 建議阻力設定.xlsx」格式（含 體重 / Air / Mag 欄）");
    }

    if (rules.length === 0 && errors.length === 0) {
      errors.push("未讀取到任何有效體重阻力級別");
    }
    return { rules, errors };
  },

  parseProtocolWorkbook(arrayBuffer) {
    if (!window.XLSX) throw new Error("Excel 解析模組未載入");
    const wb = window.XLSX.read(arrayBuffer, { type: "array" });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const matrix = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
    const stages = [];
    const errors = [];
    const usedKeys = new Set();

    for (let r = 1; r < matrix.length; r++) {
      const line = matrix[r];
      if (!line || line.every((c) => String(c || "").trim() === "")) continue;
      const name = String(line[0] || "").trim();
      const workSec = Number(line[1]);
      const restSec = Number(line[2] || 0);
      const rawRule = String(line[3] || "table").trim().toLowerCase();
      const cadenceNote = String(line[4] || "").trim();
      const mode = String(line[5] || (workSec >= 240 ? "power2" : "power4")).trim();

      if (!name || Number.isNaN(workSec) || workSec <= 0) {
        errors.push(`第 ${r + 1} 列測試名稱或時間無效`);
        continue;
      }
      let resistance_rule = "table";
      if (rawRule.includes("+1")) resistance_rule = "table+1";
      else if (rawRule.includes("free") || rawRule.includes("自選")) resistance_rule = "free";

      const idx = stages.length + 1;
      const rule_stage_key = workSec <= 15 ? "10s" : workSec <= 90 ? "1min" : "5min";
      let stage_key = workSec <= 15 ? `10s_${idx}` : workSec <= 90 ? "1min" : "5min";
      if (usedKeys.has(stage_key)) {
        stage_key = `${stage_key}_${idx}`;
      }
      usedKeys.add(stage_key);
      stages.push({
        stage_order: idx,
        stage_key,
        rule_stage_key,
        stage_name: name,
        work_duration_sec: workSec,
        rest_after_sec: Number.isNaN(restSec) ? 0 : restSec,
        resistance_rule,
        cadence_note: cadenceNote,
        metrics_mode: mode === "power2" ? "power2" : "power4",
      });
    }
    if (!stages.length) errors.push("未讀取到有效測試階段（欄位順序：項目名稱, 測試時間秒, 休息時間秒, 阻力規則, 踏頻要求, 指標模式）");
    return { stages, errors };
  },
};
