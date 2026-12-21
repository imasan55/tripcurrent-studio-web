"use strict";

const DriveLogEnergy = (() => {
  const maxGapMs = 2500;
  const maxAgeMs = 2500;
  const chargeSocBandWidthPct = 5;
  const minimumChargeBandRateMs = 60000;
  const outletPattern = /^TEST_METER_(AC|SOCKET|USB_FRONT_1|USB_FRONT_2|USB_REAR_1|USB_REAR_2)_([0-9]{1,4})W$/;
  const tripEndPattern = /^TRIP_END(?:\|(?:MANUAL|ANDROID_SHUTDOWN|ECU_SILENCE|OBD_SLEEP))?$/;
  const obdLinkBoundary = /^OBD_LINK\|(?:IDLE|SCANNING|CONNECTING|GATT_SETUP|ELM_INIT|POLLING|RECOVERING|SLEEP)$/;
  const publicCaptureBoundary = "REC_SIGNAL_BOUNDARY";
  const compressorTestWindowMs = 90_000;
  const compressorKeys = ["ac_request", "compressor_status", "compressor_rpm", "compressor_w"];
  const seatTestWindowMs = 90_000;
  const seatTestPattern = /^TEST_SEAT_(HEAT|VENT)(?:_(PASSENGER))?_([0-3])$/;
  const intervalKeys = ["speed_kmh", "fuel_rate_l_h", "pack_power_kw"];
  const intervalAges = ["speed_age_ms", "fuel_rate_age_ms", "pack_power_age_ms"];
  const intervalLimits = [[0, 255], [0, 100], [-200, 200]];

  function isSignalBoundaryMarker(marker) {
    return marker === publicCaptureBoundary || /^REC_PROFILE\|/.test(marker) || obdLinkBoundary.test(marker) || tripEndPattern.test(marker);
  }

  const sourceMarkerPattern = /^REC_SOURCE\|(?:LIVE|DEMO|REPLAY)$/;

  function isDecodedAnalysisMarker(marker) {
    const outlet = outletPattern.exec(marker);
    return sourceMarkerPattern.test(marker) || tripEndPattern.test(marker) || (outlet !== null && Number(outlet[2]) <= 3000);
  }

  function recent(value, age, limitMs = maxAgeMs) {
    return Number.isFinite(value) && Number.isFinite(age) && age >= 0 && age <= limitMs;
  }

  function createIntervalReader() {
    const segments = new Map();
    let previous = null;

    function add(row, markers = []) {
      const { segment, elapsedMs } = row;
      if (!segments.has(segment)) segments.set(segment, { segment, startMs: elapsedMs, endMs: elapsedMs, spans: [] });
      const section = segments.get(segment);
      section.endMs = elapsedMs;
      const boundary = markers.some(isSignalBoundaryMarker);
      const delta = elapsedMs - previous?.elapsedMs;
      if (previous?.segment === segment && delta > 0 && delta <= maxGapMs && !boundary) {
        const values = intervalKeys.map((key, index) => {
          const value = previous[key];
          const age = previous[intervalAges[index]];
          const [minimum, maximum] = intervalLimits[index];
          if (!recent(value, age) || value < minimum || value > maximum ||
              (key === "fuel_rate_l_h" && previous.fuel_rate_source !== "DIRECT")) return null;
          return [value, Math.min(elapsedMs, previous.elapsedMs + maxAgeMs - age)];
        });
        if (values.some(Boolean)) section.spans.push([previous.elapsedMs, values]);
      }
      previous = boundary ? null : row;
    }

    function bounds() {
      return [...segments.values()].filter(section => section.endMs > section.startMs)
        .map(({ segment, startMs, endMs }) => ({ segment, startMs, endMs }));
    }

    function movementWindows() {
      const windows = [];
      for (const section of segments.values()) {
        let open = null;
        for (const [startMs, values] of section.spans) {
          const speed = values[0];
          if (!speed || speed[0] < 1 || speed[1] <= startMs) continue;
          if (open?.endMs === startMs) {
            open.endMs = speed[1];
          } else {
            open = { segment: section.segment, startMs, endMs: speed[1] };
            windows.push(open);
          }
        }
      }
      return windows.filter(({ startMs, endMs }) => endMs - startMs >= 5000)
        .sort((a, b) => (b.endMs - b.startMs) - (a.endMs - a.startMs))
        .slice(0, 12)
        .sort((a, b) => a.startMs - b.startMs);
    }

    function summarize(segment, startMs, endMs) {
      const section = segments.get(segment);
      if (!section || !Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs ||
          startMs < section.startMs || endMs > section.endMs) return null;
      const observed = [0, 0, 0];
      let distanceKm = 0;
      let fuelL = 0;
      let dischargedKwh = 0;
      let chargedKwh = 0;
      const fuel = { ms: 0, km: 0, amount: 0 };
      const battery = { ms: 0, km: 0, amount: 0 };
      for (const [fromMs, values] of section.spans) {
        if (fromMs >= endMs) break;
        const start = Math.max(fromMs, startMs);
        const [speed, rate, power] = values.map(value => value?.[0] ?? 0);
        const lengths = values.map(value => value ? Math.max(0, Math.min(endMs, value[1]) - start) : 0);
        lengths.forEach((length, index) => { observed[index] += length; });
        const [speedMs, fuelMs, powerMs] = lengths;
        distanceKm += speed * speedMs / 3600000;
        fuelL += rate * fuelMs / 3600000;
        dischargedKwh += Math.max(0, power) * powerMs / 3600000;
        chargedKwh += Math.max(0, -power) * powerMs / 3600000;
        for (const [joint, amount, ms] of [[fuel, rate, fuelMs], [battery, power, powerMs]]) {
          const common = Math.min(speedMs, ms);
          joint.ms += common;
          joint.km += speed * common / 3600000;
          joint.amount += amount * common / 3600000;
        }
      }
      const [speedMs, fuelMs, powerMs] = observed;
      return {
        segment, startMs, endMs, speedMs, fuelMs, powerMs,
        distanceKm: speedMs ? distanceKm : null, fuelL: fuelMs ? fuelL : null,
        dischargedKwh: powerMs ? dischargedKwh : null, chargedKwh: powerMs ? chargedKwh : null,
        fuelJointMs: fuel.ms, fuelJointKm: fuel.ms ? fuel.km : null,
        batteryJointMs: battery.ms, batteryJointKm: battery.ms ? battery.km : null,
        fuelKmPerL: fuel.km > 0 && fuel.amount > 0 ? fuel.km / fuel.amount : null,
        netKmPerKwh: battery.km > 0 && battery.amount > 0 ? battery.km / battery.amount : null,
      };
    }

    return { add, bounds, movementWindows, summarize };
  }

  function intervalCsv(result) {
    const header = "schema_version,segment_id,start_elapsed_sec,end_elapsed_sec,speed_observed_sec,fuel_observed_sec,pack_observed_sec,distance_km,direct_fuel_l,pack_discharged_kwh,pack_charged_kwh,fuel_joint_sec,fuel_joint_km,fuel_km_per_l,pack_joint_sec,pack_joint_km,net_km_per_kwh";
    const seconds = ms => (ms / 1000).toFixed(3);
    const metric = value => Number.isFinite(value) ? value.toFixed(6) : "";
    const { segment, startMs, endMs, speedMs, fuelMs, powerMs, distanceKm, fuelL, dischargedKwh, chargedKwh,
      fuelJointMs, fuelJointKm, fuelKmPerL, batteryJointMs, batteryJointKm, netKmPerKwh } = result;
    const row = [1, segment, seconds(startMs), seconds(endMs), seconds(speedMs), seconds(fuelMs), seconds(powerMs),
      metric(distanceKm), metric(fuelL), metric(dischargedKwh), metric(chargedKwh), seconds(fuelJointMs),
      metric(fuelJointKm), metric(fuelKmPerL), seconds(batteryJointMs), metric(batteryJointKm), metric(netKmPerKwh)];
    return `\ufeff${header}\r\n${row.join(",")}\r\n`;
  }

  const evTemperatureBands = [[null, 0], [0, 10], [10, 20], [20, 30], [30, null]];
  const evReportMinCoverage = 80;

  function createEvTemperatureReader(window = null) {
    const bands = evTemperatureBands.map(([fromC, toC]) => ({ fromC, toC, ms: 0, km: 0, dischargeKwh: 0 }));
    const coverage = { recordedMs: 0, speedMs: 0, movingMs: 0, movingKm: 0,
      engineMs: 0, engineKm: 0, evMs: 0, evKm: 0, jointMs: 0, jointKm: 0 };
    let previous = null;
    let boundaryAt = null;

    function available(row, field, ageField, minimum, maximum, maxAge, start, elapsed) {
      const value = row[field];
      const age = row[ageField];
      if (!recent(value, age, maxAge) || value < minimum || value > maximum ||
          (boundaryAt !== null && row.elapsedMs - age < boundaryAt)) return 0;
      return Math.max(0, Math.min(elapsed, row.elapsedMs + maxAge - age - start));
    }

    function add(row, markers = []) {
      const boundary = markers.some(isSignalBoundaryMarker);
      const before = previous;
      const sameSegment = before?.segment === row.segment;
      if (!sameSegment) boundaryAt = null;
      const span = sameSegment ? row.elapsedMs - before.elapsedMs : 0;
      const start = Math.max(before?.elapsedMs ?? row.elapsedMs, window?.startMs ?? -Infinity);
      const end = Math.min(row.elapsedMs, window?.endMs ?? Infinity);
      const elapsed = sameSegment && (!window || window.segment === row.segment) ? end - start : 0;
      if (elapsed > 0) coverage.recordedMs += elapsed;
      if (elapsed > 0 && span <= maxGapMs && !boundary) {
        const speedMs = available(before, "speed_kmh", "speed_age_ms", 0, 255, maxAgeMs, start, elapsed);
        coverage.speedMs += speedMs;
        if (speedMs > 0 && before.speed_kmh >= 1) {
          const distance = ms => before.speed_kmh * ms / 3_600_000;
          const engineMs = available(before, "engine_rpm", "engine_rpm_age_ms", 0, 16000, maxAgeMs, start, speedMs);
          coverage.movingMs += speedMs;
          coverage.movingKm += distance(speedMs);
          coverage.engineMs += engineMs;
          coverage.engineKm += distance(engineMs);
          if (engineMs > 0 && before.engine_rpm === 0) {
            coverage.evMs += engineMs;
            coverage.evKm += distance(engineMs);
            const temperatureMs = available(before, "ambient_temp_c", "ambient_temp_age_ms", -40, 85, 30_000, start, engineMs);
            const jointMs = available(before, "pack_power_kw", "pack_power_age_ms", -200, 200, maxAgeMs, start, temperatureMs);
            if (jointMs > 0) {
              const band = bands.find(({ toC }) => toC === null || before.ambient_temp_c < toC);
              band.ms += jointMs;
              band.km += distance(jointMs);
              band.dischargeKwh += Math.max(0, before.pack_power_kw) * jointMs / 3_600_000;
              coverage.jointMs += jointMs;
              coverage.jointKm += distance(jointMs);
            }
          }
        }
      }
      if (boundary) boundaryAt = row.elapsedMs;
      previous = row;
    }

    function finish() {
      const percent = (count, total) => total > 0 ? Math.min(100, count / total * 100) : null;
      const rates = {
        speedTimePct: percent(coverage.speedMs, coverage.recordedMs),
        engineTimePct: percent(coverage.engineMs, coverage.movingMs),
        engineDistancePct: percent(coverage.engineKm, coverage.movingKm),
        jointTimePct: percent(coverage.jointMs, coverage.evMs),
        jointDistancePct: percent(coverage.jointKm, coverage.evKm),
      };
      const sufficientCoverage = Object.values(rates).every(value => value !== null && value >= evReportMinCoverage);
      return { ...coverage, ...rates, sufficientCoverage, bands: bands.filter(band => band.ms > 0).map(band => ({
        ...band,
        averageSpeedKmh: band.km * 3_600_000 / band.ms,
        kmPerKwh: sufficientCoverage && band.km >= 1 && band.dischargeKwh >= 0.05 ? band.km / band.dischargeKwh : null,
      })) };
    }

    return { add, finish };
  }

  function evTemperatureWindow(rows, window) {
    const collector = createEvTemperatureReader(window);
    for (const row of rows) {
      collector.add(row, row.markers);
      if (row.elapsedMs > window.endMs) break;
    }
    return collector.finish();
  }

  function evTemperatureCsv(reports) {
    const header = "schema_version,log_slot,temperature_from_c,temperature_below_c,observed_sec,observed_km,gross_discharge_kwh,average_speed_kmh,ev_km_per_kwh,speed_coverage_time_pct,engine_coverage_time_pct,engine_coverage_distance_pct,ev_joint_time_pct,ev_joint_distance_pct";
    const fixed = (value, digits = 6) => Number.isFinite(value) ? value.toFixed(digits) : "";
    const rows = reports.flatMap((report, index) => {
      const coverage = [report.speedTimePct, report.engineTimePct, report.engineDistancePct,
        report.jointTimePct, report.jointDistancePct].map(value => fixed(value, 3));
      return report.bands.map(band => [
        1, index + 1, band.fromC ?? "", band.toC ?? "", fixed(band.ms / 1000, 3), fixed(band.km),
        fixed(band.dischargeKwh), fixed(band.averageSpeedKmh, 3), fixed(band.kmPerKwh), ...coverage,
      ].join(","));
    });
    return "\ufeff" + [header, ...rows].join("\r\n") + "\r\n";
  }

  function batteryInput(row) {
    if (!recent(row.pack_power_kw, row.pack_power_age_ms) || row.pack_power_kw > -0.5 ||
        (row.shift != null && row.shift !== "P")) return null;
    const speedObserved = recent(row.speed_kmh, row.speed_age_ms);
    const rpmObserved = recent(row.engine_rpm, row.engine_rpm_age_ms);
    if ((speedObserved && (row.speed_kmh < 0 || row.speed_kmh > 0.1)) ||
        (rpmObserved && (row.engine_rpm < 0 || row.engine_rpm > 100))) return null;
    return { input: -row.pack_power_kw, speedObserved, rpmObserved };
  }

  function observedTemperature(value, age) {
    return recent(value, age, 30000) && value >= -40 && value <= 100 ? value : null;
  }

  function includeValueInRange(range, value) {
    if (value === null) return range;
    return range ? [Math.min(range[0], value), Math.max(range[1], value)] : [value, value];
  }

  function chargeSocBand(soc) {
    if (soc === null) return null;
    return Math.min(100 - chargeSocBandWidthPct, Math.floor(soc / chargeSocBandWidthPct) * chargeSocBandWidthPct);
  }

  const chargeTemperatureBandWidthC = 5;

  function chargeTemperatureBand(temperature) {
    return temperature === null ? null : Math.floor(temperature / chargeTemperatureBandWidthC) * chargeTemperatureBandWidthC;
  }

  function emptyChargeTotals() {
    return { observedMs: 0, inputKwh: 0, observedSocRange: null, moduleTempRange: null, moduleTempObservedMs: 0 };
  }

  function addChargeTotals(totals, observation) {
    const [low, high] = observation.observedSocRange;
    totals.observedSocRange = includeValueInRange(includeValueInRange(totals.observedSocRange, low), high);
    totals.observedMs += observation.observedMs;
    totals.inputKwh += observation.inputKwh;
    totals.moduleTempObservedMs += observation.moduleTempObservedMs;
    for (const temperature of observation.moduleTempRange ?? []) {
      totals.moduleTempRange = includeValueInRange(totals.moduleTempRange, temperature);
    }
  }

  function addChargeBand(bands, previous, current, gapMs, inputKwh) {
    const fromPct = chargeSocBand(previous.soc);
    if (fromPct === null || fromPct !== chargeSocBand(current.soc)) return;
    const [low, high] = previous.soc <= current.soc ? [previous.soc, current.soc] : [current.soc, previous.soc];
    const hasTemperature = previous.moduleTemp !== null && current.moduleTemp !== null;
    const previousBand = chargeTemperatureBand(previous.moduleTemp);
    const temperatureFromC = previousBand === chargeTemperatureBand(current.moduleTemp) ? previousBand : null;
    const observation = {
      observedMs: gapMs, inputKwh, observedSocRange: [low, high], moduleTempObservedMs: hasTemperature ? gapMs : 0,
      moduleTempRange: hasTemperature ? [previous.moduleTemp, current.moduleTemp] : null,
      temperatureFromC,
    };
    const band = bands.get(fromPct) ?? { fromPct, toPct: fromPct + chargeSocBandWidthPct,
      ...emptyChargeTotals(), observations: new Map() };
    addChargeTotals(band, observation);
    // Keep separate observations for each temperature band, even when SoC stays unchanged.
    const key = `${low}:${high}:${temperatureFromC ?? ""}`;
    const existing = band.observations.get(key);
    if (existing) addChargeTotals(existing, observation);
    else band.observations.set(key, observation);
    bands.set(fromPct, band);
  }

  function coveredChargeRanges(observations) {
    const ranges = [];
    for (const { observedSocRange: [low, high] } of observations) {
      const last = ranges.at(-1);
      if (last && low <= last[1]) last[1] = Math.max(last[1], high);
      else ranges.push([low, high]);
    }
    return ranges;
  }

  function intersectChargeRanges(left, right) {
    const result = [];
    let a = 0;
    let b = 0;
    while (a < left.length && b < right.length) {
      const low = Math.max(left[a][0], right[b][0]);
      const high = Math.min(left[a][1], right[b][1]);
      if (low <= high) result.push([low, high]);
      if (left[a][1] < right[b][1]) a++;
      else b++;
    }
    return result;
  }

  function restrictChargeBand({ fromPct, toPct, observations }, ranges) {
    const matched = restrictObservationsToRanges(observations, ranges);
    const totals = { fromPct, toPct, ...emptyChargeTotals(), observations: matched };
    for (const observation of matched) addChargeTotals(totals, observation);
    return totals;
  }

  function chargeBandMinutesPerKwh(band, shiftConfirmed) {
    return shiftConfirmed && band.observedMs + 1e-6 >= minimumChargeBandRateMs && band.inputKwh > 0 ?
      band.observedMs / 60000 / band.inputKwh : null;
  }

  function observationsByChargeTemperature(observations) {
    const groups = new Map();
    for (const observation of observations) {
      const temperature = observation.temperatureFromC;
      if (!Number.isFinite(temperature)) continue;
      if (!groups.has(temperature)) groups.set(temperature, []);
      groups.get(temperature).push(observation);
    }
    return groups;
  }

  const chargeSubBinWidthPct = 0.1;

  function restrictObservationsToRanges(observations, ranges) {
    const matched = [];
    for (const observation of observations) {
      const [low, high] = observation.observedSocRange;
      const span = high - low;
      for (const [rLow, rHigh] of ranges) {
        if (rHigh < low - 1e-9 || rLow > high + 1e-9) continue;
        if (span <= 1e-9) {
          if (rLow - 1e-9 <= low && high <= rHigh + 1e-9) matched.push(observation);
          continue;
        }
        const clipLow = Math.max(low, rLow);
        const clipHigh = Math.min(high, rHigh);
        const overlap = clipHigh - clipLow;
        if (overlap <= 1e-9) continue;
        const fraction = overlap / span;
        matched.push({
          ...observation,
          observedMs: observation.observedMs * fraction,
          inputKwh: observation.inputKwh * fraction,
          observedSocRange: [clipLow, clipHigh],
        });
      }
    }
    return matched;
  }

  function chargeRateByCommonSocBins(leftObservations, rightObservations, sharedRanges) {
    const bucket = observations => {
      const bins = new Map();
      for (const observation of restrictObservationsToRanges(observations, sharedRanges)) {
        const [low, high] = observation.observedSocRange;
        const span = high - low;
        if (span <= 1e-9) {
          const binKey = Math.floor(low / chargeSubBinWidthPct + 1e-9);
          const entry = bins.get(binKey) ?? { observedMs: 0, inputKwh: 0 };
          entry.observedMs += observation.observedMs;
          entry.inputKwh += observation.inputKwh;
          bins.set(binKey, entry);
          continue;
        }
        const startBin = Math.floor(low / chargeSubBinWidthPct + 1e-9);
        const endBin = Math.floor((high - 1e-9) / chargeSubBinWidthPct + 1e-9);
        for (let binKey = startBin; binKey <= endBin; binKey++) {
          const binLow = binKey * chargeSubBinWidthPct;
          const binHigh = (binKey + 1) * chargeSubBinWidthPct;
          const overlap = Math.max(0, Math.min(high, binHigh) - Math.max(low, binLow));
          if (overlap <= 0) continue;
          const fraction = overlap / span;
          const entry = bins.get(binKey) ?? { observedMs: 0, inputKwh: 0 };
          entry.observedMs += observation.observedMs * fraction;
          entry.inputKwh += observation.inputKwh * fraction;
          bins.set(binKey, entry);
        }
      }
      return bins;
    };
    const leftBins = bucket(leftObservations);
    const rightBins = bucket(rightObservations);
    let weightedMs = 0;
    let leftWeightedKwh = 0;
    let rightWeightedKwh = 0;
    for (const [binKey, left] of leftBins) {
      const right = rightBins.get(binKey);
      if (!right || left.observedMs <= 0 || right.observedMs <= 0 || left.inputKwh <= 0 || right.inputKwh <= 0) continue;
      const weightMs = Math.min(left.observedMs, right.observedMs);
      weightedMs += weightMs;
      leftWeightedKwh += left.inputKwh * (weightMs / left.observedMs);
      rightWeightedKwh += right.inputKwh * (weightMs / right.observedMs);
    }
    if (weightedMs <= 0 || leftWeightedKwh <= 0 || rightWeightedKwh <= 0) return null;
    return {
      baselineRate: weightedMs / 60000 / leftWeightedKwh,
      comparisonRate: weightedMs / 60000 / rightWeightedKwh,
    };
  }

  function compareChargeBands(baseline, comparison, { matchTemperature = false } = {}) {
    const bandsByStart = new Map(comparison.socBands.map(band => [band.fromPct, band]));
    const result = { rows: [], sharedBands: 0, shortBands: 0, disjointBands: 0, temperatureUnmatchedBands: 0, matchTemperature,
      parkConfirmed: baseline.shiftConfirmed && comparison.shiftConfirmed };
    for (const band of baseline.socBands) {
      const other = bandsByStart.get(band.fromPct);
      if (!other || band.toPct !== other.toPct) continue;
      result.sharedBands++;
      if (!result.parkConfirmed) continue;
      const left = matchTemperature ? observationsByChargeTemperature(band.observations) : new Map([[null, band.observations]]);
      const right = matchTemperature ? observationsByChargeTemperature(other.observations) : new Map([[null, other.observations]]);
      const temperatures = [...left.keys()].filter(temperature => right.has(temperature)).sort((a, b) => a - b);
      if (!temperatures.length) result.temperatureUnmatchedBands++;
      for (const temperature of temperatures) {
        const leftObservations = left.get(temperature);
        const rightObservations = right.get(temperature);
        const sharedRanges = intersectChargeRanges(coveredChargeRanges(leftObservations), coveredChargeRanges(rightObservations));
        if (!sharedRanges.length) {
          result.disjointBands++;
          continue;
        }
        const baselineMatched = restrictChargeBand({ ...band, observations: leftObservations }, sharedRanges);
        const comparisonMatched = restrictChargeBand({ ...other, observations: rightObservations }, sharedRanges);
        const weighted = chargeBandMinutesPerKwh(baselineMatched, true) !== null &&
          chargeBandMinutesPerKwh(comparisonMatched, true) !== null
          ? chargeRateByCommonSocBins(leftObservations, rightObservations, sharedRanges)
          : null;
        if (!weighted) {
          result.shortBands++;
          continue;
        }
        const { baselineRate, comparisonRate } = weighted;
        const temperatureBand = temperature === null ? null : [temperature, temperature + chargeTemperatureBandWidthC];
        result.rows.push({ baseline: baselineMatched, comparison: comparisonMatched, sharedRanges, temperatureBand,
          baselineRate, comparisonRate, difference: comparisonRate - baselineRate });
      }
    }
    return result;
  }

  function chargeComparisonCsv({ rows, matchTemperature = false }, condition) {
    const recordedCondition = ["same_vehicle_and_charger", "different_vehicle_or_charger"].includes(condition) ? condition : "unknown";
    const metrics = ["soc_min_pct", "soc_max_pct", "observed_sec", "battery_input_kwh", "minutes_per_kwh",
      "module1_temp_observed_sec", "module1_temp_min_c", "module1_temp_max_c"];
    const header = ["schema_version", "vehicle_charger_condition", "soc_from_pct", "soc_to_pct", "shared_soc_ranges_pct",
      ...metrics.map(metric => `baseline_${metric}`), ...metrics.map(metric => `comparison_${metric}`), "difference_minutes_per_kwh"];
    if (matchTemperature) header.push("matched_module1_temp_from_c", "matched_module1_temp_below_c");
    const side = (band, rate) => [band.observedSocRange[0].toFixed(2), band.observedSocRange[1].toFixed(2),
      (band.observedMs / 1000).toFixed(3), band.inputKwh.toFixed(6), rate.toFixed(3), (band.moduleTempObservedMs / 1000).toFixed(3),
      band.moduleTempRange?.[0]?.toFixed(1), band.moduleTempRange?.[1]?.toFixed(1)];
    const body = rows.map(row => [
      matchTemperature ? 3 : 2, recordedCondition, row.baseline.fromPct, row.baseline.toPct,
      row.sharedRanges.map(([low, high]) => `${low.toFixed(2)}-${high.toFixed(2)}`).join("|"),
      ...side(row.baseline, row.baselineRate), ...side(row.comparison, row.comparisonRate), row.difference.toFixed(3),
      ...(matchTemperature ? row.temperatureBand : []),
    ].join(","));
    return `\ufeff${[header.join(","), ...body].join("\r\n")}\r\n`;
  }

  function createReader() {
    const batteryIntervals = [];
    const outletPoints = [];
    const unclassifiedInput = { samples: 0, parkSamples: 0, missingSpeedSamples: 0, missingRpmSamples: 0, peakKw: 0 };
    let interval = null;
    let previous = null;
    let firstPowerAt = null;
    let lastPowerAt = null;

    function finishInterval() {
      // Require sustained input and a refresh of the underlying voltage/current pair.
      if (interval?.points.length >= 3 && lastPowerAt - firstPowerAt >= 100) {
        interval.socBands = [...interval.socBands.values()].sort((a, b) => a.fromPct - b.fromPct);
        for (const band of interval.socBands) {
          band.observations = [...band.observations.values()].sort((a, b) => a.observedSocRange[0] - b.observedSocRange[0]);
        }
        batteryIntervals.push(interval);
      }
      interval = null;
      previous = null;
    }

    function add(row, markers = []) {
      const { elapsedMs, segment } = row;
      for (const marker of markers) {
        const match = outletPattern.exec(marker);
        if (match && Number(match[2]) <= 3000) {
          outletPoints.push({ elapsedMs, segment, outlet: match[1], watts: Number(match[2]) });
        }
      }
      if (markers.some(isSignalBoundaryMarker)) {
        finishInterval();
        return;
      }
      const measurement = batteryInput(row);
      if (measurement === null) {
        finishInterval();
        return;
      }
      const shiftConfirmed = row.shift === "P";
      const { input, speedObserved, rpmObserved } = measurement;
      if (!speedObserved || !rpmObserved) {
        unclassifiedInput.samples++;
        unclassifiedInput.parkSamples += Number(shiftConfirmed);
        unclassifiedInput.missingSpeedSamples += Number(!speedObserved);
        unclassifiedInput.missingRpmSamples += Number(!rpmObserved);
        unclassifiedInput.peakKw = Math.max(unclassifiedInput.peakKw, input);
        finishInterval();
        return;
      }
      const gap = previous ? elapsedMs - previous.elapsedMs : null;
      if (previous && (segment !== previous.segment || gap < 0 || gap > maxGapMs ||
          interval.shiftConfirmed !== shiftConfirmed)) finishInterval();
      const powerAt = elapsedMs - row.pack_power_age_ms;
      const soc = row.real_soc_pct;
      const reading = {
        elapsedMs, segment, input,
        soc: recent(soc, row.real_soc_age_ms, 10000) && soc >= 0 && soc <= 100 ? Number(soc.toFixed(2)) : null,
        moduleTemp: observedTemperature(row.module1_temp_c, row.module1_temp_age_ms),
      };
      if (!previous) {
        interval = {
          segment, startMs: elapsedMs, endMs: elapsedMs, inputKwh: 0, shiftConfirmed,
          peakKw: input, points: [[0, input, 0]],
          startSocPct: null, endSocPct: null, moduleTempRange: null, ambientTempRange: null,
          socBands: new Map(),
        };
        firstPowerAt = lastPowerAt = powerAt;
      } else if (gap > 0) {
        const inputKwh = (previous.input + input) * gap / 7200000;
        interval.inputKwh += inputKwh;
        addChargeBand(interval.socBands, previous, reading, gap, inputKwh);
        interval.endMs = elapsedMs;
        interval.peakKw = Math.max(interval.peakKw, input);
        interval.points.push([elapsedMs - interval.startMs, input, 0]);
        lastPowerAt = Math.max(lastPowerAt, powerAt);
      } else {
        // A duplicate timestamp carries no elapsed time.
        return;
      }
      interval.endSocPct = reading.soc;
      if (interval.points.length === 1) interval.startSocPct = interval.endSocPct;
      interval.moduleTempRange = includeValueInRange(interval.moduleTempRange, reading.moduleTemp);
      interval.ambientTempRange = includeValueInRange(interval.ambientTempRange, observedTemperature(row.ambient_temp_c, row.ambient_temp_age_ms));
      previous = reading;
    }

    function finish() {
      finishInterval();
      return { batteryIntervals, outletPoints, unclassifiedInput };
    }

    return { add, finish };
  }

  function chargeBandsCsv({ batteryIntervals }) {
    const header = "schema_version,interval_index,segment_id,interval_start_elapsed_sec,shift_confirmed,soc_from_pct,soc_to_pct,observed_sec,battery_input_kwh,minutes_per_kwh,module1_temp_observed_sec,module1_temp_min_c,module1_temp_max_c";
    const seconds = ms => (ms / 1000).toFixed(3);
    const rows = batteryIntervals.flatMap(({ segment, startMs, shiftConfirmed, socBands }, index) => socBands.map(band => [
      1, index + 1, segment, seconds(startMs), shiftConfirmed ? 1 : 0, band.fromPct, band.toPct,
      seconds(band.observedMs), band.inputKwh.toFixed(6), chargeBandMinutesPerKwh(band, shiftConfirmed)?.toFixed(3),
      seconds(band.moduleTempObservedMs), band.moduleTempRange?.[0]?.toFixed(1), band.moduleTempRange?.[1]?.toFixed(1),
    ].join(",")));
    return "\ufeff" + [header, ...rows].join("\r\n") + "\r\n";
  }

  function toCsv({ batteryIntervals, outletPoints }) {
    const header = "schema_version,record_type,segment_id,start_elapsed_sec,end_elapsed_sec,observed_sec,battery_input_kwh,peak_battery_input_kw,outlet,meter_w";
    const sec = ms => (ms / 1000).toFixed(3);
    const inputRows = batteryIntervals.map(row => [
      1, "stationary_battery_input", row.segment, sec(row.startMs), sec(row.endMs),
      sec(row.endMs - row.startMs), row.inputKwh.toFixed(6), row.peakKw.toFixed(3), "", "",
    ]);
    const outletRows = outletPoints.map(row => [
      1, "external_meter_point", row.segment, sec(row.elapsedMs), "", "", "", "", row.outlet, row.watts,
    ]);
    return "\ufeff" + [header, ...inputRows.concat(outletRows).map(row => row.join(","))].join("\r\n") + "\r\n";
  }

  function createCompressorTests() {
    const tests = [];
    let isLateGn0w = false;
    let current = null;

    function mark(marker, elapsedMs, segment) {
      if (marker.startsWith("REC_PROFILE|")) {
        isLateGn0w = marker.split("|")[1] === "GN0W_2025_22_7KWH";
        current = null;
      } else if (marker.startsWith("TEST_") || tripEndPattern.test(marker)) {
        current = null;
        const match = /^TEST_CABIN_AC_(ON|OFF)$/.exec(marker);
        if (match && isLateGn0w) {
          current = { elapsedMs, segment, marked: match[1], signals: Object.fromEntries(
            compressorKeys.map(key => [key, { count: 0, min: null, max: null }]),
          ) };
          tests.push(current);
        }
      }
    }

    function add(key, value, elapsedMs, segment) {
      if (!current || current.segment !== segment || elapsedMs < current.elapsedMs ||
          elapsedMs - current.elapsedMs > compressorTestWindowMs) return;
      const observed = current.signals[key];
      observed.count++;
      observed.min = observed.min === null ? value : Math.min(observed.min, value);
      observed.max = observed.max === null ? value : Math.max(observed.max, value);
    }

    function reset() {
      isLateGn0w = false;
      current = null;
    }

    return { mark, add, reset, results: () => tests };
  }

  function compressorTestsCsv(tests) {
    const fields = compressorKeys.flatMap(key => [`${key}_count`, `${key}_min`, `${key}_max`]);
    const header = ["schema_version", "segment_id", "elapsed_sec", "marked_ac_request", ...fields];
    const rows = tests.map(test => [1, test.segment, (test.elapsedMs / 1000).toFixed(3), test.marked,
      ...compressorKeys.flatMap(key => {
        const value = test.signals[key];
        return [value.count, value.min, value.max];
      }),
    ].join(","));
    return `\ufeff${[header.join(","), ...rows].join("\r\n")}\r\n`;
  }

  function createSeatTests() {
    const tests = [];
    let isLateGn0w = false;
    let current = null;
    const pending = new Map();

    function reset() {
      isLateGn0w = false;
      current = null;
      pending.clear();
    }

    function mark(marker, elapsedMs, segment) {
      if (marker.startsWith("REC_PROFILE|")) {
        reset();
        isLateGn0w = marker.split("|")[1] === "GN0W_2025_22_7KWH";
        return;
      }
      if (!marker.startsWith("TEST_") && !tripEndPattern.test(marker)) return;
      current = null;
      pending.clear();
      const match = seatTestPattern.exec(marker);
      if (isLateGn0w && match) {
        const [, test, seat = "UNSPECIFIED", stage] = match;
        current = { elapsedMs, segment, test, seat, stage: Number(stage), watts: [] };
        tests.push(current);
      }
    }

    function add(key, value, elapsedMs, segment) {
      if (!current || current.segment !== segment || elapsedMs < current.elapsedMs ||
          elapsedMs - current.elapsedMs > seatTestWindowMs) return;
      pending.set(key, { value, elapsedMs });
      const oppositeKey = key === "dcdc_output_v" ? "dcdc_output_a" : "dcdc_output_v";
      const opposite = pending.get(oppositeKey);
      if (!opposite) return;
      if (elapsedMs - opposite.elapsedMs <= maxAgeMs) {
        current.watts.push(value * opposite.value);
        pending.clear();
      } else {
        pending.delete(oppositeKey);
      }
    }

    function results() {
      return tests.map(({ watts, ...test }) => {
        const sorted = watts.slice().sort((a, b) => a - b);
        const count = sorted.length;
        const median = count ? (sorted[Math.floor((count - 1) / 2)] + sorted[Math.floor(count / 2)]) / 2 : null;
        return { ...test, count, min: sorted[0] ?? null, median, max: sorted[count - 1] ?? null };
      });
    }

    return { mark, add, reset, results };
  }

  function seatTestsCsv(tests) {
    const header = "schema_version,segment_id,elapsed_sec,seat,test,marked_stage,pair_count,dcdc_w_min,dcdc_w_median,dcdc_w_max";
    const rows = tests.map(test => [1, test.segment, (test.elapsedMs / 1000).toFixed(3), test.seat,
      test.test, test.stage, test.count, ...[test.min, test.median, test.max].map(watts => watts?.toFixed(2)),
    ].join(","));
    return `\ufeff${[header, ...rows].join("\r\n")}\r\n`;
  }

  return { createReader, toCsv, createCompressorTests, compressorTestsCsv, compressorTestWindowMs,
    createSeatTests, seatTestsCsv, seatTestWindowMs, createIntervalReader, intervalCsv,
    chargeBandMinutesPerKwh, chargeBandsCsv, compareChargeBands, chargeComparisonCsv,
    isDecodedAnalysisMarker, isSignalBoundaryMarker, publicCaptureBoundary, createEvTemperatureReader,
    evTemperatureWindow, evTemperatureCsv };
})();

if (typeof module !== "undefined") module.exports = DriveLogEnergy;
