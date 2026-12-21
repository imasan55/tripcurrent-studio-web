"use strict";

const DriveLogUnits = (() => {
  // Physical constants match Android's UnitConverter. Imported efficiency is a ratio,
  // so even an unusually high measured km/L value remains a ratio.
  const KM_PER_MILE = 1.609344;
  const LITERS_PER_US_GALLON = 3.785411784;
  const LITERS_PER_UK_GALLON = 4.54609;
  const distance = value => value / KM_PER_MILE;
  const gallons = value => value / LITERS_PER_US_GALLON;
  const per100Km = value => value > 0 ? 100 / value : null;
  const miles = {
    "km": ["mi", distance],
    "km/h": ["mph", distance],
    "km/kWh": ["mi/kWh", distance],
  };
  const presets = {
    jp: {},
    metric: { "km/L": ["L/100 km", per100Km], "km/kWh": ["kWh/100 km", per100Km] },
    us: {
      ...miles,
      "L": ["US gal", gallons],
      "L/h": ["US gal/h", gallons],
      "°C": ["°F", value => value * 9 / 5 + 32],
      "km/L": ["mpg US", value => distance(value) * LITERS_PER_US_GALLON],
    },
    uk: { ...miles, "km/L": ["mpg UK", value => distance(value) * LITERS_PER_UK_GALLON] },
  };

  const preset = (value, fallback = "jp") => Object.hasOwn(presets, value) ? value : Object.hasOwn(presets, fallback) ? fallback : "jp";
  const converter = (unit, region) => {
    const selected = presets[preset(region)];
    return Object.hasOwn(selected, unit) ? selected[unit] : null;
  };

  function unitLabel(unit, region) {
    return converter(unit, region)?.[0] ?? unit;
  }

  function value(number, unit, region) {
    if (!Number.isFinite(number) || (number < 0 && (unit === "km/L" || unit === "km/kWh"))) return null;
    const change = converter(unit, region);
    const converted = change ? change[1](number) : number;
    return Number.isFinite(converted) ? converted : null;
  }

  return { preset, unitLabel, value };
})();

if (typeof module === "object" && module.exports) module.exports = DriveLogUnits;
