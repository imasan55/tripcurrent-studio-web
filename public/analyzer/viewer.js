"use strict";

const files = document.querySelector("#files");
const pickFiles = document.querySelector("#pick-files");
const unitPicker = document.querySelector("#viewer-units");
const dropZone = document.querySelector("#importer");
const status = document.querySelector("#status");
const workspace = document.querySelector("#workspace");
const library = document.querySelector("#library");
const comparison = document.querySelector("#comparison");
const detail = document.querySelector("#detail");
const clear = document.querySelector("#clear");
const entries = [];
const selections = new Set();
let active = null;
let importing = false;
const locale = typeof DriveLogLocale === "undefined" ? null : DriveLogLocale;
const tr = locale?.text ?? ((phrase, ...values) => Array.isArray(phrase) ? String.raw({ raw: phrase }, ...values) : phrase);
const libraryText = locale?.libraryText ?? (value => value);
const units = typeof DriveLogUnits === "undefined" ? null : DriveLogUnits;
let unitPreset = units?.preset(new URLSearchParams(window.location.search).get("units"), locale?.defaultUnitPreset()) ?? "jp";
const displayUnit = unit => units ? units.unitLabel(unit, unitPreset) : unit;
const displayNumber = (value, unit) => units ? units.value(value, unit, unitPreset) : value;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function format(value, unit = "", digits = 1) {
  const text = numericText(displayNumber(value, unit), digits);
  return text === "—" || !unit ? text : `${text} ${displayUnit(unit)}`;
}

