"use strict";

const DriveLogBackup = (() => {
  // CurrencyCode in the Android region presets. Older backups may have only costJpy.
  const listedCurrencies = new Set(["JPY", "USD", "CAD", "AUD", "NZD", "EUR", "GBP", "NOK", "SEK", "CHF"]);

  function nonNegative(value) {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }

  function recordedChargeCost(cost) {
    return listedCurrencies.has(cost?.currencyCode)
      ? { currencyCode: cost.currencyCode, estimatedAmount: nonNegative(cost.estimatedAmount) }
      : null;
  }

  function summarize(metadata) {
    const trips = metadata?.history?.trips ?? [];
    if (metadata?.version !== 1 || !metadata.history || !Array.isArray(trips)) {
      throw new Error("対応するPHEV Monitorのバックアップを選んでください。");
    }
    const rows = [];
    const chargeCosts = new Map();
    let chargeWithoutCostCount = 0;
    for (const trip of trips) {
      const distanceKm = nonNegative(trip?.distKm);
      const acKwh = nonNegative(trip?.homeChargedKwh);
      const dcKwh = nonNegative(trip?.qcChargedKwh);
      const chargedKwh = (acKwh ?? 0) + (dcKwh ?? 0);
      const standaloneCharge = distanceKm === 0 && chargedKwh > 0;
      if (!(distanceKm > 0) && !standaloneCharge) continue;
      const chargeCost = standaloneCharge ? recordedChargeCost(trip.chargeCost) : null;
      if (standaloneCharge) {
        if (chargeCost?.estimatedAmount != null) {
          const { currencyCode, estimatedAmount } = chargeCost;
          const total = chargeCosts.get(currencyCode) ?? { currencyCode, estimatedAmount: 0, chargedKwh: 0, count: 0 };
          total.estimatedAmount += estimatedAmount;
          total.chargedKwh += chargedKwh;
          total.count++;
          chargeCosts.set(currencyCode, total);
        } else {
          chargeWithoutCostCount++;
        }
      }
      const time = trip.endedAtEpochMs;
      const evSharePct = nonNegative(trip.evRatioPct);
      rows.push({
        kind: standaloneCharge ? "charge" : "drive",
        time: Number.isSafeInteger(time) && time > 0 && time <= 8.64e15 ? time : null,
        distanceKm,
        durationSec: nonNegative(trip.durationSec),
        fuelL: nonNegative(trip.fuelL),
        evSharePct: evSharePct !== null && evSharePct <= 100 ? evSharePct : null,
        evKmPerKwh: trip.evKmPerKwh > 0 ? nonNegative(trip.evKmPerKwh) : null,
        regenKwh: nonNegative(trip.regenKwh),
        acKwh,
        dcKwh,
        chargeCost,
      });
    }
    rows.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
    return {
      rows,
      driveCount: rows.filter(row => row.kind === "drive").length,
      chargeCount: rows.filter(row => row.kind === "charge").length,
      chargeCosts: Array.from(chargeCosts.values()).sort((a, b) => a.currencyCode.localeCompare(b.currencyCode)),
      chargeWithoutCostCount,
      unclassifiedCount: trips.length - rows.length,
      caseCount: Array.isArray(metadata.cases) ? metadata.cases.length : 0,
      runCount: Array.isArray(metadata.runs) ? metadata.runs.length : 0,
    };
  }

  const csvNumber = value => nonNegative(value) ?? "";

  function toCsv(summary) {
    const header = "record_type,distance_km,duration_sec,fuel_l,ev_share_pct,ev_km_per_kwh,regen_kwh,ac_charged_kwh,dc_charged_kwh";
    const lines = summary.rows.map(row => [
      row.kind === "drive" ? "drive" : "charge",
      csvNumber(row.distanceKm), csvNumber(row.durationSec), csvNumber(row.fuelL), csvNumber(row.evSharePct),
      csvNumber(row.evKmPerKwh), csvNumber(row.regenKwh), csvNumber(row.acKwh), csvNumber(row.dcKwh),
    ].join(","));
    return [header, ...lines, ""].join("\r\n");
  }

  function chargeCostCsv(summary) {
    const header = "duration_sec,ac_charged_kwh,dc_charged_kwh,estimated_cost,currency_code";
    const lines = summary.rows.filter(row => row.kind === "charge").map(row => [
      csvNumber(row.durationSec), csvNumber(row.acKwh), csvNumber(row.dcKwh),
      csvNumber(row.chargeCost?.estimatedAmount), row.chargeCost?.currencyCode ?? "",
    ].join(","));
    return [header, ...lines, ""].join("\r\n");
  }

  return { summarize, toCsv, chargeCostCsv };
})();

if (typeof module === "object" && module.exports) module.exports = DriveLogBackup;
