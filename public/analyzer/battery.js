"use strict";

const DriveLogBattery = (() => {
  const DAY_MS = 86_400_000;
  const maximumPairSkewMs = 1000;
  const maximumTransitionMs = 2500;
  const minimumCurrentStepA = 20;
  const supportedProfiles = ["GN0W_2021_20_0KWH", "GN0W_2025_22_7KWH"];

  function isSohHistory(document) {
    return Array.isArray(document?.meta?.sohHistory);
  }

  function dayLabel(epochDay) {
    return new Date(epochDay * DAY_MS).toISOString().split("T")[0];
  }

  function readSohHistory(document, file) {
    if (document.schemaVersion !== 1 || !isSohHistory(document)) {
      throw new Error("対応する同期用JSON（バージョン1）を選んでください。");
    }
    const daily = new Map();
    for (const row of document.meta.sohHistory) {
      if (!Number.isSafeInteger(row?.epochDay) || Math.abs(row.epochDay) > 100_000_000 ||
          !Number.isFinite(row.soHPct) || row.soHPct <= 0 || row.soHPct > 105) continue;
      const recordedAt = Number.isSafeInteger(row.recordedAtMs) && row.recordedAtMs > 0 ? row.recordedAtMs : 0;
      if ((daily.get(row.epochDay)?.recordedAt ?? 0) > recordedAt) continue;
      const cellDeltaMv = Number.isFinite(row.maxCellDeltaMv) && row.maxCellDeltaMv > 0 ? row.maxCellDeltaMv : null;
      daily.set(row.epochDay, { day: row.epochDay, sohPct: row.soHPct, cellDeltaMv, recordedAt });
    }
    if (!daily.size) throw new Error("日次SoHの有効な記録が入っていません。");
    return { kind: "soh", name: file, daily: [...daily.values()].sort((a, b) => a.day - b.day) };
  }

  function conditionKey(row) {
    return JSON.stringify([row.profile, row.socBand, row.tempBand, row.direction]);
  }

  function compareSohDays(daily, targetDays, allowedOlderDays) {
    const latest = daily.at(-1);
    if (!latest) return null;
    const baseline = daily.findLast(row => {
      const days = latest.day - row.day;
      return days >= targetDays && days <= targetDays + allowedOlderDays;
    });
    return baseline ? { baselineDay: baseline.day, differencePctPoints: latest.sohPct - baseline.sohPct } : null;
  }

  function comparable(row) {
    return supportedProfiles.includes(row.profile) && Number.isFinite(row.socBand) && Number.isFinite(row.tempBand);
  }

  function createDcirSummary() {
    const latest = new Map();
    const groups = new Map();
    const dailyBySegment = new Map();
    let previous = null;
    let pending = null;
    let profile = null;

    function reset() {
      flush();
      latest.clear();
      previous = null;
    }

    function profileMarker(marker) {
      if (!marker.startsWith("REC_PROFILE|")) return;
      const id = marker.split("|")[1];
      const next = supportedProfiles.includes(id) ? id : null;
      if (next !== profile) reset();
      profile = next;
    }

    function band(key, now, maxAge, size) {
      const signal = latest.get(key);
      if (!signal || now - signal.elapsedMs > maxAge) return null;
      if (key === "real_soc_pct" && signal.value === 100) return 90;
      return Math.floor(signal.value / size) * size;
    }

    function add(key, value, elapsedMs, segment, recordedWallMs) {
      latest.set(key, { value, elapsedMs });
      if (key !== "pack_voltage_v" && key !== "pack_current_a") return;
      const volt = latest.get("pack_voltage_v");
      const amps = latest.get("pack_current_a");
      if (!volt || !amps || Math.abs(volt.elapsedMs - amps.elapsedMs) > maximumPairSkewMs ||
          (previous && (volt.elapsedMs <= previous.volt.elapsedMs || amps.elapsedMs <= previous.amps.elapsedMs))) return;

      const wallMs = Number.isSafeInteger(recordedWallMs) && recordedWallMs > 0 && recordedWallMs <= 8.64e15 ? recordedWallMs : null;
      const current = { volt, amps, elapsedMs, segment, wallMs,
        socBand: band("real_soc_pct", elapsedMs, 10_000, 10),
        tempBand: band("module1_temp_c", elapsedMs, 30_000, 5) };
      if (pending && (volt === pending.volt || amps === pending.amps)) {
        // A later reply can form a closer pair, but one reading can only be used once.
        if (Math.abs(volt.elapsedMs - amps.elapsedMs) < Math.abs(pending.volt.elapsedMs - pending.amps.elapsedMs)) {
          pending = current;
        }
        return;
      }
      flush();
      pending = current;
    }

    function flush() {
      if (!pending) return;
      const current = pending;
      pending = null;
      const before = previous;
      previous = current;
      const { volt, amps, elapsedMs, segment, wallMs } = current;
      if (!before || before.segment !== segment || elapsedMs - before.elapsedMs > maximumTransitionMs ||
          before.socBand !== current.socBand || before.tempBand !== current.tempBand) return;

      const deltaI = amps.value - before.amps.value;
      const deltaV = volt.value - before.volt.value;
      if (Math.abs(deltaI) < minimumCurrentStepA || deltaV * deltaI <= 0 || amps.value * before.amps.value < 0) return;
      const estimate = 1000 * deltaV / deltaI;
      if (estimate < 10 || estimate > 350) return;
      const row = { profile, socBand: current.socBand, tempBand: current.tempBand,
        direction: amps.value < 0 || before.amps.value < 0 ? "DISCHARGE" : "CHARGE" };
      const code = conditionKey(row);
      accumulate(groups, code, row, estimate, wallMs, segment);
      if (wallMs !== null) {
        if (!dailyBySegment.has(segment)) dailyBySegment.set(segment, new Map());
        accumulate(dailyBySegment.get(segment), `${Math.floor(wallMs / DAY_MS)}:${code}`, row, estimate, wallMs, segment);
      }
    }

    function accumulate(target, code, row, estimate, wallMs, segment) {
      const group = target.get(code) ?? { ...row, values: [] };
      group.values.push(estimate);
      group.wallMs = wallMs;
      group.wallSegment = segment;
      target.set(code, group);
    }

    function summarize(target, hasUsableClock) {
      return Array.from(target.values(), ({ values, wallSegment, wallMs, ...row }) => {
        const ordered = [...values].sort((a, b) => a - b);
        const middle = Math.floor(ordered.length / 2);
        const medianMOhm = ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
        return { ...row, wallMs: hasUsableClock(wallSegment) ? wallMs : null, medianMOhm, count: ordered.length };
      });
    }

    function summaries(hasUsableClock = () => true) {
      flush();
      return summarize(groups, hasUsableClock);
    }

    function daily(hasUsableClock = () => true) {
      flush();
      const combined = new Map();
      for (const [segment, dated] of dailyBySegment) {
        if (!hasUsableClock(segment)) continue;
        for (const [code, group] of dated) {
          const existing = combined.get(code);
          if (existing) {
            for (const value of group.values) existing.values.push(value);
            existing.wallMs = Math.max(existing.wallMs, group.wallMs);
          } else {
            combined.set(code, { ...group, values: [...group.values] });
          }
        }
      }
      return summarize(combined, hasUsableClock);
    }

    return { add, reset, profileMarker, summaries, daily };
  }

  function matchingDailyRows(item, code) {
    return dcirRows(item, item.batteryDcirDaily ?? []).filter(row => conditionKey(row) === code);
  }

  function dcirPeers(entries, reference, anchor) {
    if (!comparable(anchor)) return [];
    const code = conditionKey(anchor);
    if (!matchingDailyRows(reference, code).length) return [];
    return entries.filter(item => item !== reference && matchingDailyRows(item, code).length > 0);
  }

  function dcirHistory(reference, selectedPeers, anchor) {
    const fallback = [{ ...anchor, name: reference.name }];
    if (!comparable(anchor)) return fallback;
    const code = conditionKey(anchor);
    if (!matchingDailyRows(reference, code).length) return fallback;
    return [...new Set([reference, ...selectedPeers])].flatMap(item => matchingDailyRows(item, code)
      .map(row => ({ ...row, name: item.name })))
      .sort((a, b) => (a.wallMs ?? Infinity) - (b.wallMs ?? Infinity));
  }

  function dcirRows(item, rows = item.batteryDcir ?? []) {
    const selected = !item.hasBatteryProfileMarker && supportedProfiles.includes(item.batteryProfileHint) ? item.batteryProfileHint : null;
    return rows.map(row => ({ ...row, profile: row.profile ?? selected,
      profileSource: row.profile ? "RECORDED" : selected ? "SELECTED" : "UNKNOWN" }));
  }

  function csv(rows) {
    return `\uFEFF${rows.map(row => row.join(",")).join("\r\n")}\r\n`;
  }

  function sohCsv(daily) {
    return csv([
      ["schema_version", "recorded_day", "soh_pct", "max_cell_delta_mv"],
      ...daily.map(row => [1, dayLabel(row.day), row.sohPct.toFixed(2), row.cellDeltaMv?.toFixed(1) ?? ""]),
    ]);
  }

  function dcirCsv(summaries) {
    return csv([
      ["schema_version", "summary_day_utc", "last_observed_utc", "profile_id", "profile_source", "real_soc_band_min_pct", "module1_temp_band_min_c",
        "current_direction", "estimated_dcir_mohm", "transition_count"],
      ...summaries.map(row => [1, row.wallMs == null ? "" : new Date(row.wallMs).toISOString().slice(0, 10),
        row.wallMs == null ? "" : new Date(row.wallMs).toISOString(), row.profile,
        row.profileSource ?? "UNKNOWN", row.socBand, row.tempBand, row.direction, row.medianMOhm.toFixed(2), row.count]),
    ]);
  }

  return { DAY_MS, supportedProfiles, dayLabel, isSohHistory, readSohHistory, compareSohDays, createDcirSummary, comparable,
    dcirPeers, dcirHistory, dcirRows, sohCsv, dcirCsv };
})();
