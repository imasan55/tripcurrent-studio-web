(function (global) {
  "use strict";

  const EXPECTED_COLUMNS = [
    "schema_version",
    "trip_index",
    "tire_id",
    "dist_km",
    "ev_ratio_pct",
    "comb_km_per_l",
    "ev_km_per_kwh",
    "elec_kwh",
    "fuel_l",
    "duration_sec",
    "is_estimated_split",
    "share_tag",
  ];

  const ALLOWED_KEYS = new Set([
    "schemaVersion",
    "tripIndex",
    "tireId",
    "distKm",
    "evRatioPct",
    "combKmPerL",
    "evKmPerKwh",
    "elecKwh",
    "fuelL",
    "durationSec",
    "isEstimatedSplit",
    "shareTag",
  ]);

  function splitCsvLine(line) {
    const cells = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === "\"") {
          if (i + 1 < line.length && line[i + 1] === "\"") {
            cur += "\"";
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          cur += ch;
        }
      } else if (ch === "\"") {
        inQuotes = true;
      } else if (ch === ",") {
        cells.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    return cells;
  }

  function parseOptionalNumber(raw) {
    if (raw == null || raw === "") return null;
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  }

  function isAnonymousTripShareCsv(text) {
    if (typeof text !== "string") return false;
    const firstLine = text.replace(/\r\n/g, "\n").split("\n").find((l) => l.trim().length > 0);
    if (!firstLine) return false;
    const header = splitCsvLine(firstLine);
    return header.length === EXPECTED_COLUMNS.length &&
      EXPECTED_COLUMNS.every((col, idx) => header[idx] === col);
  }

  function isAnonymousTripShareJson(document) {
    return Boolean(document && typeof document === "object" && document.format === "phev-trip-share-anon");
  }

  function parseJsonObject(parsed) {
    if (!parsed || parsed.schemaVersion !== 1 || parsed.format !== "phev-trip-share-anon" || !Array.isArray(parsed.trips)) {
      throw new Error("Invalid anonymous trip share JSON bundle");
    }
    return parsed.trips.map((item) => {
      if (!item || typeof item !== "object") {
        throw new Error("Invalid anonymous trip share record");
      }
      for (const key of Object.keys(item)) {
        if (!ALLOWED_KEYS.has(key)) {
          throw new Error(`Disallowed field in anonymous trip share JSON: ${key}`);
        }
      }
      return {
        schemaVersion: item.schemaVersion ?? 1,
        tripIndex: Number(item.tripIndex),
        tireId: String(item.tireId ?? ""),
        distKm: Number(item.distKm),
        evRatioPct: Number(item.evRatioPct),
        combKmPerL: item.combKmPerL == null ? null : Number(item.combKmPerL),
        evKmPerKwh: item.evKmPerKwh == null ? null : Number(item.evKmPerKwh),
        elecKwh: Number(item.elecKwh),
        fuelL: Number(item.fuelL),
        durationSec: Number(item.durationSec),
        isEstimatedSplit: Boolean(item.isEstimatedSplit),
        shareTag: item.shareTag ?? null,
      };
    });
  }

  function parseJson(text) {
    return parseJsonObject(JSON.parse(text));
  }

  function parseCsv(text) {
    const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0);
    if (lines.length < 1) throw new Error("Empty CSV");
    const header = splitCsvLine(lines[0]);
    if (header.length !== EXPECTED_COLUMNS.length || EXPECTED_COLUMNS.some((col, idx) => header[idx] !== col)) {
      throw new Error("Unexpected anonymous trip share CSV header");
    }
    return lines.slice(1).map((line) => {
      const row = splitCsvLine(line);
      if (row.length !== EXPECTED_COLUMNS.length || row[0] !== "1") {
        throw new Error("Invalid anonymous trip share CSV row");
      }
      return {
        schemaVersion: 1,
        tripIndex: Number(row[1]),
        tireId: row[2],
        distKm: Number(row[3]),
        evRatioPct: Number(row[4]),
        combKmPerL: parseOptionalNumber(row[5]),
        evKmPerKwh: parseOptionalNumber(row[6]),
        elecKwh: Number(row[7]),
        fuelL: Number(row[8]),
        durationSec: Number(row[9]),
        isEstimatedSplit: row[10] === "true",
        shareTag: row[11] === "" ? null : row[11],
      };
    });
  }

  global.DriveLogTripShare = {
    EXPECTED_COLUMNS,
    isAnonymousTripShareCsv,
    isAnonymousTripShareJson,
    parseJsonObject,
    parseJson,
    parseCsv,
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
