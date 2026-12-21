"use strict";

const DriveLogRanking = (() => {
  const kind = "phev-ranking";
  const version = 1;
  const reviewedKind = "phev-ranking-reviewed";
  const reviewVersion = 3;
  const generationKwhPerL = 3.2;
  const minimumCoverage = 90;
  const options = {
    vehicle: ["GN0W_2021_20_0KWH", "GN0W_2025_22_7KWH"],
    tire: ["UNKNOWN", "SUMMER", "STUDLESS", "CUSTOM"],
    weather: ["UNKNOWN", "CLEAR", "CLOUDY", "RAIN", "SNOW"],
    road: ["UNKNOWN", "DRY", "WET", "SNOW", "MIXED"],
    climate: ["UNKNOWN", "OFF", "HEAT", "COOL", "AUTO", "MIXED"],
  };
  const fields = [
    ...Object.keys(options), "startSocBand", "distanceM", "observedDistanceM", "coverageTenthsPct",
    "fuelMl", "batteryGainWh", "evDistanceM", "evDischargeWh", "recoveredWh",
  ];

  function exactFields(value, names) {
    return value !== null && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
  }

  function integer(value, minimum, maximum = Number.MAX_SAFE_INTEGER) {
    return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
  }

  function milli(value) {
    return Number.isFinite(value) ? Math.round(value * 1000) : null;
  }

  function code(name, value) {
    return options[name].includes(value) ? value : "UNKNOWN";
  }

  function scores(data) {
    const ev = data.evDistanceM >= 100 && data.evDischargeWh >= 5
      ? data.evDistanceM / data.evDischargeWh : null;
    const adjustedFuelMl = data.fuelMl === null || data.batteryGainWh === null
      ? null : data.fuelMl - data.batteryGainWh / generationKwhPerL;
    const overall = adjustedFuelMl >= 1 ? data.observedDistanceM / adjustedFuelMl : null;
    return { ev, overall };
  }

  function meetsCoverage({ distanceM, observedDistanceM, coverageTenthsPct }) {
    return coverageTenthsPct >= minimumCoverage * 10 && observedDistanceM / distanceM >= minimumCoverage / 100;
  }

  function canonicalData(data) {
    if (!exactFields(data, fields) || Object.keys(options).some(name => !options[name].includes(data[name])) ||
        !(data.startSocBand === null || (integer(data.startSocBand, 0, 90) && data.startSocBand % 10 === 0)) ||
        !integer(data.distanceM, 100) || !integer(data.observedDistanceM, 100, data.distanceM) ||
        !integer(data.coverageTenthsPct, 0, 1000) ||
        (data.fuelMl !== null && !integer(data.fuelMl, 0)) ||
        (data.batteryGainWh !== null && !Number.isSafeInteger(data.batteryGainWh)) ||
        (data.evDistanceM !== null && !integer(data.evDistanceM, 0, data.observedDistanceM)) ||
        (data.evDischargeWh !== null && !Number.isSafeInteger(data.evDischargeWh)) ||
        (data.recoveredWh !== null && !integer(data.recoveredWh, 0)) ||
        (data.evDistanceM === null) !== (data.evDischargeWh === null)) {
      throw new Error("共有データの項目または取得範囲を確認してください。");
    }
    if (!meetsCoverage(data)) {
      throw new Error(`燃料と電力を取得できた時間・距離が、ともに${minimumCoverage}%以上のケースを選んでください。`);
    }
    const result = Object.fromEntries(fields.map(name => [name, data[name]]));
    const score = scores(result);
    if (score.ev === null && score.overall === null) {
      throw new Error("共有する順位指標を計算できる電費・燃費データがありません。");
    }
    return result;
  }

  async function sha256(bytes) {
    if (!globalThis.crypto?.subtle) throw new Error("この環境ではファイルのSHA-256を計算できません。");
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  function checksum(data) {
    return sha256(new TextEncoder().encode(JSON.stringify({ kind, version, data })));
  }

  function confirmedEnergy(entry) {
    const { segments, totals } = entry;
    if (totals.confirmedEnergy == null && segments.every(segment => segment.confirmedEnergy == null)) return null;
    const keys = ["directFuelSec", "stoppedEngineSec", "distanceKm", "fuelL", "batteryGainKwh",
      "evEnergy", "recoveryObservedKm", "regenerationKwh"];
    const nonnegative = value => Number.isFinite(value) && value >= 0;
    const tolerance = 1e-6;
    const bounded = (value, limit) => nonnegative(value) && nonnegative(limit) && value <= limit + tolerance;
    const parts = segments.map(segment => {
      const energy = segment.confirmedEnergy;
      if (!exactFields(energy, keys)) {
        throw new Error("燃料の取得元を確認できない区間があります。元のRECから対応版でケースを作り直してください。");
      }
      const observedSec = energy.directFuelSec + energy.stoppedEngineSec;
      if (!nonnegative(energy.directFuelSec) || !nonnegative(energy.stoppedEngineSec) ||
          !bounded(observedSec, segment.durationSec) || !bounded(observedSec, segment.observedEnergySec) ||
          !bounded(energy.distanceKm, segment.distanceKm) || !bounded(energy.distanceKm, segment.energyDistanceKm) ||
          !nonnegative(energy.fuelL) || !Number.isFinite(energy.batteryGainKwh) ||
          (energy.directFuelSec === 0 && energy.fuelL !== 0) ||
          !exactFields(energy.evEnergy, ["distanceKm", "dischargeKwh"]) ||
          !bounded(energy.evEnergy.distanceKm, energy.distanceKm) || !Number.isFinite(energy.evEnergy.dischargeKwh) ||
          !bounded(energy.recoveryObservedKm, energy.distanceKm) ||
          (energy.recoveryObservedKm > 0 ? !nonnegative(energy.regenerationKwh) : energy.regenerationKwh !== null) ||
          (observedSec === 0 && [energy.distanceKm, energy.fuelL, energy.batteryGainKwh,
            energy.evEnergy.dischargeKwh].some(value => value !== 0))) {
        throw new Error("区間の実測燃料・電池の取得内訳を確認してください。");
      }
      return { ...energy, observedSec };
    });
    const totalFor = get => parts.reduce((sum, part) => sum + get(part), 0);
    const segmentTotal = key => segments.reduce((sum, segment) => sum + segment[key], 0);
    if (!nonnegative(totals.distanceKm) || !nonnegative(totals.durationSec) ||
        Math.abs(segmentTotal("distanceKm") - totals.distanceKm) > tolerance ||
        Math.abs(segmentTotal("durationSec") - totals.durationSec) > tolerance) {
      throw new Error("ケースの走行距離または時間が区間の合計と一致しません。");
    }
    const recoveryKm = totalFor(part => part.recoveryObservedKm);
    return {
      observedEnergySec: totalFor(part => part.observedSec),
      energyDistanceKm: totalFor(part => part.distanceKm),
      fuelL: totalFor(part => part.fuelL),
      batteryGainKwh: totalFor(part => part.batteryGainKwh),
      evEnergy: {
        distanceKm: totalFor(part => part.evEnergy.distanceKm),
        dischargeKwh: totalFor(part => part.evEnergy.dischargeKwh),
      },
      regenerationKwh: recoveryKm > 0 && recoveryKm / totals.distanceKm >= minimumCoverage / 100
        ? totalFor(part => part.regenerationKwh ?? 0) : null,
    };
  }

  async function fromCase(item, { requireConfirmedEnergy = false } = {}) {
    const entry = item.entry;
    const { totals, segments } = entry;
    if ([totals, ...segments].some(({ recordedTimeUncertain }) =>
      recordedTimeUncertain !== undefined && recordedTimeUncertain !== false)) {
      throw new Error("記録日時が不確かな区間を含むケースは公開順位に使えません。");
    }
    if (entry.case.demo === true || segments.some(segment => segment.demo === true)) {
      throw new Error("共有用の順位データは実車ケースから作成できます。");
    }
    if (entry.case.demo !== false || !segments.length || segments.some(segment => segment.demo !== false) ||
        !integer(entry.missingSegmentCount, 0)) {
      throw new Error("この書き出しでは、区間ごとの実車区分や区間の揃い具合を確認できません。対応版で作成したケース比較JSONを開いてください。");
    }
    if (entry.missingSegmentCount > 0) {
      throw new Error(`ケースの走行区間が${entry.missingSegmentCount}件不足しています。記録を揃えて書き出してください。`);
    }
    const charging = [totals.externalChargeSeen, ...segments.map(segment => segment.externalChargeSeen),
      ...segments.slice(1).map((segment, index) => entry.case.breakCharging?.[`${segments[index].id}/${segment.id}`])];
    if (charging.includes(true)) {
      throw new Error("このケースには外部充電があります。共有用データには外部充電のなかったケースを選んでください。");
    }
    if (charging.some(value => value !== false)) {
      throw new Error("外部充電の有無を確認できない区間があります。休憩があるケースは、区間の間に外部充電があったかアプリで指定してください。");
    }
    if (entry.profiles?.length > 1) {
      throw new Error("複数の車両世代が含まれています。車両世代が1種類のケースを選んでください。");
    }
    if (!options.vehicle.includes(entry.profiles?.[0])) {
      throw new Error("対応する車両世代を確認できません。車両プロファイルが記録されたケースを選んでください。");
    }
    const confirmed = confirmedEnergy(entry);
    if (!confirmed && requireConfirmedEnergy) {
      throw new Error("確認済みランキングには燃料の取得元を記録したケース比較JSONが必要です。");
    }
    const energy = confirmed ?? totals;
    const useOverall = item.generationKwhPerL === generationKwhPerL &&
      (confirmed !== null || segments.every(segment => Number.isFinite(segment.fuelL) && Number.isFinite(segment.batteryGainKwh)));
    const start = totals.startSoc;
    const startSocBand = start?.estimated === false && Number.isFinite(start.pct) && start.pct >= 0 && start.pct <= 100
      ? Math.min(90, Math.floor(start.pct / 10) * 10) : null;
    const distanceM = milli(totals.distanceKm);
    const rawDistanceRatio = totals.distanceKm > 0 ? energy.energyDistanceKm / totals.distanceKm : 0;
    const rawObservedDistanceM = milli(energy.energyDistanceKm);
    const rawTimeRatio = totals.durationSec > 0 ? energy.observedEnergySec / totals.durationSec : 0;
    const meetsRawDistance = rawDistanceRatio >= minimumCoverage / 100 - 1e-12 &&
      (!confirmed || confirmed.energyDistanceKm / totals.distanceKm >= minimumCoverage / 100 - 1e-12);
    const meetsRawTime = rawTimeRatio >= minimumCoverage / 100 - 1e-12;
    const observedDistanceM = meetsRawDistance && Number.isSafeInteger(distanceM)
      ? Math.max(rawObservedDistanceM, Math.ceil(distanceM * minimumCoverage / 100 - 1e-9))
      : rawObservedDistanceM;
    const coverageTenthsPct = Math.floor(1000 * rawTimeRatio + 1e-9);
    if (!integer(distanceM, 100)) {
      throw new Error("走行距離が0.1 km以上のケースを選んでください。");
    }
    if (!integer(observedDistanceM, 0, distanceM) || !integer(coverageTenthsPct, 0, 1000)) {
      throw new Error("燃料・電力の取得時間または取得距離を確認できません。取得率を含むケース比較JSONを開いてください。");
    }
    if (!meetsRawTime || !meetsRawDistance || !meetsCoverage({ distanceM, observedDistanceM, coverageTenthsPct })) {
      const timePct = (coverageTenthsPct / 10).toFixed(1);
      const distanceRatio = confirmed ? confirmed.energyDistanceKm / totals.distanceKm : rawDistanceRatio;
      const distancePct = (Math.floor(1000 * distanceRatio + 1e-9) / 10).toFixed(1);
      const label = confirmed ? "燃料の取得元を確認できた電力との同時取得率" : "燃料・電力の取得率";
      throw new Error(`${label}は時間${timePct}%、距離${distancePct}%です。共有には両方${minimumCoverage}%以上が必要です。`);
    }
    const data = canonicalData({
      vehicle: entry.profiles[0],
      tire: code("tire", entry.tires?.length === 1 ? entry.tires[0]?.toUpperCase() : null),
      weather: code("weather", entry.case.weather),
      road: code("road", entry.case.road),
      climate: code("climate", entry.case.climate),
      startSocBand,
      distanceM,
      observedDistanceM,
      coverageTenthsPct,
      fuelMl: useOverall ? milli(energy.fuelL) : null,
      batteryGainWh: useOverall ? milli(energy.batteryGainKwh) : null,
      evDistanceM: milli(energy.evEnergy?.distanceKm),
      evDischargeWh: milli(energy.evEnergy?.dischargeKwh),
      recoveredWh: confirmed || segments.every(segment => Number.isFinite(segment.regenerationKwh))
        ? milli(energy.regenerationKwh) : null,
    });
    return { kind, version, data, sha256: await checksum(data) };
  }

  async function verify(envelope) {
    if (!exactFields(envelope, ["kind", "version", "data", "sha256"]) || envelope.kind !== kind ||
        envelope.version !== version || typeof envelope.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(envelope.sha256)) {
      throw new Error("対応するランキング用JSONを選んでください。");
    }
    const data = canonicalData(envelope.data);
    if (await checksum(data) !== envelope.sha256) throw new Error("SHA-256が一致しません。元のファイルを確認してください。");
    return { kind, version, data, sha256: envelope.sha256 };
  }

  function reviewMessage(document) {
    return new TextEncoder().encode(`${reviewedKind}\n${reviewVersion}\n${document.sha256}\n`);
  }

  async function readReview(envelope) {
    if (!exactFields(envelope, ["kind", "version", "ranking", "reviewSignature"]) ||
        envelope.kind !== reviewedKind || envelope.version !== reviewVersion ||
        typeof envelope.reviewSignature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(envelope.reviewSignature)) {
      throw new Error("対応する署名付きランキングJSONを選んでください。");
    }
    const encoded = envelope.reviewSignature.replace(/-/g, "+").replace(/_/g, "/") + "==";
    const binary = atob(encoded);
    if (binary.length !== 64 || btoa(binary) !== encoded) {
      throw new Error("ランキングの署名形式を確認してください。");
    }
    const signature = Uint8Array.from(binary, byte => byte.charCodeAt(0));
    return { document: await verify(envelope.ranking), signature };
  }

  async function importReviewer(pem) {
    const body = /^-----BEGIN PUBLIC KEY-----[ \t]*\r?\n([A-Za-z0-9+/=\r\n \t]+)\r?\n[ \t]*-----END PUBLIC KEY-----$/.exec(pem.trim());
    if (!body) throw new Error("確認者の公開鍵（Ed25519のPEMファイル）を選んでください。");
    const encoded = body[1].replace(/[\r\n \t]/g, "");
    let der;
    let key;
    try {
      const binary = atob(encoded);
      if (btoa(binary) !== encoded) throw new Error("Noncanonical public key encoding");
      der = Uint8Array.from(binary, byte => byte.charCodeAt(0));
      key = await globalThis.crypto.subtle.importKey("spki", der, "Ed25519", false, ["verify"]);
    } catch (error) {
      if (!globalThis.crypto?.subtle || error.name === "NotSupportedError") {
        throw new Error("このブラウザではEd25519署名を照合できません。");
      }
      throw new Error("確認者の公開鍵（Ed25519のPEMファイル）を選んでください。");
    }
    return { key, fingerprint: await sha256(der) };
  }

  function verifyReviewSignature(review, reviewer) {
    return globalThis.crypto.subtle.verify("Ed25519", reviewer.key, review.signature, reviewMessage(review.document));
  }

  function distanceBand(data) {
    const km = data.distanceM / 1000;
    if (km < 10) return "10 km未満";
    if (km < 25) return "10〜25 km未満";
    if (km < 50) return "25〜50 km未満";
    if (km < 100) return "50〜100 km未満";
    return "100 km以上";
  }

  function conditions(data) {
    return {
      vehicle: data.vehicle,
      tire: data.tire,
      weather: data.weather,
      road: data.road,
      climate: data.climate,
      startSocBand: data.startSocBand,
      distanceBand: distanceBand(data),
    };
  }

  function shareCard(data, { includeConditions = false, includeRecovery = false } = {}) {
    const checked = canonicalData(data);
    const { vehicle, distanceBand: distance, ...drivingConditions } = conditions(checked);
    return {
      vehicle,
      distance,
      scores: scores(checked),
      timeCoveragePct: checked.coverageTenthsPct / 10,
      distanceCoveragePct: Math.floor(1000 * (checked.observedDistanceM / checked.distanceM)) / 10,
      drivingConditions: includeConditions ? drivingConditions : null,
      recoveredKwh: includeRecovery && checked.recoveredWh !== null ? checked.recoveredWh / 1000 : null,
    };
  }

  function cohort(data) {
    return JSON.stringify(conditions(data));
  }

  function rank(documents, anchor, metric) {
    const comparable = documents.filter(document => cohort(document.data) === cohort(anchor.data));
    const unique = new Map(comparable.map(document => [document.sha256, document]));
    const scored = Array.from(unique.values(), document => ({ document, score: scores(document.data)[metric] }))
      .filter(row => Number.isFinite(row.score))
      .map(row => ({ ...row, score: Math.round(row.score * 100) / 100 }))
      .sort((a, b) => b.score - a.score || a.document.sha256.localeCompare(b.document.sha256));
    let position = 0;
    return scored.map((row, index) => {
      if (index === 0 || scored[index - 1].score !== row.score) position = index + 1;
      return { ...row, position };
    });
  }

  function comparison(documents, anchor, metric) {
    const rows = rank(documents, anchor, metric);
    const sampleCount = rows.length;
    const lower = rows[Math.floor((sampleCount - 1) / 2)]?.score;
    const upper = rows[Math.floor(sampleCount / 2)]?.score;
    const medianScore = sampleCount > 0 ? Number(((lower + upper) / 2).toFixed(3)) : null;
    return { rows, sampleCount, medianScore };
  }

  return {
    kind, version, fromCase, verify, scores, rank, comparison, distanceBand, conditions, cohort, shareCard,
    reviewedKind, reviewVersion, reviewMessage, readReview, importReviewer, verifyReviewSignature,
  };
})();

if (typeof module === "object" && module.exports) module.exports = DriveLogRanking;
