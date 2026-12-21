"use strict";

const DriveLogReader = (() => {
  const FORMULA_PREFIX = /^[=+\-@＝＋－＠\t\r\n]/;
  const coverageMaxGapMs = 2500;
  const maximumClockOffsetChangeMs = 60_000;
  const maxRawLineLength = 1024 ** 2;
  // PHEV 221092 uses the same position codes as Android's ShiftIndication.
  const shiftNames = [null, "P", "R", "N", "D", "B", "B1", "B2", "B3", "B4", "B5", "B0"];
  const shiftSignal = { pattern: /^(?:18DAF1DA04|04)?621092([0-9A-F]{2})(?:[0-9A-F]{2})*$/i };
  const coverageSignals = [
    ["車速", "speed_kmh"],
    ["エンジン回転数", "engine_rpm"],
    ["燃料流量", "fuel_rate_l_h"],
    ["電池電力", "pack_power_kw"],
    ["実SoC", "real_soc_pct"],
    ["メーターSoC", "meter_soc_pct"],
    ["前モーター出力", "front_motor_kw"],
    ["後モーター出力", "rear_motor_kw"],
    ["車速・燃料・電池電力の同時取得", "speed_kmh", "fuel_rate_l_h", "pack_power_kw"],
  ];
  const decodedCsvHeader = [
    "schema_version", "sample_hz", "segment_id", "elapsed_sec", "wall_time_utc", "ts_mono_ms", "profile_id",
    "speed_kmh", "speed_age_ms", "engine_rpm", "engine_rpm_age_ms",
    "fuel_rate_l_h", "fuel_rate_source", "fuel_rate_age_ms", "real_soc_pct", "real_soc_age_ms",
    "meter_soc_pct", "meter_soc_source", "meter_soc_age_ms", "pack_voltage_v", "pack_current_a",
    "pack_power_kw", "pack_power_age_ms", "front_motor_kw", "front_motor_dt_ms", "rear_motor_kw",
    "rear_motor_dt_ms", "gen_torque_nm", "accel_pedal_pct", "coolant_temp_c", "ambient_temp_c",
    "aux_12v_v", "shift", "regen_level", "bat_mode", "drv_mode", "markers", "alt_m", "acc_m",
  ];

  const temperatureCsvHeader = ["module1_temp_c", "module1_temp_age_ms", "ambient_temp_age_ms"];

  function createCoverageReader(columns) {
    const signals = coverageSignals.filter(([, ...keys]) => keys.every(key => columns.has(key)))
      .map(([label, ...keys]) => ({ label, keys, observedMs: 0, rows: 0 }));
    let previous = null;
    let spanMs = 0;
    let gapCount = 0;
    let gapMs = 0;
    let boundaries = 0;
    let longestGap = null;

    function add(row) {
      const sameSegment = previous !== null && previous.segment === row.segment;
      const rawDelta = previous !== null ? row.elapsedMs - previous.elapsedMs : 0;
      const knownLongGap = !sameSegment && previous !== null && (row.knownGapBefore || rawDelta > 300000);
      const delta = (sameSegment || knownLongGap) ? rawDelta : 0;
      if (previous && !sameSegment) boundaries++;
      if (delta > 0) spanMs += delta;
      if (delta > coverageMaxGapMs) {
        gapCount++;
        gapMs += delta;
        if (delta > (longestGap?.durationMs ?? 0)) {
          longestGap = { startMs: previous.elapsedMs, endMs: row.elapsedMs, durationMs: delta };
        }
      }
      for (const signal of signals) {
        if (!signal.keys.every(key => Number.isFinite(row[key]))) continue;
        signal.rows++;
        if (sameSegment && delta > 0 && delta <= coverageMaxGapMs && signal.keys.every(key => Number.isFinite(previous[key]))) {
          signal.observedMs += delta;
        }
      }
      previous = row;
    }

    function finish() {
      return {
        spanMs, gapCount, gapMs, boundaries, longestGap, maxGapMs: coverageMaxGapMs,
        signals: signals.map(({ label, rows, observedMs }) => ({ label, rows, observedMs })),
      };
    }

    return { add, finish };
  }

  const rawSignals = [
    { key: "speed_kmh", ecu: "OBD_STD", command: "010D", header: "410D", bytes: 1, label: "車速", unit: "km/h", divide: 1, freshnessMs: 2500, decimals: 1, chart: true },
    { key: "engine_rpm", ecu: "OBD_STD", command: "010C", header: "410C", bytes: 2, label: "エンジン回転数", unit: "rpm", divide: 4, freshnessMs: 2500, decimals: 0, chart: true },
    { key: "real_soc_pct", ecu: "BMU", command: "22010B", header: "62010B", bytes: 4, label: "実SoC", unit: "%", divide: 1e7, maximum: 100, freshnessMs: 10000, decimals: 2, chart: true },
    { key: "pack_voltage_v", ecu: "BMU", command: "220106", header: "620106", bytes: 2, label: "パック電圧", unit: "V", divide: 10, minimum: 100, maximum: 500, freshnessMs: 2500, decimals: 1, chart: false },
    { key: "pack_current_a", ecu: "BMU", command: "220102", header: "620102", bytes: 4, label: "パック電流", unit: "A", divide: 1000, signed: true, minimum: -400, maximum: 400, freshnessMs: 2500, decimals: 2, chart: false },
    { key: "fuel_rate_l_h", ecu: "OBD_STD", command: "015E", header: "415E", bytes: 2, label: "燃料流量", unit: "L/h", divide: 20, maximum: 100, freshnessMs: 2500, decimals: 2, chart: false },
    { key: "accel_pedal_pct", ecu: "OBD_STD", command: "015A", header: "415A", bytes: 1, label: "アクセル開度", unit: "%", scale: 100, divide: 255, maximum: 100, freshnessMs: 2500, decimals: 1, chart: false },
    { key: "coolant_temp_c", ecu: "OBD_STD", command: "0105", header: "4105", bytes: 1, label: "冷却水温", unit: "°C", offset: -40, divide: 1, minimum: -40, maximum: 160, freshnessMs: 30000, decimals: 1, chart: false },
    { key: "ambient_temp_c", ecu: "OBD_STD", command: "0146", header: "4146", bytes: 1, label: "外気温", unit: "°C", offset: -40, divide: 1, minimum: -40, maximum: 85, freshnessMs: 30000, decimals: 1, chart: false },
    { key: "module1_temp_c", ecu: "PHEV", command: "220129", header: "620129", bytes: 2, label: "電池モジュール1温度", unit: "°C", divide: 10, signed: true, minimum: -40, maximum: 100, decimals: 1, chart: false, canId: "18DAF1DA" },
    { key: "ac_request", ecu: "DISC_98", command: "22020F", header: "62020F", bytes: 1, maximum: 1, canId: "18DAF198", compressorTest: true },
    { key: "compressor_status", ecu: "DISC_98", command: "22021E", header: "62021E", bytes: 1, maximum: 5, canId: "18DAF198", compressorTest: true },
    { key: "compressor_rpm", ecu: "DISC_98", command: "220217", header: "620217", bytes: 2, canId: "18DAF198", compressorTest: true },
    { key: "compressor_w", ecu: "DISC_98", command: "220219", header: "620219", bytes: 1, scale: 40, canId: "18DAF198", compressorTest: true },
    { key: "bmu_12v", ecu: "BMU", command: "220107", header: "620107", bytes: 2, divide: 1000, minimum: 5.001, maximum: 18, canId: "18DAF1DB", auxiliaryVoltage: "補機電圧（BMU）" },
    { key: "control_module_12v", ecu: "OBD_STD", command: "0142", header: "4142", bytes: 2, divide: 1000, minimum: 5.001, maximum: 18, auxiliaryVoltage: "制御モジュール電圧（OBD）" },
    { key: "dcdc_output_v", ecu: "MCU_R", command: "220119", header: "620119", bytes: 2, divide: 50, minimum: 6, maximum: 18, canId: "18DAF1DD", seatTest: true, auxiliaryVoltage: "DC/DC出力電圧" },
    { key: "dcdc_output_a", ecu: "MCU_R", command: "22011A", header: "62011A", bytes: 2, scale: 31, divide: 100, maximum: 300, canId: "18DAF1DD", seatTest: true },
  ].map(signal => {
    const length = (signal.header.length / 2 + signal.bytes).toString(16).padStart(2, "0");
    const canId = signal.canId ?? "[0-9A-F]{3}|[0-9A-F]{8}";
    return {
      ...signal,
      pattern: new RegExp(
        `^(?:(?:${canId})?${length})?${signal.header}([0-9A-F]{${signal.bytes * 2}})(?:[0-9A-F]{2})*$`, "i"
      ),
    };
  });

  function readCases(document, file) {
    if (!document || document.schemaVersion !== 1 || !Array.isArray(document.cases) || !document.cases.length) {
      throw new Error("PHEV Monitorのケース比較JSON（バージョン1）を選んでください。");
    }
    return document.cases.map(entry => {
      if (typeof entry?.case?.name !== "string" || !entry.totals ||
          !Number.isFinite(entry.totals.distanceKm) || !Array.isArray(entry.segments) ||
          entry.segments.some(segment => !Number.isFinite(segment?.distanceKm)) ||
          [entry.profiles, entry.routes].some(values =>
            values != null && (!Array.isArray(values) || values.some(value => typeof value !== "string"))) ||
          (entry.totals.distanceSections != null &&
            (!Array.isArray(entry.totals.distanceSections) ||
              entry.totals.distanceSections.some(section => !Number.isFinite(section?.distanceKm))))) {
        throw new Error("ケースの集計または区間が読み込めません。");
      }
      return {
        kind: "case", file, name: entry.case.name || file, entry,
        generationKwhPerL: document.generationKwhPerL, exportedAtUtc: document.exportedAtUtc,
      };
    });
  }

  function caseAuxiliaryReading(total, key) {
    const sample = total.auxiliaryEnergy?.[key];
    if (!Number.isFinite(sample?.kwh) || sample.kwh < 0 ||
        !Number.isFinite(sample.observedSec) || sample.observedSec <= 0 ||
        !Number.isFinite(total.durationSec) || total.durationSec <= 0 ||
        sample.observedSec > total.durationSec + 0.001) return null;
    return sample;
  }

  // Android EcoCaseExport CSV v1 uses metric units and appends the optional auxiliary readings.
  const caseCsvHeader = [
    "schema_version", "exported_at_utc", "side", "case_id", "case_name", "source", "started_at_utc",
    "routes", "vehicle_profiles", "tires", "weather", "road", "climate", "case_note",
    "segment_count", "missing_segment_count", "elapsed_sec", "recorded_sec", "between_segments_sec",
    "distance_km", "energy_distance_km", "average_moving_kmh", "observed_energy_sec", "energy_coverage_pct",
    "fuel_l", "battery_gain_kwh", "fuel_km_per_l", "ev_km_per_kwh", "overall_km_per_l_est", "generation_kwh_per_l",
    "ev_distance_km", "ev_discharge_kwh", "regeneration_kwh_est", "coasting_distance_km",
    "climate_aux_kwh_est", "observed_climate_sec", "ambient_min_c", "ambient_max_c",
    "start_meter_soc_pct", "start_meter_soc_estimated", "end_meter_soc_pct", "end_meter_soc_estimated", "external_charge_seen",
    ...Array.from({ length: 6 }, (_, i) => `b${i}_distance_km`),
    "route_direction", "charged_between_segments",
    "compressor_energy_kwh", "compressor_observed_sec", "dcdc_output_energy_kwh", "dcdc_observed_sec",
  ];

  function toCaseCsv(items) {
    const list = values => Array.isArray(values) ? values.join(" / ") : "";
    const rows = items.map(({ entry, generationKwhPerL, exportedAtUtc }, index) => {
      const { totals, segments } = entry;
      const setup = entry.case;
      const uncertainTime = [totals, ...segments].some(record => record.recordedTimeUncertain === true);
      const started = new Date(uncertainTime ? NaN : totals.startedAtMs ?? NaN);
      const charged = segments.slice(1).map((after, i) => {
        const value = setup.breakCharging?.[`${segments[i].id}/${after.id}`];
        return typeof value === "boolean" ? String(value) : "unknown";
      });
      const compressor = caseAuxiliaryReading(totals, "compressor");
      const dcDcOutput = caseAuxiliaryReading(totals, "dcDcOutput");
      const values = [
        1, exportedAtUtc, String.fromCharCode(65 + index), setup.id, setup.name,
        typeof setup.demo === "boolean" ? (setup.demo ? "demo" : "vehicle") : null,
        Number.isFinite(started.getTime()) ? started.toISOString() : null,
        list(entry.routes), list(entry.profiles), list(entry.tires), setup.weather, setup.road, setup.climate, setup.note,
        segments.length, entry.missingSegmentCount, uncertainTime ? null : entry.elapsedSec,
        totals.durationSec, uncertainTime ? null : entry.breakSec,
        totals.distanceKm, totals.energyDistanceKm, entry.averageMovingKmh, totals.observedEnergySec, entry.energyCoveragePct,
        totals.fuelL, totals.batteryGainKwh, entry.fuelKmPerL, entry.evKmPerKwh, entry.overallKmPerL, generationKwhPerL,
        totals.evEnergy?.distanceKm, totals.evEnergy?.dischargeKwh, totals.regenerationKwh, entry.coastingDistanceKm,
        totals.climateAuxKwh, totals.observedClimateSec, entry.ambientMinC, entry.ambientMaxC,
        totals.startSoc?.pct, totals.startSoc?.estimated, totals.endSoc?.pct, totals.endSoc?.estimated, totals.externalChargeSeen,
        ...Array.from({ length: 6 }, (_, i) => totals.regenLevelKm?.[i]),
        totals.routeDirection, list(charged),
        compressor?.kwh, compressor?.observedSec, dcDcOutput?.kwh, dcDcOutput?.observedSec,
      ];
      return values.map(value => {
        if (typeof value === "string") return csvTextCell(value);
        return Number.isFinite(value) || typeof value === "boolean" ? String(value) : "";
      }).join(",");
    });
    return ["\uFEFF" + caseCsvHeader.join(","), ...rows, ""].join("\r\n");
  }

  function series() {
    return { count: 0, min: null, max: null, last: null, points: [], intervalMs: 1000, bucket: -1 };
  }

  function readSignal(response, signal) {
    for (const line of response.toUpperCase().split(/[\r\n]+/)) {
      const payload = signal.pattern.exec(line.replace(/\s+/g, "").replace(/>$/, ""));
      if (!payload) continue;
      let raw = Number.parseInt(payload[1], 16);
      if (signal.signed) {
        const sign = 2 ** (signal.bytes * 8 - 1);
        if (raw >= sign) raw -= 2 * sign;
      }
      const value = (raw * (signal.scale ?? 1)) / (signal.divide ?? 1) + (signal.offset ?? 0);
      if (!Number.isFinite(value)) continue;
      if (signal.minimum != null && value < signal.minimum) continue;
      if (signal.maximum != null && value > signal.maximum) continue;
      return value;
    }
    return null;
  }

  const knownSleepReasons = new Set([
    "PARKED_LOW_12V",
    "PARKED_DRIVE_SILENCE",
    "PARKED_TIMEOUT",
    "ECU_SILENCE",
  ]);

  function createAuxiliaryVoltageReader(signalList = rawSignals.filter(signal => signal.auxiliaryVoltage)) {
    const channels = signalList.map(signal => ({ ...series(), signal }));
    const sleepEvents = [];
    let pendingSleep = null;

    function mark(marker, elapsedMs, segment) {
      const reasonPrefix = "OBD_SLEEP_REASON|";
      let reason = null;
      if (marker.startsWith(reasonPrefix)) {
        const candidate = marker.slice(reasonPrefix.length);
        if (!knownSleepReasons.has(candidate)) {
          if (pendingSleep?.segment === segment && elapsedMs - pendingSleep.elapsedMs <= coverageMaxGapMs) {
            pendingSleep.markers.add(marker);
          }
          return;
        }
        reason = candidate;
      } else if (marker !== "OBD_LINK|SLEEP" && marker !== "TRIP_END|OBD_SLEEP") {
        if (/^(REC_PROFILE\||OBD_LINK\|)/.test(marker)) pendingSleep = null;
        return;
      }
      if (pendingSleep?.segment === segment && elapsedMs - pendingSleep.elapsedMs <= coverageMaxGapMs &&
          !pendingSleep.markers.has(marker) && (reason === null || pendingSleep.reason === null)) {
        pendingSleep.reason ??= reason;
        pendingSleep.markers.add(marker);
        return;
      }
      pendingSleep = { elapsedMs, segment, reason, markers: new Set([marker]) };
      sleepEvents.push(pendingSleep);
    }

    function add(signal, elapsedMs, value, continuity, segment) {
      const channel = channels.find(channel => channel.signal === signal);
      if (channel.min === null || value < channel.min) channel.minAtMs = elapsedMs;
      addPoint(channel, elapsedMs, value, continuity, segment);
    }

    return {
      add, mark,
      finish: () => ({
        channels: channels.filter(channel => channel.count),
        sleepEvents: sleepEvents.map(({ elapsedMs, reason }) => ({ elapsedMs, reason })),
      }),
    };
  }

  function normalizeShift(cell) {
    if (typeof cell !== "string") return null;
    const shift = cell.trim().toUpperCase();
    return shiftNames.includes(shift) ? shift : null;
  }

  function addPoint(target, ms, value, continuity, segment) {
    target.count += 1;
    target.min = target.min === null ? value : Math.min(target.min, value);
    target.max = target.max === null ? value : Math.max(target.max, value);
    target.last = value;
    let bucket = Math.floor(ms / target.intervalMs);
    if (bucket < target.bucket) return;
    if (bucket === target.bucket && target.points.at(-1)?.[2] === continuity) {
      target.points[target.points.length - 1] = [ms, value, continuity, segment];
      return;
    }
    target.points.push([ms, value, continuity, segment]);
    if (target.points.length > 3600) {
      target.intervalMs *= 2;
      target.points = target.points.filter((point, index) =>
        index === target.points.length - 1 ||
        point[2] !== target.points[index + 1][2] ||
        Math.floor(point[0] / target.intervalMs) !== Math.floor(target.points[index + 1][0] / target.intervalMs)
      );
      bucket = Math.floor(ms / target.intervalMs);
    }
    target.bucket = bucket;
  }

  function freshSample(latest, key, nowMs, segment, maxAgeMs) {
    const sample = latest.get(key);
    if (!sample || sample.segment !== segment) return null;
    const ageMs = nowMs - sample.elapsedMs;
    if (ageMs < 0 || ageMs > maxAgeMs) return null;
    return { value: sample.value, ageMs: Math.round(ageMs), elapsedMs: sample.elapsedMs };
  }

  function buildDecodedSnapshot(latest, nowMs, segment) {
    const speed = freshSample(latest, "speed_kmh", nowMs, segment, 2500);
    const rpm = freshSample(latest, "engine_rpm", nowMs, segment, 2500);
    const fuel = freshSample(latest, "fuel_rate_l_h", nowMs, segment, 2500);
    const realSoc = freshSample(latest, "real_soc_pct", nowMs, segment, 10000);
    const packV = freshSample(latest, "pack_voltage_v", nowMs, segment, 2500);
    const packI = freshSample(latest, "pack_current_a", nowMs, segment, 2500);
    const packPower = freshSample(latest, "pack_power_kw", nowMs, segment, 2500);
    const accel = freshSample(latest, "accel_pedal_pct", nowMs, segment, 2500);
    const coolant = freshSample(latest, "coolant_temp_c", nowMs, segment, 30000);
    const ambient = freshSample(latest, "ambient_temp_c", nowMs, segment, 30000);
    const moduleTemperature = freshSample(latest, "module1_temp_c", nowMs, segment, 30000);
    const shift = freshSample(latest, "shift", nowMs, segment, coverageMaxGapMs);

    return {
      speed_kmh: speed?.value ?? null,
      speed_age_ms: speed?.ageMs ?? null,
      engine_rpm: rpm?.value ?? null,
      engine_rpm_age_ms: rpm?.ageMs ?? null,
      fuel_rate_l_h: fuel?.value ?? null,
      fuel_rate_source: fuel ? "DIRECT" : null,
      fuel_rate_age_ms: fuel?.ageMs ?? null,
      real_soc_pct: realSoc?.value ?? null,
      real_soc_age_ms: realSoc?.ageMs ?? null,
      pack_voltage_v: packV?.value ?? null,
      pack_current_a: packI?.value ?? null,
      pack_power_kw: packPower?.value ?? null,
      pack_power_age_ms: packPower?.ageMs ?? null,
      accel_pedal_pct: accel?.value ?? null,
      coolant_temp_c: coolant?.value ?? null,
      ambient_temp_c: ambient?.value ?? null,
      ambient_temp_age_ms: ambient?.ageMs ?? null,
      module1_temp_c: moduleTemperature?.value ?? null,
      module1_temp_age_ms: moduleTemperature?.ageMs ?? null,
      shift: shift?.value ?? null,
    };
  }

  function observePackPower(latest, elapsedMs, segment) {
    const voltage = freshSample(latest, "pack_voltage_v", elapsedMs, segment, coverageMaxGapMs);
    const current = freshSample(latest, "pack_current_a", elapsedMs, segment, coverageMaxGapMs);
    if (voltage && voltage.value > 100 && current && Math.abs(voltage.elapsedMs - current.elapsedMs) <= 1000) {
      const kw = -(voltage.value * current.value) / 1000;
      latest.set("pack_power_kw", {
        value: kw, currentA: current.value, elapsedMs: Math.min(voltage.elapsedMs, current.elapsedMs), segment,
      });
      return kw;
    }
    const prior = latest.get("pack_power_kw");
    if (prior && ((voltage && voltage.value <= 100) || prior.currentA !== current?.value ||
        elapsedMs - prior.elapsedMs > coverageMaxGapMs)) {
      latest.delete("pack_power_kw");
    }
    return null;
  }

  async function readRaw(file) {
    const signalStats = rawSignals.filter(signal => !signal.compressorTest && !signal.seatTest && !signal.auxiliaryVoltage)
      .map(signal => ({ ...series(), signal }));
    const auxiliaryVoltage = createAuxiliaryVoltageReader();
    const auxiliarySignals = rawSignals.filter(signal => signal.compressorTest || signal.seatTest || signal.auxiliaryVoltage);
    const compressorTests = DriveLogEnergy.createCompressorTests();
    const seatTests = DriveLogEnergy.createSeatTests();
    const packPowerStat = {
      ...series(),
      signal: { key: "pack_power_kw", label: "電池電力 (+放電/−充電)", unit: "kW", chart: true, decimals: 2 },
    };
    const outcomes = new Map();
    const lowSoc = [];
    const engineStarts = [];
    const battery = DriveLogBattery.createDcirSummary();
    const clockAnchors = [];
    const changedClockSegments = new Set();
    let maxObservedWallMs = null;
    let maxObservedWallSegment = null;
    const latest = new Map();
    const bucketMap = new Map();
    let elapsedMs = 0;
    let lastMono = null;
    let segment = 0;
    let chartSegment = 0;
    let frames = 0;
    let incomplete = 0;
    let tripEnds = 0;
    let hasBatteryProfileMarker = false;
    let recordSource = "unknown";
    const configuredProfiles = new Set();
    let unknownConfiguredProfile = false;
    let packLinkAvailable = true;
    let packBoundaryMono = null;
    let packBoundaryCount = 0;

    function addLine(line) {
      if (line.length > maxRawLineLength) {
        incomplete += 1;
        return;
      }
      if (!line.trim()) return;
      let row;
      try { row = JSON.parse(line); }
      catch { incomplete += 1; return; }
      if (!Number.isFinite(row?.ts_wall) || !Number.isFinite(row.ts_mono) ||
          typeof row.st !== "string" || !row.st.trim() || typeof row.ecu !== "string" || typeof row.tx !== "string" ||
          typeof row.rx !== "string") {
        incomplete += 1;
        return;
      }
      const isMarker = row.st === "MARKER";
      if (!isMarker && (!row.ecu.trim() || !row.tx.trim())) {
        incomplete += 1;
        return;
      }
      // Use one clock for frames and markers so a CSV can be read in the order it was written.
      const isLeadingSourceZero = lastMono === null && isMarker && row.ts_mono === 0 &&
        (row.marker || row.rx || "").trim().startsWith("REC_SOURCE|");
      const delta = (lastMono === null || isLeadingSourceZero) ? 0 : row.ts_mono - lastMono;
      const monoRewind = delta < -5000;
      const longGap = delta > 300000;
      const segmentBreak = monoRewind || longGap;
      if (segmentBreak || delta > coverageMaxGapMs) chartSegment++;
      if (segmentBreak || delta > 5000) battery.reset();
      if (segmentBreak) {
        segment += 1;
        if (longGap) elapsedMs += delta;
        lastMono = row.ts_mono;
        latest.clear();
        packLinkAvailable = true;
        packBoundaryMono = null;
        compressorTests.reset();
        seatTests.reset();
      } else if (isLeadingSourceZero) {
        // Leading provenance marker with synthetic ts_mono=0 must not anchor elapsedMs.
      } else if (delta >= 0) {
        if (delta > 5000) latest.clear();
        elapsedMs += delta;
        lastMono = row.ts_mono;
      }
      if ((delta >= 0 || segmentBreak) && Number.isSafeInteger(row.ts_wall) &&
          row.ts_wall > 0 && row.ts_wall <= 8.64e15) {
        if (maxObservedWallMs !== null && row.ts_wall < maxObservedWallMs - maximumClockOffsetChangeMs) {
          changedClockSegments.add(segment);
          if (maxObservedWallSegment !== null) changedClockSegments.add(maxObservedWallSegment);
        } else if (maxObservedWallMs === null || row.ts_wall > maxObservedWallMs) {
          maxObservedWallMs = row.ts_wall;
          maxObservedWallSegment = segment;
        }
        const offsetMs = row.ts_wall - elapsedMs;
        const anchor = clockAnchors[segment];
        if (!anchor) {
          clockAnchors[segment] = { offsetMs, firstDatedElapsedMs: elapsedMs };
        } else if (Math.abs(anchor.offsetMs - offsetMs) > maximumClockOffsetChangeMs) {
          changedClockSegments.add(segment);
        }
      }
      if (isMarker) {
        if (typeof row.marker === "string" && /^TRIP_END(?:\|(?:MANUAL|ANDROID_SHUTDOWN|ECU_SILENCE|OBD_SLEEP))?$/.test(row.marker)) {
          tripEnds += 1;
        }
        if (typeof row.marker === "string") {
          if (row.marker === "REC_SOURCE|DEMO") {
            recordSource = "demo";
          } else if (row.marker === "REC_SOURCE|REPLAY" && recordSource !== "demo") {
            recordSource = "replay";
          } else if (row.marker === "REC_SOURCE|LIVE" && recordSource === "unknown") {
            recordSource = "live";
          }
          if (row.marker.startsWith("REC_PROFILE|")) {
            hasBatteryProfileMarker = true;
            if (delta >= 0 || segmentBreak) {
              const profile = row.marker.split("|", 2)[1];
              if (DriveLogBattery.supportedProfiles.includes(profile)) configuredProfiles.add(profile);
              else unknownConfiguredProfile = true;
            }
          }
          if (delta >= 0 || segmentBreak) {
            if (/^(REC_PROFILE\||OBD_LINK\||TRIP_END(?:\||$))/.test(row.marker)) {
              latest.delete("pack_voltage_v");
              latest.delete("pack_current_a");
              for (const key of ["pack_power_kw", "shift", "real_soc_pct", "ambient_temp_c", "module1_temp_c"]) {
                latest.delete(key);
              }
              packBoundaryMono = row.ts_mono;
              packBoundaryCount++;
              if (row.marker.startsWith("OBD_LINK|")) packLinkAvailable = row.marker === "OBD_LINK|POLLING";
            }
            battery.profileMarker(row.marker);
            compressorTests.mark(row.marker, elapsedMs, segment);
            seatTests.mark(row.marker, elapsedMs, segment);
            auxiliaryVoltage.mark(row.marker, elapsedMs, segment);
          }
          const low = /^LOW_EV_SOC\|R=([\d.]+)\|M=([\d.]+)\|SRC=(DIRECT|EST)\|EV=([\d.]+)\|RPM=(\d+|NA)$/.exec(row.marker);
          if (low) {
            lowSoc.push({
              elapsedMs, segment, real: +low[1], meter: +low[2],
              source: low[3], range: +low[4], rpm: low[5] === "NA" ? null : +low[5],
            });
          }
          const eng = /^ENGINE_START\|RPM=(\d+)\|OBS=(\d+)\|F=([A-Z_,]+)$/.exec(row.marker);
          if (eng) {
            engineStarts.push({
              elapsedMs, segment, rpm: +eng[1],
              observedCount: +eng[2], factors: eng[3].split(",").filter(Boolean),
            });
          }
        }
      } else {
        frames += 1;
        outcomes.set(row.st, (outcomes.get(row.st) || 0) + 1);
      }
      if (row.st === "OK") {
        const command = row.tx.replace(/\s+/g, "").toUpperCase();
        const ecu = row.ecu.toUpperCase();
        const followsCaptureBoundary = packLinkAvailable && (delta >= 0 || segmentBreak) &&
          (packBoundaryMono === null || row.ts_mono >= packBoundaryMono);
        if (ecu === "PHEV" && command === "221092" && followsCaptureBoundary) {
          const code = readSignal(row.rx, shiftSignal);
          if (code !== null) {
            const position = shiftNames[code];
            if (position) latest.set("shift", { value: position, elapsedMs, segment });
            else latest.delete("shift");
          }
        }
        const group = signalStats.find(({signal}) => signal.ecu === ecu && signal.command === command);
        if (group) {
          const value = readSignal(row.rx, group.signal);
          const key = group.signal.key;
          const isPackComponent = key === "pack_voltage_v" || key === "pack_current_a";
          const chargeContext = key === "real_soc_pct" || key === "ambient_temp_c" || key === "module1_temp_c";
          if (value !== null && (!(isPackComponent || chargeContext) || followsCaptureBoundary)) {
            addPoint(group, elapsedMs, value, chartSegment, segment);
            latest.set(group.signal.key, { value, elapsedMs, segment });
            if (delta >= 0 || segmentBreak) battery.add(group.signal.key, value, elapsedMs, segment, row.ts_wall);
            if (isPackComponent) {
              const kw = observePackPower(latest, elapsedMs, segment);
              if (kw !== null) addPoint(packPowerStat, elapsedMs, kw, chartSegment + packBoundaryCount, segment);
            }
          }
        } else if (delta >= 0 || segmentBreak) {
          const signal = auxiliarySignals.find(candidate => candidate.ecu === ecu && candidate.command === command);
          if (signal) {
            const value = readSignal(row.rx, signal);
            if (value !== null) {
              if (signal.auxiliaryVoltage && followsCaptureBoundary) {
                auxiliaryVoltage.add(signal, elapsedMs, value, segment + packBoundaryCount, segment);
              }
              if (signal.seatTest || signal.compressorTest) {
                const tests = signal.seatTest ? seatTests : compressorTests;
                tests.add(signal.key, value, elapsedMs, segment);
              }
            }
          }
        }
      }

      const secondIdx = Math.floor(elapsedMs / 1000);
      const bucketKey = `${segment}:${secondIdx}`;
      const existing = bucketMap.get(bucketKey);
      const prevMarkers = existing?.markers ?? [];
      if (isMarker) {
        if (typeof row.marker === "string" && row.marker.trim()) prevMarkers.push(row.marker.trim());
        if (existing) return;
      }
      bucketMap.set(bucketKey, {
        segment,
        elapsedMs,
        monoMs: row.ts_mono,
        ...(isMarker ? {} : buildDecodedSnapshot(latest, elapsedMs, segment)),
        markers: prevMarkers,
      });
    }

    const reader = file.stream().getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let skippingOversized = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const decoded = decoder.decode(value, { stream: true });
        if (skippingOversized) {
          const newline = decoded.indexOf("\n");
          if (newline < 0) continue;
          incomplete += 1;
          skippingOversized = false;
          const lines = decoded.slice(newline + 1).split("\n");
          pending = lines.pop();
          for (const line of lines) addLine(line);
          if (pending.length > maxRawLineLength) {
            pending = "";
            skippingOversized = true;
          }
          continue;
        }
        const lines = (pending + decoded).split("\n");
        pending = lines.pop();
        for (const line of lines) addLine(line);
        if (pending.length > maxRawLineLength) {
          pending = "";
          skippingOversized = true;
        }
      }
      if (skippingOversized) {
        incomplete += 1;
      } else {
        addLine(pending + decoder.decode());
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (!frames) throw new Error("通常RECの有効なOBDフレームが見つかりません。");
    const hasUsableClock = segment => !changedClockSegments.has(segment);
    function displayTime(offset, clockSegment) {
      const anchor = clockAnchors[clockSegment];
      return anchor && hasUsableClock(clockSegment) && offset >= anchor.firstDatedElapsedMs
        ? anchor.offsetMs + offset : null;
    }
    const decodedRows = [...bucketMap.values()].map(bucket => ({
      ...bucket,
      wallMs: displayTime(bucket.elapsedMs, bucket.segment),
    }));
    const energy = DriveLogEnergy.createReader();
    const efficiency = DriveLogEnergy.createIntervalReader();
    const evTemperature = DriveLogEnergy.createEvTemperatureReader();
    const coverage = createCoverageReader(new Set(signalStats.map(({ signal }) => signal.key).concat("pack_power_kw")));
    for (const row of decodedRows) {
      energy.add(row, row.markers);
      efficiency.add(row, row.markers);
      evTemperature.add(row, row.markers);
      coverage.add(row);
    }
    const allStats = [
      signalStats[0],
      signalStats[1],
      signalStats[2],
      packPowerStat,
      ...signalStats.slice(3),
    ];
    return {
      kind: "raw", file: file.name, name: file.name, start: displayTime(0, 0), elapsedMs,
      clockChanged: changedClockSegments.size > 0,
      frames, incomplete, tripEnds, outcomes, signalStats: allStats,
      lowSoc: lowSoc.map(sample => ({ ...sample, time: displayTime(sample.elapsedMs, sample.segment) })),
      engineStarts: engineStarts.map(sample => ({ ...sample, time: displayTime(sample.elapsedMs, sample.segment) })),
      hasBatteryProfileMarker,
      recordSource,
      configuredProfiles: [...configuredProfiles],
      unknownConfiguredProfile,
      batteryDcir: battery.summaries(hasUsableClock),
      batteryDcirDaily: battery.daily(hasUsableClock),
      decodedRows,
      energy: energy.finish(),
      evTemperature: evTemperature.finish(),
      evTemperatureFor: window => DriveLogEnergy.evTemperatureWindow(decodedRows, window),
      efficiency,
      compressorTests: compressorTests.results(),
      seatTests: seatTests.results(),
      auxiliaryVoltage: auxiliaryVoltage.finish(),
      coverage: coverage.finish(),
    };
  }

  function csvTextCell(text) {
    if (!text) return "";
    const str = String(text);
    const trimmed = str.trimStart();
    const needsPrefix = FORMULA_PREFIX.test(str) || FORMULA_PREFIX.test(trimmed);
    const safe = needsPrefix ? `'${str}` : str;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, "\"\"")}"` : safe;
  }

  function csvNumCell(value, decimals) {
    if (!Number.isFinite(value)) return "";
    return value.toFixed(decimals);
  }

  function toDecodedCsv(rawItem, { includeRecordDetails = false, includeTemperatureContext = false } = {}) {
    if (!rawItem || rawItem.kind !== "raw" || !Array.isArray(rawItem.decodedRows)) {
      throw new Error("1HzデコードCSVの出力対象となる通常RECが見つかりません。");
    }
    const keepDetails = includeRecordDetails && !includeTemperatureContext;
    const header = includeTemperatureContext ? decodedCsvHeader.concat(temperatureCsvHeader) : decodedCsvHeader;
    const lines = [header.join(",")];
    for (const r of rawItem.decodedRows) {
      const wall = keepDetails && Number.isFinite(r.wallMs) ? new Date(r.wallMs) : null;
      const wallUtc = Number.isFinite(wall?.getTime()) ? wall.toISOString() : "";
      const shift = normalizeShift(r.shift);
      const markers = keepDetails ? r.markers : r.markers.map(marker => {
        if (DriveLogEnergy.isDecodedAnalysisMarker(marker)) return marker;
        return DriveLogEnergy.isSignalBoundaryMarker(marker) ? DriveLogEnergy.publicCaptureBoundary : null;
      }).filter(Boolean);
      const decoded = {
        schema_version: "1",
        sample_hz: "1",
        segment_id: String(r.segment),
        elapsed_sec: (r.elapsedMs / 1000).toFixed(3),
        wall_time_utc: wallUtc,
        ts_mono_ms: keepDetails ? csvNumCell(r.monoMs, 0) : "",
        speed_kmh: csvNumCell(r.speed_kmh, 1),
        speed_age_ms: csvNumCell(r.speed_age_ms, 0),
        engine_rpm: csvNumCell(r.engine_rpm, 0),
        engine_rpm_age_ms: csvNumCell(r.engine_rpm_age_ms, 0),
        fuel_rate_l_h: csvNumCell(r.fuel_rate_l_h, 2),
        fuel_rate_source: Number.isFinite(r.fuel_rate_l_h) ? "DIRECT" : "",
        fuel_rate_age_ms: csvNumCell(r.fuel_rate_age_ms, 0),
        real_soc_pct: csvNumCell(r.real_soc_pct, 2),
        real_soc_age_ms: csvNumCell(r.real_soc_age_ms, 0),
        pack_voltage_v: csvNumCell(r.pack_voltage_v, 1),
        pack_current_a: csvNumCell(r.pack_current_a, 2),
        pack_power_kw: csvNumCell(r.pack_power_kw, 2),
        pack_power_age_ms: csvNumCell(r.pack_power_age_ms, 0),
        accel_pedal_pct: csvNumCell(r.accel_pedal_pct, 1),
        coolant_temp_c: csvNumCell(r.coolant_temp_c, 1),
        ambient_temp_c: csvNumCell(r.ambient_temp_c, 1),
        shift: shift ?? "",
        regen_level: /^B([0-5])$/.exec(shift ?? "")?.[1] ?? "",
        markers: csvTextCell(markers.join("; ")),
      };
      if (includeTemperatureContext) {
        decoded.module1_temp_c = csvNumCell(r.module1_temp_c, 1);
        decoded.module1_temp_age_ms = csvNumCell(r.module1_temp_age_ms, 0);
        decoded.ambient_temp_age_ms = csvNumCell(r.ambient_temp_age_ms, 0);
      }
      lines.push(header.map(column => decoded[column] ?? "").join(","));
    }
    return `\uFEFF${lines.join("\r\n")}\r\n`;
  }

  return { readCases, caseAuxiliaryReading, toCaseCsv, readRaw, toDecodedCsv, createCoverageReader, createAuxiliaryVoltageReader, coverageMaxGapMs, normalizeShift };
})();

if (typeof module === "object" && module.exports) {
  const { readCases, caseAuxiliaryReading, toCaseCsv } = DriveLogReader;
  module.exports = { readCases, caseAuxiliaryReading, toCaseCsv };
}