function numericText(value, digits = 1) {
  if (!Number.isFinite(value)) return "—";
  return (value === 0 ? 0 : value).toLocaleString(locale?.numberLocale() ?? "ja-JP", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function duration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "—";
  const minutes = Math.floor(sec / 60);
  if (minutes >= 60) return tr`${Math.floor(minutes / 60)}時間 ${minutes % 60}分`;
  return minutes ? tr`${minutes}分 ${Math.floor(sec) % 60}秒` : tr`${Math.floor(sec)}秒`;
}

function localTime(ms) {
  return Number.isFinite(ms) ? new Date(ms).toLocaleString(locale?.numberLocale() ?? "ja-JP", { hour12: false }) : "—";
}

function elapsedClock(ms) {
  const seconds = Math.floor(ms / 1000);
  const pad = value => String(value).padStart(2, "0");
  return `${Math.floor(seconds / 3600)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

function soc(reading) {
  if (!Number.isFinite(reading?.pct)) return "—";
  return (reading.estimated ? tr("推定 ") : "") + format(reading.pct, "%", 2);
}

function numberCards(rows) {
  const list = el("dl", undefined, "metrics");
  for (const [label, value] of rows) {
    const card = el("div");
    card.append(el("dt", label), el("dd", value));
    list.append(card);
  }
  return list;
}

function table(label, headers, rows, rowHeaders = false) {
  const wrapper = el("div", undefined, "table-wrap");
  wrapper.tabIndex = 0;
  wrapper.setAttribute("role", "region");
  wrapper.setAttribute("aria-label", label);
  const grid = el("table");
  const header = grid.createTHead().insertRow();
  for (const name of headers) {
    const cell = el("th", name);
    cell.scope = "col";
    header.append(cell);
  }
  const body = grid.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    values.forEach((value, index) => {
      const cell = el(rowHeaders && index === 0 ? "th" : "td", value);
      if (cell.tagName === "TH") cell.scope = "row";
      row.append(cell);
    });
  }
  wrapper.append(grid);
  return wrapper;
}

const metrics = [
  ["走行距離", c => format(c.totals.distanceKm, "km")],
  ["総合燃費（推定）", c => format(c.overallKmPerL, "km/L"), "adjusted"],
  ["燃費", c => format(c.fuelKmPerL, "km/L"), "efficiency"],
  ["EV電費", c => format(c.evKmPerKwh, "km/kWh"), "efficiency"],
  ["燃料消費（推定含む）", c => format(c.totals.fuelL, "L", 2)],
  ["電池収支", c => format(c.totals.batteryGainKwh, "kWh", 2)],
  ["取得時間率（推定含む）", c => format(c.energyCoveragePct, "%"), "coverage"],
  ["記録時間", c => duration(c.totals.durationSec)],
  ["休憩・区間の間隔", c => duration(c.breakSec)],
  ["出発メーターSoC", c => soc(c.totals.startSoc)],
  ["到着メーターSoC", c => soc(c.totals.endSoc)],
];

const minCaseComparisonCoveragePct = 90;
const auxiliaryMetrics = [
  ["A/Cコンプレッサー", "compressor"],
  ["DC/DC 12 V出力", "dcDcOutput"],
];
const auxiliaryExplanation = "実測電力を取得できた時間だけ積算します。DC/DCは12 V系への出力です。電池収支と総合燃費は車両の電池全体の値で計算します。";

function auxiliaryReading(total, key, missingSegmentCount) {
  const sample = DriveLogReader.caseAuxiliaryReading(total, key);
  if (!sample) return null;
  const energy = format(sample.kwh, "kWh", 3);
  if (missingSegmentCount > 0) return `${energy} · ${tr("取得率不明")}`;
  const coverage = Math.min(100, 100 * sample.observedSec / total.durationSec);
  return tr`${energy} · 取得 ${format(coverage, "%", 0)}`;
}

function caseCsvButton(items) {
  const save = el("button", tr("ケースCSVを保存（日時・コース・メモを含む）"), "secondary");
  save.type = "button";
  save.onclick = () => downloadFile("phev-cases-v1.csv", DriveLogReader.toCaseCsv(items));
  return save;
}

function caseComparisonQuality(entry) {
  const total = entry.totals;
  const { distanceKm, energyDistanceKm } = total;
  const timePct = Number.isFinite(total.observedEnergySec) && Number.isFinite(total.durationSec) &&
    total.durationSec > 0 ? 100 * total.observedEnergySec / total.durationSec : entry.energyCoveragePct;
  const distancePct = Number.isFinite(distanceKm) && distanceKm > 0 && Number.isFinite(energyDistanceKm) ?
    100 * energyDistanceKm / distanceKm : null;
  const validPercent = value => Number.isFinite(value) && value >= 0 && value <= 100.001;
  const issues = [];
  if (entry.missingSegmentCount > 0) issues.push(tr("元記録の欠け"));
  if (total.externalChargeSeen === true || Object.values(entry.case.breakCharging ?? {}).includes(true)) issues.push(tr("外部充電あり"));
  if (total.excludedSections?.length > 0 || entry.segments.some(segment => segment.excludedSections?.length > 0)) {
    issues.push(tr("除外区間あり"));
  }
  for (const [label, value] of [[tr("時間"), timePct], [tr("距離"), distancePct]]) {
    if (!validPercent(value)) issues.push(tr`取得${label}率が不明`);
    else if (value < minCaseComparisonCoveragePct) issues.push(tr`取得${label}率が${minCaseComparisonCoveragePct}%未満`);
  }
  return {
    timePct: validPercent(timePct) ? Math.min(100, timePct) : null,
    distancePct: validPercent(distancePct) ? Math.min(100, distancePct) : null,
    issues,
  };
}

function caseConditionRows(columns) {
  const values = items => Array.isArray(items) && items.length ? items.join(" / ") : "—";
  const directions = { OUTBOUND: tr("往路"), RETURN: tr("復路") };
  const batteryModes = { NORMAL: "NORMAL", EV_PRIORITY: tr("EV優先"), SAVE: "SAVE", CHARGE: "CHARGE" };
  const modes = entry => Array.isArray(entry.totals.batteryModes) ? entry.totals.batteryModes
    .filter(mode => Number.isFinite(mode?.distanceKm) && mode.distanceKm > 0 && Object.hasOwn(batteryModes, mode.mode))
    .map(mode => `${batteryModes[mode.mode]} ${format(mode.distanceKm, "km")}`).join(" / ") || "—" : "—";
  const ambient = entry => {
    const { ambientMinC, ambientMaxC } = entry;
    if (!Number.isFinite(ambientMinC) || !Number.isFinite(ambientMaxC) || ambientMinC > ambientMaxC) return "—";
    const low = format(ambientMinC, "°C");
    const high = format(ambientMaxC, "°C");
    return low === high ? low : `${low} 〜 ${high}`;
  };
  return [
    [tr("記録の種類"), c => c.case.demo === true ? tr("デモ") : c.case.demo === false ? tr("実車") : tr("未確認")],
    [tr("コース"), c => values(c.routes)],
    [tr("方向"), c => Object.hasOwn(directions, c.totals.routeDirection) ? directions[c.totals.routeDirection] : "—"],
    [tr("車両"), c => values(c.profiles?.map(profile => Object.hasOwn(rankVehicleLabels, profile) ? rankVehicleLabels[profile] : profile))],
    [tr("タイヤ"), c => values(c.tires)],
    [tr("外気温"), ambient],
    [tr("天気"), c => tr(conditions[c.case.weather] ?? "未設定")],
    [tr("路面"), c => tr(conditions[c.case.road] ?? "未設定")],
    [tr("空調"), c => tr(conditions[c.case.climate] ?? "未設定")],
    [tr("観測した電池モードと距離"), modes],
  ].map(([label, read]) => [label, ...columns.map(({ entry }) => read(entry))]);
}

function showComparison() {
  const chosen = entries.filter(item => selections.has(item));
  comparison.hidden = chosen.length < 2 || active?.kind !== "case";
  comparison.replaceChildren();
  if (comparison.hidden) return;
  const columns = chosen.map(({ entry }) => ({ entry, ...caseComparisonQuality(entry) }));
  const coefficients = new Set(chosen.map(item => item.generationKwhPerL));
  const sameConversion = coefficients.size === 1 && Number.isFinite(chosen[0].generationKwhPerL) &&
    chosen[0].generationKwhPerL > 0 && typeof chosen[0].entry.case.demo === "boolean" &&
    chosen.every(item => item.entry.case.demo === chosen[0].entry.case.demo);
  const heading = [tr("指標"), ...chosen.map(item => item.name)];
  const rows = [[tr("全行程の比較"), ...columns.map(c => c.issues.length ? tr("保留") : tr("取得条件OK"))]];
  for (const [label, read, type] of metrics) {
    if (type === "coverage") {
      rows.push([tr(label), ...columns.map(c => format(c.timePct, "%"))],
        [tr("取得距離率"), ...columns.map(c => format(c.distancePct, "%"))]);
      continue;
    }
    rows.push([tr(label), ...columns.map(column => {
      const value = read(column.entry).replace(/(\d) ([%A-Za-z])/g, "$1\u00a0$2");
      return value !== "—" && ((type && column.issues.length) || (type === "adjusted" && !sameConversion)) ?
        tr`${value} （参考）` : value;
    })]);
  }
  let hasAuxiliary = false;
  for (const [label, key] of auxiliaryMetrics) {
    const values = columns.map(({ entry }) => auxiliaryReading(entry.totals, key, entry.missingSegmentCount));
    if (values.some(value => value !== null)) {
      rows.push([tr(label), ...values.map(value => value ?? "—")]);
      hasAuxiliary = true;
    }
  }
  const contextRows = caseConditionRows(columns);
  const different = contextRows.filter(([label, ...values]) =>
    label !== tr("観測した電池モードと距離") && new Set(values).size > 1).map(([label]) => label);
  const context = el("details");
  const caption = different.length ? tr`揃っていない条件 · ${different.join(tr("、"))}` : tr("コース・車両・環境の条件");
  context.append(el("summary", caption),
    table(tr("比較ケースの走行条件"), [tr("条件"), ...heading.slice(1)], contextRows, true));
  comparison.append(el("h2", tr("ケース比較")), context);
  if (columns.some(column => column.issues.length)) {
    const reasons = el("ul");
    columns.forEach((column, index) => {
      if (column.issues.length) reasons.append(el("li", `${chosen[index].name} · ${column.issues.join(tr("、"))}`));
    });
    comparison.append(reasons, el("p", tr("取得時間・距離がともに90%以上のケースを全行程の比較に使います。保留のケースの燃費・電費は観測分の参考値です。"), "muted"));
  }
  const comparisonMetrics = table(tr("ケース比較の指標"), heading, rows, true);
  comparisonMetrics.setAttribute("data-case-count", String(columns.length));
  comparison.append(comparisonMetrics);
  if (hasAuxiliary) comparison.append(el("p", tr(auxiliaryExplanation), "muted"));
  if (!sameConversion) {
    comparison.append(el("p", tr("記録の種類や換算条件に違いがあります。総合燃費は元のケースの条件をご確認ください。"), "muted"));
  } else {
    comparison.append(el("p", tr`総合燃費の燃料換算係数 ${format(chosen[0].generationKwhPerL, "kWh/L", 1)}`, "muted"));
  }
  comparison.append(caseCsvButton(chosen));
}

const conditions = {
  UNKNOWN: "未設定", CLEAR: "晴れ", CLOUDY: "曇り", RAIN: "雨", SNOW: "雪",
  DRY: "乾燥", WET: "濡れ", MIXED: "混在", OFF: "OFF", HEAT: "暖房", COOL: "冷房", AUTO: "AUTO",
};

const rankVehicleLabels = { GN0W_2021_20_0KWH: "GN0W 20.0 kWh", GN0W_2025_22_7KWH: "GN0W 22.7 kWh" };
const rankTireLabels = { UNKNOWN: "未設定", SUMMER: "夏", STUDLESS: "スタッドレス", CUSTOM: "カスタム" };
const rankingMetrics = [
  { key: "ev", label: "EV区間の電費", unit: "km/kWh" },
  { key: "overall", label: "総合燃費（推定）", unit: "km/L" },
];

const engineFactorLabels = {
  HIGH_SOC_REGEN: "高SoC回生抑止候補",
  LOW_BATTERY_SOC: "低SoC充電維持",
  HIGH_POWER_DEMAND: "高出力要求",
  HIGH_SPEED_PARALLEL: "高速直結",
  COLD_TEMP_OR_HEATING_CANDIDATE: "低温・暖房候補",
  FUEL_MAINTENANCE_DUE: "燃料消費促進",
  UNKNOWN_OR_SYSTEM: "システム制御/要因不明",
};

function downloadFile(filename, text, mediaType = "text/csv;charset=utf-8") {
  const blob = new Blob([text], { type: mediaType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function rankingConditions(data) {
  const startSoc = data.startSocBand === null ? tr("未確認") : `${data.startSocBand}〜${data.startSocBand + 10}%`;
  return [
    rankVehicleLabels[data.vehicle], tr`タイヤ ${tr(rankTireLabels[data.tire])}`, tr`天気 ${tr(conditions[data.weather])}`,
    tr`路面 ${tr(conditions[data.road])}`, tr`空調 ${tr(conditions[data.climate])}`, tr(DriveLogRanking.distanceBand(data)), tr`出発SoC ${startSoc}`,
  ].join(" · ");
}

function rankingPreview(item) {
  const section = el("details");
  const output = el("div", undefined, "ranking-preview");
  section.append(el("summary", tr("ランキング用データを確認")), output);
  section.addEventListener("toggle", async () => {
    if (!section.open || output.childElementCount) return;
    output.append(el("p", tr("共有する値を確認しています。"), "muted"));
    try {
      const submission = await DriveLogRanking.fromCase(item);
      const data = submission.data;
      const score = DriveLogRanking.scores(data);
      const confirmed = item.entry.segments.every(segment => segment.confirmedEnergy != null);
      const unitValue = (value, unit) => format(value === null ? null : value / 1000, unit, 3);
      const download = el("button", tr("ランキング用JSONを保存"));
      download.type = "button";
      download.onclick = () => downloadFile("phev-ranking-v1.json", JSON.stringify(submission, null, 2), "application/json");
      output.replaceChildren(
        el("p", rankingConditions(data), "muted"),
        el("p", confirmed
          ? tr("実測燃料またはエンジン停止を確認できた区間のうち、車速と電池電力が揃った範囲の集計です。")
          : tr("燃料の取得元を区別する前の書き出しです。自己申告用の参考集計として保存できます。"), "muted"),
        numberCards([
          [tr("全走行距離"), unitValue(data.distanceM, "km")],
          [tr("燃料・電力の取得距離"), unitValue(data.observedDistanceM, "km")],
          [tr("燃料・電力の取得時間率"), format(data.coverageTenthsPct / 10, "%")],
          [tr("燃料消費"), unitValue(data.fuelMl, "L")],
          [tr("電池の正味増減"), unitValue(data.batteryGainWh, "kWh")],
          [tr("EV区間距離"), unitValue(data.evDistanceM, "km")],
          [tr("EV区間の正味電池消費"), unitValue(data.evDischargeWh, "kWh")],
          [tr("回生回収量（推定）"), unitValue(data.recoveredWh, "kWh")],
          ...rankingMetrics.map(({ key, label, unit }) => [tr(label), format(score[key], unit, 2)]),
        ]),
        el("p", tr("ファイルには集計値と上記の条件が入ります。ファイルのSHA-256は内容の照合に使います。"), "muted"),
        download,
      );
    } catch (error) {
      output.replaceChildren(el("p", libraryText(error.message), "muted"));
    }
  });
  return section;
}

function showRanking(item) {
  const anchor = item.ranking;
  const documents = entries.filter(other => other.kind === "ranking").map(other => other.ranking);
  detail.append(el("h2", tr("共有データの参考順位")), el("p", rankingConditions(anchor.data), "muted"),
    el("p", tr("読み込んだファイルを上記の区分ごとに比べます。SHA-256で内容を照合済みです。実車由来や同一路線は未確認です。"), "muted"));
  for (const { key, label, unit } of rankingMetrics) {
    const rows = DriveLogRanking.rank(documents, anchor, key);
    if (!rows.length) continue;
    const board = table(tr(label), [tr("順位"), displayUnit(unit), tr`取得距離 (${displayUnit("km")})`, tr("取得率 %")],
      rows.map(({ document, position, score }) => [
        String(position), numericText(displayNumber(score, unit), 2),
        numericText(displayNumber(document.data.observedDistanceM / 1000, "km"), 2),
        format(document.data.coverageTenthsPct / 10),
      ]));
    board.classList.add("ranking-table");
    [...board.querySelectorAll("tbody tr")].forEach((row, index) => {
      if (rows[index].document.sha256 === anchor.sha256) row.setAttribute("aria-current", "true");
    });
    detail.append(el("h3", tr`${tr(label)} · ${rows.length}件`), board);
  }
}

function showCase(item) {
  const c = item.entry;
  const uncertainTime = [c.totals, ...c.segments].some(record => record.recordedTimeUncertain === true);
  const context = [c.case.demo ? tr("デモ") : tr("実車"), uncertainTime ? tr("記録日時未確定") : localTime(c.totals.startedAtMs),
    ...(c.profiles || []), ...(c.routes || [])].filter(Boolean).join(" · ");
  detail.append(el("h2", item.name), el("p", context, "muted"),
    numberCards(metrics.slice(0, 7).map(([label, read]) => [tr(label), read(c)])));
  const settings = [[tr("天気"), c.case.weather], [tr("路面"), c.case.road], [tr("空調"), c.case.climate]]
    .map(([label, code]) => `${label} ${tr(conditions[code] ?? "未設定")}`).join(" · ");
  detail.append(el("p", settings, "muted"));
  detail.append(el("p", metrics.slice(7).map(([label, read]) => `${tr(label)} ${read(c)}`).join(" · "), "muted"));
  const auxiliaryRows = auxiliaryMetrics.map(([label, key]) => [tr(label), auxiliaryReading(c.totals, key, c.missingSegmentCount)]);
  if (auxiliaryRows.some(([, value]) => value !== null)) {
    const observations = numberCards(auxiliaryRows.map(([label, value]) => [label, value ?? "—"]));
    observations.classList.add("auxiliary-metrics");
    detail.append(el("h3", tr("電装の観測値")), observations, el("p", tr(auxiliaryExplanation), "muted"));
  }
  if (c.case.note) detail.append(el("p", c.case.note, "note"));
  detail.append(caseCsvButton([item]));
  if (c.case.demo === false) detail.append(rankingPreview(item));
  if (c.missingSegmentCount > 0) {
    detail.append(el("p", tr`元記録を取得できなかった区間が ${c.missingSegmentCount} 件あります。`, "muted"));
  }
  if (c.segments.length) {
    detail.append(el("h3", tr("走行区間")),
      table(tr("ケースに含まれる走行区間"), [tr("区間"), tr("開始"), tr("距離"), tr("記録時間"), tr("燃料"), tr("電池増減")], c.segments.map((segment, index) => [
        segment.condition?.label || tr`区間 ${index + 1}`,
        segment.recordedTimeUncertain ? tr("記録日時未確定") : localTime(segment.startedAtMs),
        format(segment.distanceKm, "km"), duration(segment.durationSec), format(segment.fuelL, "L", 2),
        format(segment.batteryGainKwh, "kWh", 2),
      ])));
  }
  const recordsWithDistanceSections = c.totals.distanceSections?.length ? [c.totals] : c.segments;
  recordsWithDistanceSections.forEach((segment, index) => {
    if (!Array.isArray(segment.distanceSections) || !segment.distanceSections.length) return;
    const breakdown = el("details");
    breakdown.append(el("summary", tr`距離別データ · ${segment.condition?.label || tr`区間 ${index + 1}`}`));
    breakdown.addEventListener("toggle", () => {
      if (!breakdown.open || breakdown.childElementCount > 1) return;
      const rows = segment.distanceSections.map((section, km) => [
        format(km, "km", displayUnit("km") === "mi" ? 2 : 0), format(section?.distanceKm, "km"),
        format(section?.validSec > 0 ? section.fuelL : null, "L", 3),
        format(section?.validSec > 0 ? section.batteryUsedKwh : null, "kWh", 3),
        format(section?.elapsedSec > 0 ? 100 * section.validSec / section.elapsedSec : null, "%"),
      ]);
      breakdown.append(table(tr("距離別の燃料と電池"), [tr("起点から"), tr("区間距離"), tr("燃料"), tr("電池消費"), tr("取得率")], rows));
    });
    detail.append(breakdown);
  });
}

function drawChart(canvas, series, elapsedMs, color, options = {}) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width <= 0 || height <= 0) return;
  const scale = window.devicePixelRatio || 1;
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  const left = 46;
  const top = 14;
  const bottom = height - 25;
  const startMs = options.range?.startMs ?? 0;
  const endMs = options.range?.endMs ?? elapsedMs;
  const chartX = at => left + (width - left - 10) * (at - startMs) / Math.max(1, endMs - startMs);
  const toAxis = options.sourceUnit ? value => displayNumber(value, options.sourceUnit) : value => value;
  const minVal = toAxis(options.minimum ?? (series.min < 0 ? series.min : 0));
  const maxVal = toAxis(options.maximum ?? (series.min < 0 ? Math.max(0, series.max) : Math.max(1, series.max)));
  const span = Math.max(1e-6, maxVal - minVal);
  ctx.font = "12px system-ui";
  const signed = minVal < 0 && maxVal > 0;
  for (const [index, ratio] of [0, signed ? -minVal / span : .5, 1].entries()) {
    const zero = signed && index === 1;
    const val = zero ? 0 : minVal + span * ratio;
    const y = bottom - (bottom - top) * ratio;
    ctx.strokeStyle = zero ? "#657da5" : "#344155";
    if (zero) ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(width - 10, y);
    ctx.stroke();
    if (zero) ctx.setLineDash([]);
    ctx.fillStyle = "#aebbd0";
    const standardLabel = Math.abs(val) < 10 && span < 20 ? val.toFixed(1) : String(Math.round(val));
    const label = zero ? "0" : options.axisDecimals == null ? standardLabel : numericText(val, options.axisDecimals);
    ctx.fillText(label, 5, y + 4);
  }
  ctx.fillStyle = "#aebbd0";
  ctx.fillText(options.startLabel ?? (options.range ? elapsedClock(startMs) : tr("開始")), left, height - 7);
  ctx.textAlign = "right";
  ctx.fillText(options.endLabel ?? (options.range ? elapsedClock(endMs) : duration(endMs / 1000)), width - 10, height - 7);
  const gapFillThreshold = options.maxGapMs ?? Math.max(5000, series.intervalMs * 2);
  let prevGapAt = null;
  let prevGapSeg = null;
  ctx.fillStyle = "rgba(148, 163, 184, 0.22)";
  for (const point of series.points) {
    const at = point[0];
    const seg = point[3];
    if (prevGapAt !== null) {
      const gapDelta = at - prevGapAt;
      const sameLogicalSeg = prevGapSeg == null || seg == null || prevGapSeg === seg;
      const isKnownGap = (sameLogicalSeg && gapDelta > gapFillThreshold) || (!sameLogicalSeg && gapDelta > 300000);
      if (isKnownGap) {
        const x1 = chartX(prevGapAt);
        const x2 = chartX(at);
        if (x2 > x1) ctx.fillRect(x1, top, Math.max(2, x2 - x1), bottom - top);
      }
    }
    prevGapAt = at;
    prevGapSeg = seg;
  }
  ctx.beginPath();
  let last = null;
  let lastSegment = null;
  for (const [at, value, segment] of series.points) {
    const x = chartX(at);
    const y = bottom - (bottom - top) * (toAxis(value) - minVal) / span;
    if (last === null || lastSegment !== segment || at - last > gapFillThreshold) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
    last = at;
    lastSegment = segment;
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.stroke();
  if (options.points) {
    ctx.fillStyle = color;
    for (const [at, value] of series.points) {
      const x = chartX(at);
      const y = bottom - (bottom - top) * (toAxis(value) - minVal) / span;
      ctx.fillRect(x - 2, y - 2, 4, 4);
    }
  }
  if (Number.isFinite(options.cursor) && options.cursor >= startMs && options.cursor <= endMs) {
    const x = chartX(options.cursor);
    ctx.strokeStyle = "#d4dfef";
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (options.range && !series.points.length) {
    ctx.fillStyle = "#aebbd0";
    ctx.textAlign = "center";
    ctx.fillText(tr("この区間は未取得"), (left + width - 10) / 2, (top + bottom) / 2);
  }
}

function showSoh(item) {
  const { daily } = item;
  const first = daily[0];
  const last = daily.at(-1);
  const header = el("div", undefined, "detail-header");
  const exportBtn = el("button", tr("SoH履歴CSVを保存"));
  exportBtn.type = "button";
  exportBtn.onclick = () => downloadFile("phev-soh-daily-v1.csv", DriveLogBattery.sohCsv(daily));
  header.append(el("h2", tr("日次SoH履歴")), exportBtn);
  function comparisonFor(target, additionalDays) {
    const comparison = DriveLogBattery.compareSohDays(daily, target, additionalDays);
    if (!comparison) return "—";
    const difference = comparison.differencePctPoints;
    const value = (difference > 0 ? "+" : "") + numericText(difference, 2);
    return `${value} ${tr("ポイント")} · ${DriveLogBattery.dayLabel(comparison.baselineDay)}`;
  }
  detail.append(header, numberCards([
    [tr("最初の記録"), format(first.sohPct, "%", 2)], [tr("最新の記録"), format(last.sohPct, "%", 2)],
    [tr("最初からの差"), daily.length > 1 ? format(last.sohPct - first.sohPct, tr("ポイント"), 2) : "—"],
    [tr("記録日数"), format(daily.length, tr("日"), 0)],
    [tr("約30日前の記録との差"), comparisonFor(30, 7)],
    [tr("約1年前の記録との差"), comparisonFor(365, 30)],
  ]));
  if (daily.length > 1) {
    const [min, max] = daily.reduce(([lo, hi], row) => [Math.min(lo, row.sohPct), Math.max(hi, row.sohPct)], [first.sohPct, first.sohPct]);
    const elapsed = (last.day - first.day) * DriveLogBattery.DAY_MS;
    const canvas = el("canvas", undefined, "chart");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", tr("日次SoHの推移（%・拡大表示）"));
    detail.append(el("h3", tr("日次SoHの推移（%・拡大表示）")), canvas);
    const series = { min, max, intervalMs: DriveLogBattery.DAY_MS,
      points: daily.map(row => [(row.day - first.day) * DriveLogBattery.DAY_MS, row.sohPct, 0]) };
    redrawCharts = () => drawChart(canvas, series, elapsed, "#90b7ff", {
      minimum: Math.max(0, Math.floor(min - 0.5)), maximum: Math.ceil(max + 0.5), points: true,
      startLabel: DriveLogBattery.dayLabel(first.day), endLabel: DriveLogBattery.dayLabel(last.day),
    });
    requestAnimationFrame(redrawCharts);
  }
  const history = el("details");
  history.append(el("summary", tr("最近の記録（最大30日）")),
    table(tr("日次SoH"), [tr("日付"), "SoH %", tr("最大セル電圧差 mV")], daily.slice(-30).reverse().map(row => [
      DriveLogBattery.dayLabel(row.day), format(row.sohPct, "", 2), format(row.cellDeltaMv),
    ])));
  detail.append(history);
}

const outletLabels = {
  AC: "AC", SOCKET: "12Vソケット",
  USB_FRONT_1: "USB-C 前席1", USB_FRONT_2: "USB-C 前席2",
  USB_REAR_1: "USB-C 後席1", USB_REAR_2: "USB-C 後席2",
};

function chargeBandTemperature(band, showUnit = false) {
  if (!band.moduleTempRange) return "—";
  const [minimum, maximum] = band.moduleTempRange;
  const low = numericText(displayNumber(minimum, "°C"));
  const high = numericText(displayNumber(maximum, "°C"));
  const range = low === high ? low : `${low}〜${high}`;
  const value = showUnit ? `${range} ${displayUnit("°C")}` : range;
  const coverage = band.moduleTempObservedMs / band.observedMs;
  return coverage < 1 ? `${value}（${format(coverage * 100, "%", 0)}）` : value;
}

function chargeComparison(item, selectedInterval) {
  const recordings = new Set([item, ...entries.flatMap(entry => entry.kind === "backup" ? [...entry.openedLogs.values()] : [entry])]);
  const candidates = [...recordings].flatMap(entry => (entry.energy?.batteryIntervals ?? []).flatMap((interval, index) =>
    interval.socBands.length ? [{ interval, label: tr`区間${index + 1} · ${duration(interval.startMs / 1000)} · ${entry.name}` }] : []));
  if (candidates.length < 2) return null;

  const panel = el("details", undefined, "charge-comparison");
  const controls = el("div", undefined, "battery-tools charge-compare-controls");
  const comparisonLabel = el("label", tr("比較する記録・区間"));
  const comparison = el("select");
  comparisonLabel.append(comparison);
  const conditionLabel = el("label", tr("車両・充電器の条件（任意）"));
  const condition = el("select");
  for (const [value, label] of [["unknown", tr("未確認")], ["same_vehicle_and_charger", tr("同じ車両・同じ充電器")],
    ["different_vehicle_or_charger", tr("車両または充電器が異なる")]]) {
    const option = el("option", label);
    option.value = value;
    condition.append(option);
  }
  conditionLabel.append(condition);
  const matchLabel = el("label", tr("揃える条件"));
  const match = el("select");
  for (const [value, label] of [["soc", tr("実SoCのみ")], ["soc_temp", tr("実SoCと電池温度")]]) {
    const option = el("option", label);
    option.value = value;
    match.append(option);
  }
  matchLabel.append(match);
  controls.append(comparisonLabel, matchLabel, conditionLabel);
  const output = el("div");
  const save = el("button", tr("充電の比較をCSVで保存"), "secondary");
  save.type = "button";
  panel.append(el("summary", tr("充電記録どうしを比較")), controls, output, save);

  function showComparison() {
    output.replaceChildren();
    save.hidden = true;
    if (comparison.value === "") return;
    const result = DriveLogEnergy.compareChargeBands(selectedInterval(), candidates[Number(comparison.value)].interval,
      { matchTemperature: match.value === "soc_temp" });
    const messages = [];
    if (!result.parkConfirmed) messages.push(tr("両方の記録でPを確認できる区間を選んでください。"));
    else if (!result.sharedBands) messages.push(tr("両方に共通する実SoC帯がありません。"));
    if (result.shortBands) messages.push(tr`共通の実SoCで片方の観測が1分未満の帯 ${result.shortBands}件は比較対象外です。`);
    if (result.disjointBands) messages.push(tr`観測した実SoC範囲が重ならない帯 ${result.disjointBands}件は比較対象外です。`);
    if (result.temperatureUnmatchedBands) messages.push(tr`共通の電池温度帯を確認できない実SoC帯が ${result.temperatureUnmatchedBands}件あります。`);
    if (result.rows.length) {
      const rate = value => format(value, tr("分/kWh"), 1);
      const difference = value => Math.abs(value) < 0.05 ? rate(0) : `${value > 0 ? "+" : ""}${rate(value)}`;
      const rateAndTemp = (band, value) => `${rate(value)} · ${chargeBandTemperature(band, true)}`;
      const observed = band => `${duration(band.observedMs / 1000)} · ${format(band.inputKwh, "kWh", 3)}`;
      const rangeLabel = ([low, high]) => low === high ? format(low, "%", 2) : `${format(low, "", 2)}〜${format(high, "%", 2)}`;
      const title = result.matchTemperature ? tr("実SoCと電池温度を揃えた充電ペース") : tr("共通する実SoC範囲の充電ペース");
      const rows = [];
      const cards = el("ul", undefined, "charge-band-list");
      for (const row of result.rows) {
        const soc = `${row.baseline.fromPct}〜${row.baseline.toPct}%`;
        const temperatureRange = row.temperatureBand?.map(celsius =>
          `${numericText(displayNumber(celsius, "°C"), 0)}\u00a0${displayUnit("°C")}`);
        const temperature = temperatureRange ? tr`電池温度 ${temperatureRange[0]}〜${temperatureRange[1]}未満` : null;
        const delta = difference(row.difference);
        const ranges = row.sharedRanges.slice(0, 3).map(rangeLabel).join(" / ");
        const more = row.sharedRanges.length - 3;
        const coverage = tr`共通 ${ranges}${more > 0 ? tr` ほか${more}区間` : ""}`;
        rows.push([[soc, coverage, temperature].filter(Boolean).join(" · "), `${rateAndTemp(row.baseline, row.baselineRate)} · ${observed(row.baseline)}`,
          `${rateAndTemp(row.comparison, row.comparisonRate)} · ${observed(row.comparison)}`, delta]);
        const card = el("li");
        const head = el("div", undefined, "charge-band-head");
        head.append(el("h4", soc), el("span", tr`差 ${delta}`));
        const values = el("dl");
        for (const [caption, band, value] of [[tr("基準"), row.baseline, row.baselineRate], [tr("比較"), row.comparison, row.comparisonRate]]) {
          const cell = el("div");
          cell.append(el("dt", caption), el("dd", rate(value)), el("dd", duration(band.observedMs / 1000)),
            el("dd", format(band.inputKwh, "kWh", 3)), el("dd", chargeBandTemperature(band, true)));
          values.append(cell);
        }
        card.append(head, el("p", [coverage, temperature].filter(Boolean).join(" · "), "muted"), values);
        cards.append(card);
      }
      output.append(table(title, [tr("実SoCの範囲"), tr("基準"), tr("比較"), tr("差")], rows, true), cards,
        el("p", tr("両端が共通の実SoC範囲に入る観測だけを集計します。差は丸め前の比較値から基準値を引いた値です。温度を比べるときは車両と充電器をそろえてください。括弧内は温度の取得率です。"), "muted"));
      save.hidden = false;
      const version = result.matchTemperature ? 3 : 2;
      save.onclick = () => downloadFile(`phev-charge-comparison-v${version}.csv`, DriveLogEnergy.chargeComparisonCsv(result, condition.value));
    }
    if (result.matchTemperature) {
      const width = displayUnit("°C") === "°F" ? "9 °F" : "5 °C";
      output.append(el("p", tr`電池モジュール1の新しい読取値が両端で同じ ${width} 幅の温度帯に入った観測を使います。`, "muted"));
    }
    for (const message of messages) output.append(el("p", message, "muted"));
  }

  const resetCondition = () => { condition.value = "unknown"; showComparison(); };
  comparison.onchange = resetCondition;
  match.onchange = showComparison;
  const update = () => {
    const available = candidates.flatMap((record, index) => {
      if (record.interval === selectedInterval()) return [];
      const option = el("option", record.label);
      option.value = index;
      return [option];
    });
    const empty = el("option", tr("選択なし"));
    empty.value = "";
    comparison.replaceChildren(empty, ...available);
    panel.hidden = !available.length || !selectedInterval().socBands.length;
    resetCondition();
  };
  update();
  return { panel, update };
}

function energySection(item, charts) {
  const energy = item.energy;
  const { batteryIntervals, outletPoints, unclassifiedInput } = energy;
  const hasExportableObservations = batteryIntervals.length > 0 || outletPoints.length > 0;
  if (!hasExportableObservations && !unclassifiedInput?.samples) return;

  const section = el("details", undefined, "energy-observations");
  section.append(el("summary", tr("充電・給電の観測")));
  if (hasExportableObservations) {
    const save = el("button", tr("観測結果をCSVで保存"), "secondary");
    save.type = "button";
    save.onclick = () => downloadFile("phev-energy-observations-v1.csv", DriveLogEnergy.toCsv(energy));
    section.append(save);
  }
  if (unclassifiedInput?.samples) {
    const { samples, parkSamples, missingSpeedSamples, missingRpmSamples, peakKw } = unclassifiedInput;
    const fraction = count => `${count} / ${samples}`;
    section.append(el("h3", tr("充電元を判定できない電池入力")), numberCards([
      [tr("電池入力の最大"), format(peakKw, "kW", 2)],
      [tr("Pを確認"), fraction(parkSamples)],
      [tr("車速未取得"), fraction(missingSpeedSamples)],
      [tr("回転数未取得"), fraction(missingRpmSamples)],
    ]), el("p", tr("電池に0.5 kW以上の入力があり、車速または回転数が取得できなかった観測点です。充電量と充電ペースの比較からは除外しています。"), "muted"));
  }
  if (batteryIntervals.length) {
    section.append(el("h3", tr("停車中の電池入力")), el("p",
      tr("停車・エンジン停止時に0.5 kW以上の入力を観測した範囲です。Pを取得した区間と、シフト未取得の候補を分けて表示します。電力量は車両の電池側での積算です。"), "muted"));
    const shiftLabel = row => row.shiftConfirmed ? tr("P確認") : tr("P未確認");
    section.append(table(tr("停車中の電池入力"), [tr("開始（区間）"), tr("観測時間"), tr("電池入力"), tr("ピーク")], batteryIntervals.map(row => [
      `${duration(row.startMs / 1000)}（${row.segment + 1}） ${shiftLabel(row)}`, duration((row.endMs - row.startMs) / 1000),
      format(row.inputKwh, "kWh", 3), format(row.peakKw, "kW", 2),
    ])));
    const label = el("label", tr("表示する電池入力カーブ（kW）"), "battery-tools");
    const select = el("select");
    label.append(select);
    batteryIntervals.forEach((row, index) => {
      const option = el("option", tr`${index + 1}　開始 ${duration(row.startMs / 1000)}　${shiftLabel(row)}`);
      option.value = index;
      select.append(option);
    });
    const canvas = el("canvas", undefined, "chart");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", tr("選択した範囲の電池入力の推移（kW）"));
    const batteryContext = el("div");
    const bandsContext = el("div", undefined, "charge-soc-bands");
    const temperature = range => {
      if (!range) return tr("未取得");
      const [minimum, maximum] = range.map(value => format(value, "°C", 1));
      return minimum === maximum ? minimum : `${minimum} 〜 ${maximum}`;
    };
    section.append(label, canvas, batteryContext, bandsContext);
    const showBands = () => {
      const { socBands, shiftConfirmed } = batteryIntervals[Number(select.value)];
      if (!socBands.length) {
        bandsContext.replaceChildren(el("p", tr("実SoCの帯ごとに集計できる観測区間はありません。"), "muted"));
        return;
      }
      const rows = socBands.map(band => [
          `${band.fromPct}〜${band.toPct}%`, duration(band.observedMs / 1000), format(band.inputKwh, "", 3),
          format(DriveLogEnergy.chargeBandMinutesPerKwh(band, shiftConfirmed), "", 1),
          chargeBandTemperature(band),
        ]);
      const cards = el("ul", undefined, "charge-band-list");
      const tempLabel = tr`電池温度 (${displayUnit("°C")})`;
      for (const [soc, observed, input, rate, temperature] of rows) {
        const card = el("li");
        const head = el("div", undefined, "charge-band-head");
        head.append(el("h4", soc), el("span", tr`${rate} 分/kWh`));
        const values = el("dl");
        for (const [caption, value] of [[tr("観測時間"), observed], [tr("入力 (kWh)"), input], [tempLabel, temperature]]) {
          const cell = el("div");
          cell.append(el("dt", caption), el("dd", value));
          values.append(cell);
        }
        card.append(head, values);
        cards.append(card);
      }
      const title = tr("実SoC帯ごとの充電時間と入力");
      bandsContext.replaceChildren(el("h3", title), table(title, [tr("実SoC"), tr("観測時間"), tr("入力 (kWh)"), tr("分/kWh"), tempLabel], rows, true), cards,
        el("p", tr("分/kWhは、Pを確認し同じ帯で合計1分以上観測した場合の目安です。帯をまたぐ時間と欠測は集計外。温度は電池モジュール1で、括弧内は取得率です。"), "muted"));
    };
    if (batteryIntervals.some(row => row.socBands.length)) {
      const saveBands = el("button", tr("全区間の実SoC帯をCSVで保存"), "secondary");
      saveBands.type = "button";
      saveBands.onclick = () => downloadFile("phev-charge-soc-bands-v1.csv", DriveLogEnergy.chargeBandsCsv(energy));
      section.append(saveBands);
    }
    const paired = chargeComparison(item, () => batteryIntervals[Number(select.value)]);
    if (paired) section.append(paired.panel);
    const draw = () => {
      if (!section.open) return;
      const row = batteryIntervals[Number(select.value)];
      drawChart(canvas, { points: row.points, intervalMs: 1000 }, row.endMs - row.startMs, "#6ce2bb", {
        minimum: 0, maximum: Math.max(1, row.peakKw), points: row.points.length <= 120,
      });
      const temperatures = [[tr("電池モジュール1温度"), row.moduleTempRange], [tr("外気温"), row.ambientTempRange]];
      batteryContext.replaceChildren(numberCards([
        [tr("観測開始 → 終了の実SoC"), [row.startSocPct, row.endSocPct].map(value => format(value, "%", 2)).join(" → ")],
        ...temperatures.filter(([, range]) => range).map(([name, range]) => [name, temperature(range)]),
      ]));
      const missingTemperatures = temperatures.filter(([, range]) => !range).map(([name]) => name);
      if (missingTemperatures.length) batteryContext.append(el("p", tr`${missingTemperatures.join("・")}は未取得`, "muted"));
    };
    charts.push(draw);
    select.onchange = () => { draw(); showBands(); paired?.update(); };
    showBands();
    section.addEventListener("toggle", draw);
  }
  if (outletPoints.length) {
    section.append(el("h3", tr("外部電力計の測定点")), el("p",
      tr("アプリに手入力された個別の測定値です。連続測定や給電量の積算には使いません。"), "muted"));
    section.append(table(tr("外部電力計の測定点"), [tr("経過（区間）"), tr("出力口"), tr("電力")], outletPoints.map(row => [
      `${duration(row.elapsedMs / 1000)}（${row.segment + 1}）`, tr(outletLabels[row.outlet]), format(row.watts, "W", 0),
    ])));
  }
  detail.append(section);
}

function compressorTestSection(tests) {
  if (!tests.length) return;
  const section = el("details", undefined, "switch-tests");
  section.append(el("summary", tr("空調A/Cの切替記録")), el("p",
    tr`操作を記録してから最大${DriveLogEnergy.compressorTestWindowMs / 1000}秒のECU応答です。消費電力はコンプレッサー分で、空調全体の電力は含みません。`, "muted"));
  const statusLabels = [tr("停止"), tr("運転中"), tr("制限中"), tr("停止指示"), tr("シャットダウン"), tr("範囲外")];
  const observedRange = ({ count, min, max }, display, unit = "") => {
    if (!count) return "—";
    const text = min === max ? display(min) : `${display(min)}〜${display(max)}`;
    return unit ? `${text} ${unit}` : text;
  };
  const labels = [tr("A/C要求"), tr("運転状態"), tr("回転数"), tr("電力")];
  const rows = tests.map(({ elapsedMs, segment, marked, signals }) => [
    `${duration(elapsedMs / 1000)}（${segment + 1}）`, marked,
    observedRange(signals.ac_request, value => value ? "ON" : "OFF"),
    observedRange(signals.compressor_status, value => statusLabels[value]),
    observedRange(signals.compressor_rpm, value => format(value, "", 0), "rpm"),
    observedRange(signals.compressor_w, value => format(value, "", 0), "W"),
  ]);
  appendSwitchTestResults(section, tr("空調A/Cの切替記録"), labels, rows,
    () => downloadFile("phev-ac-tests-v1.csv", DriveLogEnergy.compressorTestsCsv(tests)));
  detail.append(section);
}

function seatTestSection(tests) {
  if (!tests.length) return;
  const title = tr("シート電装の切替記録");
  const section = el("details", undefined, "switch-tests");
  section.append(el("summary", title), el("p",
    tr`各マークから最大${DriveLogEnergy.seatTestWindowMs / 1000}秒間のDC/DC出力です。12 V系全体の負荷が含まれます。段数は操作記録です。`, "muted"));
  const labels = [tr("測定組数"), tr("中央値"), tr("最小〜最大")];
  const watts = value => format(value, "W");
  const rows = tests.map(({ elapsedMs, segment, seat, test, stage, count, min, median, max }) => [
    `${duration(elapsedMs / 1000)}（${segment + 1}）`,
    `${seat === "PASSENGER" ? tr("助手席") : tr("座席記録なし")} ${test === "HEAT" ? tr("ヒーター") : tr("ベンチレーション")} ${stage || "OFF"}`,
    format(count, "", 0), watts(median), count ? `${format(min)}〜${watts(max)}` : "—",
  ]);
  appendSwitchTestResults(section, title, labels, rows,
    () => downloadFile("phev-seat-tests-v1.csv", DriveLogEnergy.seatTestsCsv(tests)));
  detail.append(section);
}

function appendSwitchTestResults(section, title, labels, rows, saveCsv) {
  const cards = el("ul", undefined, "switch-test-list");
  for (const [elapsed, marked, ...readings] of rows) {
    const card = el("li");
    const values = el("dl");
    for (const [index, label] of labels.entries()) {
      const value = el("div");
      value.append(el("dt", label), el("dd", readings[index]));
      values.append(value);
    }
    card.append(el("h3", tr`${elapsed} · 操作記録 ${marked}`), values);
    cards.append(card);
  }
  section.append(table(title, [tr("経過（区間）"), tr("操作記録"), ...labels], rows), cards);
  const save = el("button", tr("切替結果をCSVで保存"), "secondary");
  save.type = "button";
  save.onclick = saveCsv;
  section.append(save);
}

function coverageSection(coverage) {
  const { spanMs, gapCount, gapMs, boundaries, longestGap, maxGapMs, signals } = coverage;
  const section = el("details", undefined, "coverage-observations");
  section.open = gapCount > 0 || boundaries > 0;
  section.append(el("summary", tr("信号の取得時間と欠測")));
  section.append(el("p",
    tr`各記録区間の中で、間隔が ${maxGapMs / 1000} 秒以下の連続行に値が揃った時間を集計します。0は有効な値で、区間の間は集計外です。`, "muted"));
  const observedSpanMs = Math.max(0, spanMs - gapMs);
  section.append(numberCards([
    [tr("期間全体の時間"), format(spanMs / 1000, tr("秒"))],
    [tr("取得済みの区間時間"), format(observedSpanMs / 1000, tr("秒"))],
    [tr`${maxGapMs / 1000} 秒を超えた間隔`, format(gapCount, tr("件"), 0)],
    [tr("長い間隔の合計"), format(gapMs / 1000, tr("秒"))],
    [tr("区間の境界"), format(boundaries, tr("件"), 0)],
  ]));
  if (longestGap) {
    section.append(el("p", tr`最長の間隔は ${format(longestGap.startMs / 1000, tr("秒"))} から ${format(longestGap.endMs / 1000, tr("秒"))}（経過時刻）。`, "muted"));
  }
  section.append(table(tr("信号の取得時間"), [tr("信号"), tr("値のある行"), tr("取得時間"), tr("取得時間率")], signals.map(signal => [
    tr(signal.label), format(signal.rows, tr("行"), 0), format(signal.observedMs / 1000, tr("秒")),
    format(spanMs > 0 ? 100 * signal.observedMs / spanMs : null, "%"),
  ]), true));
  return section;
}

function telemetryTimeline(item, charts) {
  const colors = ["#90b7ff", "#f2c27a", "#6ce2bb", "#ffae9c"];
  const primaryKeys = ["speed_kmh", "pack_power_kw", "real_soc_pct", "engine_rpm"];
  const sources = item.kind === "raw"
    ? item.signalStats.filter(channel => channel.signal.chart && channel.points.length > 1)
      .map(channel => ({ ...channel, ...channel.signal }))
    : item.series.filter(channel => channel.points.length > 1);
  if (!sources.length) return intervalEfficiencySection(item.efficiency)?.element;
  const primary = primaryKeys.map(key => sources.find(channel => channel.key === key)).filter(Boolean);
  if (!primary.length) primary.push(sources[0]);
  const section = el("section", undefined, "telemetry-timeline");
  section.append(el("h3", tr("時系列を確認")));
  const controls = el("div", undefined, "timeline-controls");
  const rangeLabel = el("p", undefined, "muted timeline-range");
  const cursorLabel = el("label", tr("時刻カーソル"));
  const cursor = el("input");
  cursor.type = "range";
  cursorLabel.append(cursor);
  const full = el("button", tr("全体を表示"), "secondary");
  full.type = "button";
  controls.append(rangeLabel, cursorLabel, full);
  const metrics = numberCards(primary.map(channel => [tr(channel.label), "—"]));
  section.append(controls, metrics);
  const metricValues = [...metrics.querySelectorAll("dd")];
  const plots = el("div", undefined, "timeline-plots");
  section.append(plots);
  const additional = el("details");
  additional.append(el("summary", tr("ほかの計測値")));
  const graphs = [];
  const channels = [...primary, ...sources.filter(channel => !primary.includes(channel))];
  for (const [index, channel] of channels.entries()) {
    const title = `${tr(channel.label)} (${displayUnit(channel.unit)})`;
    const canvas = el("canvas", undefined, "chart");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", title + tr("の時間推移"));
    const chart = el("div", undefined, "timeline-panel");
    chart.append(el("h4", title), canvas);
    const parent = index < primary.length ? plots : additional;
    parent.append(chart);
    graphs.push({ source: channel, plot: channel, color: colors[index % colors.length], canvas });
  }
  if (channels.length > primary.length) section.append(additional);
  let activeRange = null;
  const draw = () => {
    const at = cursor.valueAsNumber;
    metricValues.forEach((value, index) => {
      const graph = graphs[index];
      value.textContent = format(DriveLogTimeline.readAt(graph.plot, at), graph.source.unit, graph.source.decimals ?? 1);
    });
    cursor.setAttribute("aria-valuetext", elapsedClock(at));
    rangeLabel.textContent = tr`経過 ${elapsedClock(activeRange?.startMs ?? 0)} 〜 ${elapsedClock(activeRange?.endMs ?? item.elapsedMs)} ・ カーソル ${elapsedClock(at)}`;
    for (const { source, plot, color, canvas } of graphs) {
      drawChart(canvas, plot, item.elapsedMs, color, {
        range: activeRange, cursor: at, points: plot.points.length <= 120, sourceUnit: source.unit,
      });
    }
  };
  const setRange = range => {
    activeRange = range;
    const startMs = range?.startMs ?? 0;
    const endMs = range?.endMs ?? item.elapsedMs;
    cursor.min = String(startMs);
    cursor.max = String(endMs);
    cursor.step = String(Math.max(1, Math.min(1000, Math.round((endMs - startMs) / 300))));
    cursor.value = String(startMs);
    cursor.disabled = endMs <= startMs;
    full.disabled = !range;
    for (const graph of graphs) {
      graph.plot = DriveLogTimeline.plotWindow(graph.source, range, item.decodedRows, DriveLogReader.coverageMaxGapMs);
    }
    requestAnimationFrame(draw);
  };
  cursor.oninput = draw;
  additional.ontoggle = draw;
  const interval = intervalEfficiencySection(item.efficiency, setRange);
  if (interval) {
    interval.element.open = true;
    section.prepend(interval.element);
  }
  full.onclick = () => {
    interval?.reset();
    setRange(null);
  };
  setRange(null);
  charts.push(draw);
  return section;
}

function intervalEfficiencySection(efficiency, onWindow) {
  const bounds = efficiency.bounds();
  if (!bounds.length) return;
  const section = el("details", undefined, "interval-efficiency");
  section.append(el("summary", tr("区間の燃費・電池収支")));
  const fields = el("form", undefined, "battery-tools");
  const segment = el("select");
  const numberInput = () => {
    const input = el("input");
    input.type = "number";
    input.step = "0.001";
    input.required = true;
    return input;
  };
  const start = numberInput();
  const end = numberInput();
  const calculate = el("button", onWindow ? tr("区間を表示・集計") : tr("集計する"));
  calculate.type = "submit";
  const labeled = (text, field) => {
    const label = el("label", text);
    label.append(field);
    return label;
  };
  for (const range of bounds) {
    const option = el("option", tr`記録区間 ${range.segment + 1}`);
    option.value = String(range.segment);
    segment.append(option);
  }
  const results = el("div");
  results.setAttribute("aria-live", "polite");
  const save = el("button", tr("区間集計をCSVで保存"), "secondary");
  save.type = "button";
  save.hidden = true;
  const resetResult = () => {
    results.replaceChildren();
    save.hidden = true;
  };
  const resetRange = () => {
    const range = bounds[segment.selectedIndex];
    start.min = end.min = start.value = String(range.startMs / 1000);
    start.max = end.max = end.value = String(range.endMs / 1000);
    resetResult();
  };
  segment.onchange = resetRange;
  start.oninput = end.oninput = resetResult;
  fields.onsubmit = event => {
    event.preventDefault();
    resetResult();
    const result = efficiency.summarize(Number(segment.value), Math.round(start.valueAsNumber * 1000),
      Math.round(end.valueAsNumber * 1000));
    if (!result) {
      results.append(el("p", tr("開始を終了より前の時刻にしてください。"), "muted"));
      return;
    }
    onWindow?.(result);
    const { startMs, endMs, speedMs, fuelMs, powerMs, distanceKm, fuelL, dischargedKwh, chargedKwh,
      fuelJointMs, fuelJointKm, fuelKmPerL, batteryJointMs, batteryJointKm, netKmPerKwh } = result;
    const timeRate = ms => format(100 * ms / (endMs - startMs), "%");
    results.append(numberCards([
      [tr("観測距離"), format(distanceKm, "km", 3)], [tr("実測燃料"), format(fuelL, "L", 3)],
      [tr("電池放電"), format(dischargedKwh, "kWh", 3)], [tr("電池への充電量"), format(chargedKwh, "kWh", 3)],
      [tr("電池の正味消費"), format(powerMs ? dischargedKwh - chargedKwh : null, "kWh", 3)],
    ]));
    const coverage = el("p", undefined, "muted interval-coverage");
    coverage.append(el("span", tr("取得時間率")), el("span", tr`車速 ${timeRate(speedMs)}`),
      el("span", tr`燃料 ${timeRate(fuelMs)}`), el("span", tr`電池 ${timeRate(powerMs)}`));
    const comparisons = el("div", undefined, "interval-comparisons");
    for (const [label, value, jointMs, jointKm] of [
      [tr("燃費"), format(fuelKmPerL, "km/L"), fuelJointMs, fuelJointKm],
      [tr("電池収支あたりの電費"), format(netKmPerKwh, "km/kWh"), batteryJointMs, batteryJointKm],
    ]) {
      const card = el("section");
      card.append(el("h5", label), numberCards([
        [tr("効率"), value], [tr("同時取得率"), timeRate(jointMs)], [tr("対象距離"), format(jointKm, "km", 3)],
      ]));
      comparisons.append(card);
    }
    results.append(coverage, el("h4", tr("同時に取得できた範囲の効率")), comparisons);
    save.onclick = () => downloadFile("phev-window-efficiency-v1.csv", DriveLogEnergy.intervalCsv(result));
    save.hidden = false;
  };
  fields.append(labeled(tr("記録区間"), segment), labeled(tr("開始（経過秒）"), start), labeled(tr("終了（経過秒）"), end), calculate);
  resetRange();
  const suggested = efficiency.movementWindows();
  let choices;
  if (suggested.length && bounds.some(range => range.endMs - range.startMs > 120_000)) {
    const shortcuts = el("div", undefined, "battery-tools");
    choices = el("select");
    const placeholder = el("option", tr("走行候補を選択"));
    placeholder.value = "";
    choices.append(placeholder);
    suggested.forEach((range, index) => {
      const option = el("option", `${elapsedClock(range.startMs)} 〜 ${elapsedClock(range.endMs)}`);
      option.value = String(index);
      choices.append(option);
    });
    choices.onchange = () => {
      if (choices.value === "") return;
      const range = suggested[Number(choices.value)];
      segment.value = String(range.segment);
      resetRange();
      start.value = String(range.startMs / 1000);
      end.value = String(range.endMs / 1000);
      fields.requestSubmit();
    };
    shortcuts.append(labeled(tr("車速を連続して取得できた走行候補"), choices));
    section.append(shortcuts);
  }
  section.append(fields, el("p", tr("車速・燃料・電池電力は取得から2.5秒以内を積算します。電池の収支は停車中の出入りを含みます。"), "muted"),
    results, save);
  return { element: section, reset() {
    segment.selectedIndex = 0;
    if (choices) choices.value = "";
    resetRange();
  } };
}

function recordSourceLabel(recordSource) {
  const labels = {
    demo: tr("合成デモ"),
    replay: tr("実車RECリプレイ"),
    live: tr("実車記録"),
    unknown: tr("出所不明（旧形式）"),
  };
  return labels[recordSource] ?? labels.unknown;
}

function showDecodedCsv(item) {
  const charts = [];
  detail.append(el("h2", item.name), numberCards([
    [tr("CSVの行数"), format(item.rowCount, tr("行"), 0)], [tr("記録時間"), duration(item.elapsedMs / 1000)],
    [tr("記録区間"), format(item.segmentCount, tr("区間"), 0)],
  ]));
  detail.append(el("p", tr`記録の出所: ${recordSourceLabel(item.recordSource)}`, "muted raw-record-source"));
  const timeline = telemetryTimeline(item, charts);
  if (timeline) detail.append(timeline);
  detail.append(coverageSection(item.coverage));
  detail.append(evTemperatureSection(item));
  energySection(item, charts);
  const auxiliaryVoltage = auxiliaryVoltageSection(item, charts);
  if (auxiliaryVoltage) detail.append(auxiliaryVoltage);
  detail.append(el("h3", tr("CSV全体の計測値")), table(tr("CSV全体の計測値"), [tr("信号"), tr("取得行数"), tr("最小"), tr("最大"), tr("最終")], item.series.map(signal => [
    tr(signal.label), format(signal.count, "", 0), format(signal.min, signal.unit, signal.decimals),
    format(signal.max, signal.unit, signal.decimals), format(signal.last, signal.unit, signal.decimals),
  ]), true));
  redrawCharts = () => charts.forEach(draw => draw());
  requestAnimationFrame(redrawCharts);
}

function evTemperatureSection(item) {
  const section = el("details", undefined, "ev-temperature");
  section.append(el("summary", tr("外気温別のEV電費")));
  const controls = el("div", undefined, "battery-tools");
  const peers = entries.filter(peer => peer !== item && peer.evTemperature?.evMs > 0);
  const pick = el("select");
  pick.append(new Option(tr("このログのみ"), ""));
  peers.forEach((peer, index) => pick.append(new Option(peer.name, String(index))));
  function rangePicker(text, log) {
    const select = el("select");
    const label = el("label", text);
    label.append(select);
    const picker = { label, windows: [] };
    picker.setLog = entry => {
      picker.windows = entry?.evTemperatureFor ? entry.efficiency.movementWindows() : [];
      select.replaceChildren(new Option(tr("ログ全体"), ""));
      picker.windows.forEach((range, index) => select.append(new Option(
        `${elapsedClock(range.startMs)} – ${elapsedClock(range.endMs)}`, String(index))));
      label.hidden = !picker.windows.length;
    };
    picker.report = entry => select.value === "" ? entry.evTemperature :
      entry.evTemperatureFor(picker.windows[Number(select.value)]);
    select.onchange = () => update();
    picker.setLog(log);
    return picker;
  }
  const sourceRange = rangePicker(tr("対象区間"), item);
  const otherRange = rangePicker(tr("比較する区間"), null);
  controls.append(sourceRange.label);
  if (peers.length) {
    const label = el("label", tr("比較するログ"));
    label.append(pick);
    controls.append(label, otherRange.label);
  }
  const save = el("button", tr("外気温別の集計CSVを保存"));
  save.type = "button";
  controls.append(save);
  const results = el("div");
  results.setAttribute("aria-live", "polite");
  const pair = (timePct, distancePct) => `${format(timePct, "%", 0)} / ${format(distancePct, "%", 0)}`;
  const efficiencyValue = value => {
    const unit = displayUnit("km/kWh");
    return format(value, "km/kWh", 2).replace(unit, unit.replaceAll(" ", "\u00a0"));
  };
  function labelFor({ fromC, toC }) {
    const temperature = value => format(value, "°C", 0);
    if (fromC === null) return tr`${temperature(toC)}未満`;
    if (toC === null) return tr`${temperature(fromC)}以上`;
    return `${temperature(fromC)} – ${temperature(toC)}`;
  }
  function update() {
    const other = pick.value === "" ? null : peers[Number(pick.value)];
    const displayed = other ? [item, other] : [item];
    const reports = other ? [sourceRange.report(item), otherRange.report(other)] : [sourceRange.report(item)];
    results.replaceChildren();
    displayed.forEach((log, index) => {
      const report = reports[index];
      const group = el("section");
      if (other) group.append(el("h4", tr`ログ ${index + 1}`), el("p", log.name, "muted file-name"));
      group.append(numberCards([
        [tr("車速の取得時間率"), format(report.speedTimePct, "%", 0)],
        [tr("走行中の回転数取得率（時間／距離）"), pair(report.engineTimePct, report.engineDistancePct)],
        [tr("EV中の電力・外気温取得率（時間／距離）"), pair(report.jointTimePct, report.jointDistancePct)],
      ]));
      if (!report.bands.length) {
        group.append(el("p", tr("エンジン停止・電力・外気温が揃った走行区間がありません。"), "muted"));
      } else {
        const headers = [
          tr("外気温"), tr("対象距離"), tr("電池放電"), tr("平均速度"), tr("EV電費"),
        ];
        const bands = table(tr("外気温別のEV電費"), headers, report.bands.map(band => [
          labelFor(band), format(band.km, "km", 2), format(band.dischargeKwh, "kWh", 3),
          format(band.averageSpeedKmh, "km/h", 0), efficiencyValue(band.kmPerKwh),
        ]), true);
        for (const row of bands.querySelectorAll("tbody tr")) {
          [...row.cells].slice(1).forEach((cell, index) => {
            const caption = el("span", headers[index + 1], "ev-temperature-caption");
            caption.setAttribute("aria-hidden", "true");
            cell.prepend(caption);
          });
        }
        group.append(bands);
      }
      results.append(group);
    });
    save.disabled = reports.every(report => !report.bands.length);
    save.onclick = () => downloadFile("phev-ev-temperature-v1.csv", DriveLogEnergy.evTemperatureCsv(reports));
  }
  pick.onchange = () => {
    otherRange.setLog(pick.value === "" ? null : peers[Number(pick.value)]);
    update();
  };
  section.append(el("p", tr("エンジン停止を確認した走行中の距離と、回生を差し引く前の電池放電量で計算します。"),
    "muted"), controls, results,
  el("p", tr("各取得率80%以上で、外気温帯ごとに1 km・0.05 kWh以上のときに電費を表示します。空調やタイヤ、速度の違いも結果に含まれます。"), "muted"));
  update();
  return section;
}

function dcirCondition(row) {
  const vehicle = row.profile ? rankVehicleLabels[row.profile].replace("GN0W ", "") : tr("世代不明");
  const soc = row.socBand === null ? tr("実SoC不明") : tr`実SoC ${row.socBand}〜${row.socBand + 10}%`;
  const temp = row.tempBand === null ? tr("温度不明") :
    `${numericText(displayNumber(row.tempBand, "°C"), 0)}〜${format(row.tempBand + 5, "°C", 0)}`;
  return [vehicle, soc, temp, row.direction === "DISCHARGE" ? tr("放電") : tr("充電側")].join("・");
}

function dcirSection(item, charts) {
  const details = el("details", undefined, "dcir-observations");
  details.append(el("summary", tr("DCIRの推定とログ間比較")));
  if (!item.batteryDcir.length) {
    details.append(el("p", tr("推定に必要な電圧・電流の組が見つかりませんでした。"), "muted"));
    return details;
  }
  const exportBtn = el("button", tr("このログのDCIR集計CSVを保存"));
  exportBtn.type = "button";
  exportBtn.onclick = () => downloadFile("phev-dcir-summary-v1.csv", DriveLogBattery.dcirCsv(DriveLogBattery.dcirRows(item)));
  const label = el("label", tr("比較条件"));
  const select = el("select");
  const controls = el("div", undefined, "battery-tools");
  const peers = el("details", undefined, "dcir-peers");
  const peerList = el("div");
  peers.append(el("summary", tr("同じ車両のログを追加")), peerList);
  const selectedPeers = item.dcirPeers ??= new Set();
  const output = el("div");
  const trend = el("canvas", undefined, "chart");
  trend.setAttribute("role", "img");
  trend.setAttribute("aria-label", tr("選択したログの推定DCIRの推移（mΩ）"));
  const exportTrend = el("button", tr("比較結果をCSVで保存"));
  exportTrend.type = "button";
  let history = [];
  exportTrend.onclick = () => downloadFile("phev-dcir-history-v1.csv", DriveLogBattery.dcirCsv(history));

  function drawTrend() {
    const dated = history.filter(row => Number.isFinite(row.wallMs));
    const first = dated[0]?.wallMs;
    const last = dated.at(-1)?.wallMs;
    if (!details.open || !trend.isConnected || !(last > first)) return;
    const [minimum, maximum] = dated.reduce(([lo, hi], row) => [Math.min(lo, row.medianMOhm), Math.max(hi, row.medianMOhm)], [Infinity, -Infinity]);
    const series = { points: dated.map((row, index) => [row.wallMs - first, row.medianMOhm, index]) };
    drawChart(trend, series, last - first, "#90b7ff", {
      minimum: Math.floor(minimum / 5) * 5, maximum: Math.ceil(maximum / 5) * 5 + 5,
      points: true,
      startLabel: `${new Date(first).toISOString().slice(0, 10)} UTC`,
      endLabel: `${new Date(last).toISOString().slice(0, 10)} UTC`,
    });
  }
  charts.push(drawTrend);
  details.addEventListener("toggle", drawTrend);

  function updateOptions() {
    const rows = DriveLogBattery.dcirRows(item);
    const options = rows.map((row, index) => {
      const option = el("option", dcirCondition(row));
      option.value = String(index);
      return option;
    });
    select.replaceChildren(...options);
    const firstComparable = rows.findIndex(DriveLogBattery.comparable);
    if (firstComparable >= 0) select.selectedIndex = firstComparable;
  }
  function updateResults(anchor) {
    history = DriveLogBattery.dcirHistory(item, selectedPeers, anchor);
    const grid = table(tr("条件別DCIR推定の中央値"), [tr("集計日 (UTC)"), tr("最終観測（現地）"), tr("ログ"), "DCIR mΩ", tr("件数")], history.map(row => [
      row.wallMs == null ? "—" : new Date(row.wallMs).toISOString().slice(0, 10),
      localTime(row.wallMs), row.name.replace(/(?:_raw)?\.jsonl$/i, "") + (row.profileSource === "SELECTED" ? tr("（手動）") : ""),
      format(row.medianMOhm, "", 1), format(row.count, "", 0),
    ]));
    grid.classList.add("dcir-table");
    output.replaceChildren(grid);
    if (!DriveLogBattery.comparable(anchor)) {
      output.append(el("p", tr("車両世代、実SoC、モジュール温度が揃うと比較できます。"), "muted"));
    } else if (!Number.isFinite(history[0]?.wallMs)) {
      output.append(el("p", tr("観測日時が記録されていないため、時系列に含められません。"), "muted"));
    } else if (history.length < 2 && peers.hidden) {
      output.append(el("p", tr("同じ車両・同じ条件の別ログを読み込むと比較できます。"), "muted"));
    }
    if (history.length > 1) {
      const dated = history.filter(row => Number.isFinite(row.wallMs));
      if (dated.at(-1)?.wallMs > dated[0]?.wallMs) {
        output.append(el("h3", tr("日ごとの推定DCIR（mΩ・拡大表示）")), trend);
        requestAnimationFrame(drawTrend);
      }
      output.append(exportTrend);
    }
  }
  function update() {
    const anchor = DriveLogBattery.dcirRows(item)[select.selectedIndex];
    const candidates = DriveLogBattery.dcirPeers(entries, item, anchor);
    peers.hidden = !candidates.length;
    peerList.replaceChildren();
    for (const candidate of candidates) {
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.checked = selectedPeers.has(candidate);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selectedPeers.add(candidate);
        else selectedPeers.delete(candidate);
        updateResults(anchor);
      });
      const choice = el("label");
      choice.append(checkbox, el("span", candidate.name));
      peerList.append(choice);
    }
    updateResults(anchor);
  }
  select.addEventListener("change", update);
  label.append(select);
  if (!item.hasBatteryProfileMarker) {
    const profileLabel = el("label", tr("旧ログの車両世代"));
    const profile = el("select");
    const noSelection = el("option", tr("指定なし"));
    noSelection.value = "";
    profile.append(noSelection);
    for (const id of DriveLogBattery.supportedProfiles) {
      const option = el("option", rankVehicleLabels[id]);
      option.value = id;
      profile.append(option);
    }
    profile.value = item.batteryProfileHint ?? "";
    profile.addEventListener("change", () => {
      item.batteryProfileHint = profile.value;
      updateOptions();
      update();
    });
    profileLabel.append(profile);
    controls.append(profileLabel);
  }
  controls.append(label, exportBtn);
  details.append(controls, peers, output);
  details.append(el("p", tr("同じ車両と確認できるログを選んでください。日別集計は各ログのUTC日付を基準にし、温度はモジュール1の読み値を使います。"), "muted"));
  updateOptions();
  update();
  return details;
}

function auxiliaryVoltageSection(item, charts) {
  const { channels = [], sleepEvents = [] } = item.auxiliaryVoltage ?? {};
  if (!channels.length && !sleepEvents.length) return;
  const section = el("details", undefined, "telemetry-timeline auxiliary-voltage");
  section.append(el("summary", tr("12 V電圧と通信休止")));
  if (channels.length) {
    const summaries = el("div", undefined, "voltage-summaries");
    for (const channel of channels) {
      const source = el("section", undefined, "voltage-source");
      const values = el("dl");
      for (const [key, label] of [["min", "最小"], ["max", "最大"], ["last", "最終"]]) {
        const metric = el("div");
        const value = el("dd", format(channel[key], "V", 3));
        if (key === "min") {
          const time = el("small", elapsedClock(channel.minAtMs));
          time.setAttribute("aria-label", tr("最小の経過時刻") + " " + time.textContent);
          value.append(time);
        }
        metric.append(el("dt", tr(label)), value);
        values.append(metric);
      }
      source.append(el("h4", tr(channel.signal.auxiliaryVoltage)), values);
      summaries.append(source);
    }
    const noteText = item.kind === "decoded"
      ? "電圧は記録された補機12 V電圧です。線が途切れた区間は欠測です。"
      : "電圧は車載ECUごとの観測値です。線が途切れた区間は欠測です。";
    section.append(el("p", tr(noteText), "muted"), summaries);

    const picker = el("select");
    const label = el("label", tr("表示する電圧"));
    label.append(picker);
    channels.forEach((channel, index) => {
      const option = el("option", tr(channel.signal.auxiliaryVoltage));
      option.value = String(index);
      picker.append(option);
    });
    picker.value = "0";
    const canvas = el("canvas", undefined, "chart");
    canvas.setAttribute("role", "img");
    section.append(label, canvas);
    const draw = () => {
      const channel = channels[Number(picker.value)];
      canvas.setAttribute("aria-label", tr(channel.signal.auxiliaryVoltage) + tr("の時間推移"));
      if (!section.open) return;
      drawChart(canvas, channel, item.elapsedMs, "#90b7ff", {
        minimum: 5, maximum: 18, axisDecimals: 1, maxGapMs: 60_000, points: true,
      });
    };
    picker.onchange = draw;
    section.ontoggle = draw;
    charts.push(draw);
  }
  if (sleepEvents.length) {
    const descriptions = new Map([
      ["PARKED_LOW_12V", "駐車中の12 V低下"],
      ["PARKED_DRIVE_SILENCE", "駐車後に車速と回転数の応答が途絶えた"],
      ["PARKED_TIMEOUT", "駐車中の通信時間の上限に達した"],
      ["ECU_SILENCE", "車両からの応答が途絶えた"],
    ]);
    section.append(el("h4", tr("直近の通信休止")), table(tr("直近の通信休止"),
      [tr("経過時刻"), tr("停止理由")],
      sleepEvents.slice(-20).reverse().map(event => [
        elapsedClock(event.elapsedMs),
        tr(descriptions.get(event.reason) ?? (event.reason === null ? "停止理由未記録" : "未対応の停止理由")),
      ])));
  }
  return section;
}

function showRaw(item) {
  const charts = [];
  const header = el("div", undefined, "detail-header");
  const exportTools = el("details", undefined, "battery-tools");
  const exportBtn = el("button", tr("1 Hz CSVを保存"));
  exportBtn.type = "button";
  const addOption = (text) => {
    const label = el("label", text);
    const box = el("input");
    box.type = "checkbox";
    label.prepend(box);
    exportTools.append(label);
    return box;
  };
  exportTools.append(el("summary", tr("1 Hz CSV書き出し")));
  const temperature = addOption(tr("電池・外気温の取得状況を追加"));
  const details = addOption(tr("記録日時・メモを含める（本人用）"));
  temperature.onchange = () => {
    if (temperature.checked) details.checked = false;
    details.disabled = temperature.checked;
  };
  exportBtn.onclick = () => {
    const outName = details.checked ? item.name.replace(/\.jsonl$/i, "") + "_decoded_1hz.csv" : "phev-1hz.csv";
    downloadFile(outName, DriveLogReader.toDecodedCsv(item, {
      includeRecordDetails: details.checked, includeTemperatureContext: temperature.checked,
    }));
  };
  exportTools.append(exportBtn);
  header.append(el("h2", item.name), exportTools);
  detail.append(
    header,
    el("p", tr`${localTime(item.start)} · 1Hz CSVはSI固定単位（未取得・失効は空欄）`, "muted"),
    numberCards([
      [tr("OBDフレーム"), format(item.frames, "", 0)],
      [tr("記録時間"), duration(item.elapsedMs / 1000)],
      [tr("正常応答率"), format(100 * (item.outcomes.get("OK") || 0) / item.frames, "%")],
      [tr("記録した走行終了点"), format(item.tripEnds, tr("件"), 0)],
    ]),
  );
  detail.append(el("p", tr`記録の出所: ${recordSourceLabel(item.recordSource)}`, "muted raw-record-source"));
  const configuration = item.configuredProfiles.map(id => rankVehicleLabels[id]);
  if (item.unknownConfiguredProfile) configuration.push(tr("未対応"));
  if (configuration.length) {
    detail.append(el("p", tr`記録時の車両設定 ${configuration.join(" / ")}（設定値）`, "muted raw-vehicle-setting"));
  }
  if (!item.outcomes.get("OK")) {
    detail.append(el("p", tr("このログに車両の正応答はありません。"), "muted raw-no-response"));
  }
  if (item.incomplete) detail.append(el("p", tr`読み取れなかった行 ${item.incomplete} 件`, "muted"));
  if (item.clockChanged) detail.append(el("p",
    tr("記録中に端末時計が変わりました。影響した区間は経過時間で表示し、日時と日別DCIRの集計から外しています。"),
    "muted"));
  const auxiliaryVoltage = auxiliaryVoltageSection(item, charts);
  if (auxiliaryVoltage) detail.append(auxiliaryVoltage);
  const timeline = telemetryTimeline(item, charts);
  if (timeline) detail.append(timeline);
  detail.append(coverageSection(item.coverage));
  detail.append(evTemperatureSection(item));
  energySection(item, charts);
  compressorTestSection(item.compressorTests);
  seatTestSection(item.seatTests);
  detail.append(dcirSection(item, charts));
  detail.append(el("h3", tr("記録全体の計測値")), table(tr("記録全体の計測値"), [tr("信号"), tr("回数"), tr("最小"), tr("最大"), tr("最終")], item.signalStats.map(series => [
    tr(series.signal.label), format(series.count, "", 0),
    format(series.min, series.signal.unit, series.signal.decimals ?? 1),
    format(series.max, series.signal.unit, series.signal.decimals ?? 1),
    format(series.last, series.signal.unit, series.signal.decimals ?? 1),
  ]), true));
  if (item.engineStarts?.length) {
    detail.append(el("h3", tr("エンジン始動の記録")), table(
      tr("エンジン始動の記録"),
      [tr("時刻"), tr("回転数"), tr("観測項目"), tr("推定要因")],
      item.engineStarts.map(row => [
        localTime(row.time),
        format(row.rpm, "rpm", 0),
        `${row.observedCount}/8`,
        row.factors.map(code => tr(engineFactorLabels[code] ?? code)).join("・") || "—",
      ]),
    ));
  }
  if (item.lowSoc.length) {
    detail.append(el("h3", tr("低SoCの記録")), table(tr("低SoCの記録"), [tr("時刻"), tr("実SoC"), tr("メーターSoC"), tr("EV航続"), tr("エンジン回転数")],
      item.lowSoc.map(row => [localTime(row.time), format(row.real, "%", 2), soc({ pct: row.meter, estimated: row.source === "EST" }),
        format(row.range, "km"), format(row.rpm, "rpm", 0)])));
  }
  requestAnimationFrame(() => charts.forEach(draw => draw()));
  redrawCharts = () => charts.forEach(draw => draw());
}

let redrawCharts = () => {};
window.addEventListener("resize", () => requestAnimationFrame(redrawCharts));

function showTripSummary(item) {
  const cards = el("dl", undefined, "metrics trip-summary-metrics");
  const readings = [
    [tr("走行日"), item.date],
    [tr("走行距離"), item.distanceKm, "km"],
    [tr("走行時間"), duration(item.durationSec)],
    [tr("平均速度"), item.averageKmh, "km/h"],
    [tr("燃費"), item.fuelKmPerL, "km/L"],
    [tr("EV電費"), item.evKmPerKwh, "km/kWh"],
    [tr("燃料消費"), item.fuelL, "L"],
    [tr("電力量"), item.electricKwh, "kWh"],
  ];
  for (const [label, value, unit] of readings) {
    const card = el("div");
    const displayed = unit ? displayNumber(value, unit) : null;
    const reading = el("dd", unit ? numericText(displayed, 3) : value);
    if (unit && Number.isFinite(displayed)) reading.append(" ", el("small", displayUnit(unit)));
    card.append(el("dt", label), reading);
    cards.append(card);
  }
  detail.append(
    el("h2", tr("走行サマリー")),
    el("p", item.name, "muted trip-summary-file-name"),
    cards,
  );
}

const TRIP_SHARE_I18N = {
  ja: {
    title: "匿名走行履歴（共有形式）",
    count: "件数",
    totalDist: "総走行距離",
    totalElec: "総電力量",
    totalFuel: "総燃料消費",
    splitCount: "推定分割",
    splitNotice: (n) => `注記: 推定分割（比率按分）の記録が ${n} 件含まれています（実測学習には含まれません）。`,
    splitTag: "[推定分割（比率按分）]",
    tireLabels: { summer: "夏タイヤ", studless: "スタッドレス" },
    headers: ["#", "タイヤ", "距離 km", "EV率 %", "複合燃費 km/L", "電費 km/kWh", "電力 kWh", "燃料 L", "時間", "注記"],
  },
  en: {
    title: "Anonymous Trip History (Shared)",
    count: "Trips",
    totalDist: "Total Distance",
    totalElec: "Total Energy",
    totalFuel: "Total Fuel",
    splitCount: "Estimated Split",
    splitNotice: (n) => `Note: Includes ${n} estimated proportional split record(s) (excluded from measured learning).`,
    splitTag: "[Estimated split (proportional)]",
    tireLabels: { summer: "Summer", studless: "Studless" },
    headers: ["#", "Tire", "Dist km", "EV %", "Comb km/L", "EV km/kWh", "Elec kWh", "Fuel L", "Time", "Note"],
  },
  nb: {
    title: "Anonym turhistorikk (delt)",
    count: "Turer",
    totalDist: "Total distanse",
    totalElec: "Total energi",
    totalFuel: "Totalt drivstoff",
    splitCount: "Estimert deling",
    splitNotice: (n) => `Merk: Inneholder ${n} estimert(e) proporsjonal(e) deling(er) (utelatt fra målt læring).`,
    splitTag: "[Estimert deling (proporsjonalt)]",
    tireLabels: { summer: "Sommerdekk", studless: "Vinterdekk" },
    headers: ["#", "Dekk", "Dist km", "EV %", "Komb km/L", "EV km/kWh", "Strøm kWh", "Drivstoff L", "Tid", "Merknad"],
  },
  sv: {
    title: "Anonym körhistorik (delad)",
    count: "Körningar",
    totalDist: "Total sträcka",
    totalElec: "Total energi",
    totalFuel: "Totalt bränsle",
    splitCount: "Uppskattad delning",
    splitNotice: (n) => `Obs: Innehåller ${n} uppskattad(e) proportionell(a) delning(ar) (exkluderad från mätt inlärning).`,
    splitTag: "[Uppskattad delning (proportionell)]",
    tireLabels: { summer: "Sommardäck", studless: "Vinterdäck" },
    headers: ["#", "Däck", "Sträcka km", "EV %", "Komb km/L", "EV km/kWh", "El kWh", "Bränsle L", "Tid", "Notering"],
  },
};

function resolveTripShareLang() {
  const param = new URLSearchParams(window.location.search).get("lang");
  const raw = (param || document.documentElement.lang || "ja").toLowerCase().slice(0, 2);
  return TRIP_SHARE_I18N[raw] ? raw : "ja";
}

function formatTripShareDuration(sec, lang) {
  const safe = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  if (lang === "ja") return duration(safe);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function showTripShare(item) {
  const lang = resolveTripShareLang();
  const copy = TRIP_SHARE_I18N[lang];
  const trips = Array.isArray(item.trips) ? item.trips : [];
  const totalDist = trips.reduce((acc, t) => acc + (Number.isFinite(t.distKm) ? t.distKm : 0), 0);
  const totalElec = trips.reduce((acc, t) => acc + (Number.isFinite(t.elecKwh) ? t.elecKwh : 0), 0);
  const totalFuel = trips.reduce((acc, t) => acc + (Number.isFinite(t.fuelL) ? t.fuelL : 0), 0);
  const splitCount = trips.filter(t => t.isEstimatedSplit).length;

  const cards = el("dl", undefined, "metrics trip-summary-metrics");
  for (const [label, value, unit] of [
    [copy.count, String(trips.length), ""],
    [copy.totalDist, totalDist, "km"],
    [copy.totalElec, totalElec, "kWh"],
    [copy.totalFuel, totalFuel, "L"],
    [copy.splitCount, String(splitCount), ""],
  ]) {
    const card = el("div");
    const reading = el("dd", unit ? format(value, "", 2) : value);
    if (unit) reading.append(" ", el("small", unit));
    card.append(el("dt", label), reading);
    cards.append(card);
  }

  const table = el("table", undefined, "summary-table");
  const thead = el("thead");
  const headRow = el("tr");
  for (const h of copy.headers) {
    headRow.append(el("th", h));
  }
  thead.append(headRow);
  const tbody = el("tbody");
  for (const t of trips) {
    const row = el("tr");
    const tireKey = String(t.tireId || "").trim().toLowerCase();
    const tireDisplay = copy.tireLabels[tireKey] || t.tireId || "-";
    const noteDisplay = t.isEstimatedSplit ? copy.splitTag : (t.shareTag || "-");
    row.append(
      el("td", String(t.tripIndex)),
      el("td", tireDisplay),
      el("td", Number.isFinite(t.distKm) ? format(t.distKm, "", 2) : "-"),
      el("td", `${t.evRatioPct}%`),
      el("td", t.combKmPerL == null ? "-" : format(t.combKmPerL, "", 2)),
      el("td", t.evKmPerKwh == null ? "-" : format(t.evKmPerKwh, "", 2)),
      el("td", Number.isFinite(t.elecKwh) ? format(t.elecKwh, "", 3) : "-"),
      el("td", Number.isFinite(t.fuelL) ? format(t.fuelL, "", 3) : "-"),
      el("td", formatTripShareDuration(t.durationSec, lang)),
      el("td", noteDisplay),
    );
    tbody.append(row);
  }
  table.append(thead, tbody);

  const tableWrap = el("div", undefined, "table-scroll");
  tableWrap.append(table);

  const children = [
    el("h2", copy.title),
    recordName("p", item.name, "muted record-file-name"),
    cards,
  ];
  if (splitCount > 0) {
    children.push(el("p", copy.splitNotice(splitCount), "muted"));
  }
  children.push(tableWrap);
  detail.append(...children);
}

function selectDetail(item) {
  active = item;
  showComparison();
  [...library.querySelectorAll("button")].forEach((button, index) => {
    button.setAttribute("aria-current", String(entries[index] === item));
  });
  detail.replaceChildren();
  redrawCharts = () => {};
  if (item?.kind === "case") showCase(item);
  if (item?.kind === "raw") showRaw(item);
  if (item?.kind === "soh") showSoh(item);
  if (item?.kind === "decoded") showDecodedCsv(item);
  if (item?.kind === "trip-summary") showTripSummary(item);
  if (item?.kind === "trip-share") showTripShare(item);
  if (item?.kind === "ranking") showRanking(item);
  if (item?.kind === "backup") showBackup(item);
}

function setImporting(value) {
  importing = value;
  files.disabled = pickFiles.disabled = clear.disabled = value;
  detail.querySelectorAll(".backup-log-open").forEach(button => { button.disabled = value; });
}

async function openBackupLog(item, log) {
  if (!log || importing) return;
  if (item.openedLogs.has(log.name)) {
    selectDetail(item.openedLogs.get(log.name));
    return;
  }
  setImporting(true);
  status.classList.remove("error");
  status.textContent = tr("バックアップの生ログを開いています。");
  try {
    const raw = await DriveLogReader.readRaw({ name: log.name, stream: log.stream });
    item.openedLogs.set(log.name, raw);
    entries.push(raw);
    if (active === item) active = raw;
    render();
    status.textContent = tr("生ログを読み込みました。");
  } catch (error) {
    status.classList.add("error");
    status.textContent = libraryText(error.message);
  } finally {
    setImporting(false);
  }
}

function showBackup(item) {
  const { summary, logs } = item;
  detail.append(el("h2", tr("バックアップ")),
    numberCards([
      [tr("走行"), tr`${summary.driveCount}件`], [tr("充電"), tr`${summary.chargeCount}件`],
      [tr("記録した区間"), tr`${summary.runCount}件`], [tr("走行ケース"), tr`${summary.caseCount}件`],
      [tr("ZIP内の生ログ"), tr`${logs.length}件`],
    ]));
  if (summary.unclassifiedCount) {
    detail.append(el("p", tr`走行距離と充電量から区分できない記録が ${summary.unclassifiedCount} 件あります。`, "muted"));
  }
  if (summary.chargeCount) {
    const costs = el("section", undefined, "backup-records backup-charge-costs");
    costs.append(el("h3", tr("記録時の充電費用（見積もり）")));
    if (summary.chargeCosts.length) {
      const list = el("ul", undefined, "backup-charge-list");
      for (const { currencyCode, estimatedAmount, chargedKwh, count } of summary.chargeCosts) {
        const currency = el("li");
        currency.append(el("h4", tr`${currencyCode} · ${count}件`), numberCards([
          [tr("合計費用"), format(estimatedAmount, currencyCode, 2)],
          [tr("充電量"), format(chargedKwh, "kWh", 2)],
          [tr("平均単価"), format(estimatedAmount / chargedKwh, `${currencyCode}/kWh`, 2)],
        ]));
        list.append(currency);
      }
      costs.append(list);
    }
    if (summary.chargeWithoutCostCount) {
      costs.append(el("p", tr`費用不明の充電が ${summary.chargeWithoutCostCount} 件あります。その充電量は単価の計算から外しています。`, "muted"));
    }
    const save = el("button", tr("日時を省いた充電費用CSVを保存"), "secondary");
    save.type = "button";
    save.onclick = () => downloadFile("phev-backup-charge-costs.csv", DriveLogBackup.chargeCostCsv(summary));
    costs.append(save);
    detail.append(costs);
  }
  if (summary.rows.length) {
    const save = el("button", tr("日時を省いた要約CSVを保存"));
    save.type = "button";
    save.onclick = () => downloadFile("phev-backup-summary.csv", DriveLogBackup.toCsv(summary));
    const records = el("section", undefined, "backup-records");
    const list = el("div");
    const controls = el("div", undefined, "backup-pages");
    const previous = el("button", tr("前へ"), "secondary");
    previous.type = "button";
    const next = el("button", tr("次へ"), "secondary");
    next.type = "button";
    const range = el("span", undefined, "muted");
    range.setAttribute("aria-live", "polite");
    controls.append(previous, range, next);
    const pageSize = 25;
    let page = 0;
    const refreshPage = () => {
      const start = page * pageSize;
      const rows = summary.rows.slice(start, start + pageSize);
      const labels = [tr("終了時刻"), tr("種別"), tr("距離"), tr("燃料"), tr("普通充電"), tr("急速充電")];
      if (summary.chargeCount) labels.push(tr("費用の目安"));
      list.replaceChildren(table(tr("バックアップの記録"), labels, rows.map(row => {
        const cells = [localTime(row.time), row.kind === "drive" ? tr("走行") : tr("充電"), format(row.distanceKm, "km", 2),
          format(row.fuelL, "L", 2), format(row.acKwh, "kWh", 2), format(row.dcKwh, "kWh", 2)];
        if (summary.chargeCount) cells.push(format(row.chargeCost?.estimatedAmount, row.chargeCost?.currencyCode, 2));
        return cells;
      })));
      range.textContent = tr`${start + 1}〜${start + rows.length} / ${summary.rows.length}件`;
      previous.disabled = page === 0;
      next.disabled = start + rows.length === summary.rows.length;
    };
    previous.onclick = () => { page--; refreshPage(); };
    next.onclick = () => { page++; refreshPage(); };
    refreshPage();
    records.append(el("h3", tr("保存済みの走行・充電")), list);
    if (summary.rows.length > pageSize) records.append(controls);
    detail.append(save, records);
  }
  if (logs.length) {
    const controls = el("section", undefined, "backup-log");
    const selector = el("select");
    const label = el("label", tr("生ログを選ぶ"));
    logs.forEach((log, index) => {
      const option = el("option", log.name);
      option.value = String(index);
      selector.append(option);
    });
    label.append(selector);
    const open = el("button", tr("選んだログを分析"));
    open.type = "button";
    open.className = "backup-log-open";
    open.disabled = importing;
    open.onclick = () => openBackupLog(item, logs[Number(selector.value)]);
    controls.append(el("h3", tr("OBD生ログ")), el("p", tr("選んだログを検査してから表示します。"), "muted"), label, open);
    detail.append(controls);
  }
}

function refreshSelection() {
  const caseRows = library.querySelectorAll(".pick input");
  entries.filter(item => item.kind === "case").forEach((item, index) => {
    const checkbox = caseRows[index];
    checkbox.checked = selections.has(item);
    checkbox.disabled = selections.size >= 4 && !checkbox.checked;
  });
  showComparison();
}

function render() {
  workspace.hidden = entries.length === 0;
  library.replaceChildren();
  for (const item of entries) {
    const row = el("li");
    const button = el("button", item.name, "file-name");
    button.type = "button";
    button.onclick = () => selectDetail(item);
    row.append(button);
    if (item.kind === "case") {
      const label = el("label", undefined, "pick");
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.setAttribute("aria-label", tr`${item.name}を比較に含める`);
      checkbox.onchange = () => {
        if (checkbox.checked) selections.add(item);
        else selections.delete(item);
        refreshSelection();
      };
      label.append(checkbox, el("span", tr("比較")));
      row.append(label);
    }
    library.append(row);
  }
  refreshSelection();
  selectDetail(active);
}

async function openFiles(list) {
  if (!list.length || importing) return;
  setImporting(true);
  const results = [];
  const failures = [];
  status.classList.remove("error");
  try {
    for (const file of list) {
      status.textContent = tr`読み込み中　${file.name}`;
      try {
        if (/\.zip$/i.test(file.name)) {
          const { metadata, logs } = await DriveLogBackupZip.open(file);
          results.push({ kind: "backup", name: file.name, summary: DriveLogBackup.summarize(metadata), logs, openedLogs: new Map() });
        } else if (/\.jsonl$/i.test(file.name)) {
          results.push(await DriveLogReader.readRaw(file));
        } else if (/\.csv$/i.test(file.name)) {
          const csvText = await file.text();
          if (typeof DriveLogTripShare !== "undefined" && DriveLogTripShare.isAnonymousTripShareCsv(csvText)) {
            results.push({ kind: "trip-share", name: file.name, trips: DriveLogTripShare.parseCsv(csvText) });
          } else {
            results.push(await DriveLogDecodedCsv.read(file));
          }
        } else {
          const document = JSON.parse(await file.text());
          if (typeof DriveLogTripShare !== "undefined" && DriveLogTripShare.isAnonymousTripShareJson(document)) {
            results.push({ kind: "trip-share", name: file.name, trips: DriveLogTripShare.parseJsonObject(document) });
          } else if (document?.kind === DriveLogRanking.kind) {
            const ranking = await DriveLogRanking.verify(document);
            results.push({ kind: "ranking", name: file.name, ranking });
          } else if (DriveLogBattery.isSohHistory(document)) {
            results.push(DriveLogBattery.readSohHistory(document, file.name));
          } else {
            results.push(...DriveLogReader.readCases(document, file.name));
          }
        }
      } catch (error) {
        const reason = error?.code === "PROTECTED_BACKUP_ARCHIVE"
          ? tr("パスフレーズ保護された機種変更バックアップ（PHEVMIG2）です。Web解析では直接開けないため、アプリで復元したうえで位置や識別子を既定で伏せた解析用ログを書き出してください。")
          : error instanceof SyntaxError
            ? tr("JSONの形式を確認してください。")
            : libraryText(error.message);
        failures.push(`${file.name}　${reason}`);
      }
    }
    entries.push(...results);
    if (!active && results.length) active = results[0];
    if (results.length) {
      for (const item of results) {
        if (item.kind === "case" && selections.size < 4) selections.add(item);
      }
    }
    render();
    status.classList.toggle("error", failures.length > 0);
    status.textContent = [results.length ? tr`${results.length} 件の記録を読み込みました。` : "", ...failures].filter(Boolean).join("\n");
  } finally {
    files.value = "";
    setImporting(false);
  }
}

pickFiles.addEventListener("click", () => files.click());
files.addEventListener("change", () => openFiles([...files.files]));
dropZone.addEventListener("dragover", event => {
  event.preventDefault();
  dropZone.classList.add("dragging");
});
dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragging"));
dropZone.addEventListener("drop", event => {
  event.preventDefault();
  dropZone.classList.remove("dragging");
  openFiles([...event.dataTransfer.files]);
});
clear.onclick = () => {
  entries.length = 0;
  selections.clear();
  active = null;
  status.textContent = "";
  status.classList.remove("error");
  render();
  pickFiles.focus();
};
function rememberUnits() {
  const url = new URL(window.location.href);
  url.searchParams.set("units", unitPreset);
  // Some browsers block changes to a standalone file URL.
  try { window.history.replaceState(window.history.state, "", url); } catch (_) { /* Update the view anyway. */ }
}
locale?.onChange(() => {
  rememberUnits();
  status.textContent = "";
  status.classList.remove("error");
  render();
});
unitPicker.value = unitPreset;
unitPicker.addEventListener("change", () => {
  unitPreset = units?.preset(unitPicker.value) ?? "jp";
  rememberUnits();
  render();
});
