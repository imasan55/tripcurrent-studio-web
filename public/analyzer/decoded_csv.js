"use strict";

const DriveLogDecodedCsv = (() => {
  const tripSummaryHeader = ["drive_date", "distance_km", "duration_s", "average_speed_km_h",
    "fuel_l", "electric_kwh", "fuel_km_l", "ev_km_kwh"];
  const signals = [
    ["speed_kmh", "車速", "km/h", 1],
    ["engine_rpm", "エンジン回転数", "rpm", 0],
    ["fuel_rate_l_h", "燃料流量", "L/h", 2],
    ["real_soc_pct", "実SoC", "%", 2],
    ["meter_soc_pct", "メーターSoC", "%", 2],
    ["pack_power_kw", "電池電力（+放電／−充電）", "kW", 2],
    ["front_motor_kw", "前モーター出力", "kW", 2],
    ["rear_motor_kw", "後モーター出力", "kW", 2],
  ];

  function* lines(text) {
    let row = [];
    let cell = "";
    let quoted = false;
    let closed = false;
    const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    for (let index = start; index < text.length; index++) {
      const char = text[index];
      if (quoted) {
        if (char !== '"') cell += char;
        else if (text[index + 1] === '"') {
          cell += char;
          index++;
        } else {
          quoted = false;
          closed = true;
        }
      } else if (char === "," || char === "\r" || char === "\n") {
        row.push(cell);
        cell = "";
        closed = false;
        if (char === ",") continue;
        if (char === "\r" && text[index + 1] === "\n") index++;
        yield row;
        row = [];
      } else if (closed || (char === '"' && cell.length)) {
        throw new Error("CSVの引用符を確認してください。");
      } else if (char === '"') {
        quoted = true;
      } else {
        cell += char;
      }
    }
    if (quoted) throw new Error("CSVの引用符が閉じていません。");
    if (row.length || cell.length || closed) yield [...row, cell];
  }

  function numeric(cell) {
    const value = cell.trim();
    const number = Number(value);
    return value !== "" && Number.isFinite(number) ? number : null;
  }

  function readTripSummary(rows, name) {
    let record;
    for (const row of rows) {
      if (row.length === 1 && row[0].trim() === "") continue;
      if (record || row.length !== tripSummaryHeader.length) throw new Error("走行サマリーCSVは8列・1件です。");
      record = row;
    }
    if (!record) throw new Error("走行サマリーCSVに記録がありません。");

    const [date, ...measurements] = record;
    const utcDay = new Date(`${date}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(utcDay.getTime()) ||
        utcDay.toISOString().slice(0, 10) !== date) {
      throw new Error("走行サマリーCSVの走行日を確認してください。");
    }
    const [distanceKm, durationSec, averageKmh, fuelL, electricKwh, fuelKmPerL, evKmPerKwh] =
      measurements.map(cell => {
        if (cell === "") return null;
        const value = numeric(cell);
        if (value === null || !/^\d+(?:\.\d+)?$/.test(cell)) {
          throw new Error("走行サマリーCSVの数値を確認してください。");
        }
        return value;
      });
    if (distanceKm === null || (durationSec !== null && !Number.isSafeInteger(durationSec))) {
      throw new Error("走行サマリーCSVの距離または走行時間を確認してください。");
    }
    return { kind: "trip-summary", name, date, distanceKm, durationSec, averageKmh, fuelL, electricKwh, fuelKmPerL, evKmPerKwh };
  }

  async function read(file) {
    const rows = lines(await file.text());
    const header = rows.next().value ?? [];
    if (header.length === tripSummaryHeader.length && header.every((column, index) => column === tripSummaryHeader[index])) {
      return readTripSummary(rows, file.name);
    }
    const columns = new Map(header.map((column, index) => [column, index]));
    if (columns.size !== header.length ||
        ["schema_version", "elapsed_sec", "segment_id"].some(column => !columns.has(column))) {
      throw new Error("PHEV Monitorの走行サマリーCSVまたは1Hz CSVを選んでください。");
    }
    const series = signals.filter(([key]) => columns.has(key)).map(([key, label, unit, decimals]) => ({
      key, label, unit, decimals, column: columns.get(key), points: [], count: 0,
      min: null, max: null, last: null, intervalMs: 1000, continuity: 0, gap: false,
    }));
    const segments = new Set();
    let recordSource = "unknown";
    const energy = DriveLogEnergy.createReader();
    const efficiency = DriveLogEnergy.createIntervalReader();
    const evTemperature = DriveLogEnergy.createEvTemperatureReader();
    const temperatureRows = columns.has("ambient_temp_age_ms") ? [] : null;
    const coverage = DriveLogReader.createCoverageReader(columns);
    const auxColumn = columns.get("aux_12v_v");
    const auxSignal = { key: "aux_12v_v", auxiliaryVoltage: "補機電圧（12 V）" };
    const auxiliaryVoltage = DriveLogReader.createAuxiliaryVoltageReader(auxColumn != null ? [auxSignal] : []);
    let auxContinuity = 0;
    let auxGap = false;
    const energyColumns = ["speed_kmh", "speed_age_ms", "engine_rpm", "engine_rpm_age_ms", "pack_power_kw",
      "pack_power_age_ms", "fuel_rate_age_ms", "real_soc_pct", "real_soc_age_ms", "module1_temp_c",
      "module1_temp_age_ms", "ambient_temp_c", "ambient_temp_age_ms"];
    const measurementColumns = energyColumns.map(key => [key, columns.get(key)]);
    const markerColumn = columns.get("markers");
    const fuelSourceColumn = columns.get("fuel_rate_source");
    const shiftColumn = columns.get("shift");
    let previousSegment = -1;
    let previousElapsed = -1;
    let firstElapsed;
    let rowCount = 0;

    for (const row of rows) {
      if (row.length === 1 && row[0].trim() === "") continue;
      if (row.length !== header.length || row[columns.get("schema_version")] !== "1") {
        throw new Error("CSVの列数またはスキーマバージョンを確認してください。");
      }
      const segment = numeric(row[columns.get("segment_id")]);
      const elapsed = numeric(row[columns.get("elapsed_sec")]);
      if (!Number.isSafeInteger(segment) || segment < 0 || segment < previousSegment ||
          elapsed === null || elapsed < 0 || elapsed < previousElapsed) {
        throw new Error("CSVの区間または経過時間の順序を確認してください。");
      }
      firstElapsed ??= elapsed;
      segments.add(segment);
      rowCount++;
      const sample = { segment, elapsedMs: Math.round((elapsed - firstElapsed) * 1000) };
      for (const [key, column] of measurementColumns) sample[key] = numeric(row[column] ?? "");
      const markers = row[markerColumn]?.split(/;\s*/).filter(Boolean) ?? [];
      for (const marker of markers) {
        if (marker === "REC_SOURCE|DEMO") recordSource = "demo";
        else if (marker === "REC_SOURCE|REPLAY" && recordSource !== "demo") recordSource = "replay";
        else if (marker === "REC_SOURCE|LIVE" && recordSource === "unknown") recordSource = "live";
      }
      const boundary = markers.some(DriveLogEnergy.isSignalBoundaryMarker);
      sample.shift = DriveLogReader.normalizeShift(row[shiftColumn]);
      energy.add(sample, markers);
      for (const marker of markers) auxiliaryVoltage.mark(marker, sample.elapsedMs, segment);
      if (auxColumn != null) {
        const auxValue = numeric(row[auxColumn]);
        if (auxValue === null) {
          auxGap = true;
        } else {
          if (auxGap || boundary || previousSegment !== segment ||
              Math.round((elapsed - previousElapsed) * 1000) > DriveLogReader.coverageMaxGapMs) auxContinuity++;
          auxGap = boundary;
          auxiliaryVoltage.add(auxSignal, sample.elapsedMs, auxValue, auxContinuity, segment);
        }
      }
      for (const channel of series) {
        const value = numeric(row[channel.column]);
        sample[channel.key] = value;
        if (value === null) {
          channel.gap = true;
          continue;
        }
        if (channel.gap || boundary || previousSegment !== segment ||
            Math.round((elapsed - previousElapsed) * 1000) > DriveLogReader.coverageMaxGapMs) channel.continuity++;
        channel.gap = boundary;
        channel.count++;
        channel.min = channel.min === null ? value : Math.min(channel.min, value);
        channel.max = channel.max === null ? value : Math.max(channel.max, value);
        channel.last = value;
        channel.points.push([sample.elapsedMs, value, channel.continuity, segment]);
      }
      // Keep positions in the file's elapsed_sec coordinate, even when charting from the first row.
      coverage.add({ ...sample, elapsedMs: Math.round(elapsed * 1000) });
      sample.fuel_rate_source = row[fuelSourceColumn];
      efficiency.add(sample, markers);
      evTemperature.add(sample, markers);
      if (temperatureRows) temperatureRows.push({ ...sample, markers });
      previousSegment = segment;
      previousElapsed = elapsed;
    }
    const auxResult = auxiliaryVoltage.finish();
    if (!rowCount || (!series.some(channel => channel.count) && !auxResult.channels.length && !auxResult.sleepEvents.length)) {
      throw new Error("表示できる計測値がCSVにありません。");
    }
    return { kind: "decoded", name: file.name, rowCount, segmentCount: segments.size, recordSource,
      elapsedMs: (previousElapsed - firstElapsed) * 1000, series, energy: energy.finish(), efficiency,
      evTemperature: evTemperature.finish(),
      evTemperatureFor: temperatureRows && (window => DriveLogEnergy.evTemperatureWindow(temperatureRows, window)),
      auxiliaryVoltage: auxResult,
      coverage: coverage.finish() };
  }

  return { read };
})();
