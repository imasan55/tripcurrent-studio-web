"use strict";

const DriveLogTimeline = (() => {
  function lowerBound(list, elapsedMs, time) {
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (time(list[middle]) < elapsedMs) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  const pointTime = point => point[0];
  const rowTime = row => row.elapsedMs;
  const boundary = marker => /^TRIP_END(?:\||$)|^REC_SIGNAL_BOUNDARY$/.test(marker);

  function plotWindow(channel, window, decodedRows, maxGapMs) {
    if (!window) return channel;
    const { startMs, endMs, segment } = window;
    let points;
    let intervalMs = channel.intervalMs;
    if (decodedRows?.length && Object.hasOwn(decodedRows[0], channel.key)) {
      points = [];
      intervalMs = 1000;
      let previousAt = null;
      let continuity = 0;
      for (let i = lowerBound(decodedRows, startMs, rowTime); i < decodedRows.length; i++) {
        const row = decodedRows[i];
        if (row.elapsedMs > endMs) break;
        if (row.segment !== segment) continue;
        const value = row[channel.key];
        if (row.markers?.some(boundary) || !Number.isFinite(value)) {
          previousAt = null;
          continue;
        }
        if (previousAt === null || row.elapsedMs - previousAt > maxGapMs) continuity++;
        points.push([row.elapsedMs, value, continuity, row.segment]);
        previousAt = row.elapsedMs;
      }
    } else {
      const first = lowerBound(channel.points, startMs, pointTime);
      let last = first;
      while (last < channel.points.length && channel.points[last][0] <= endMs) last++;
      points = channel.points.slice(first, last).filter(point => point[3] === segment);
    }
    let min = Infinity;
    let max = -Infinity;
    for (const [, value] of points) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    return { ...channel, points, intervalMs, min: points.length ? min : null, max: points.length ? max : null };
  }

  function readAt(channel, elapsedMs) {
    const index = lowerBound(channel.points, elapsedMs, pointTime);
    const next = channel.points[index];
    const previous = channel.points[index - 1];
    // Allow a small difference between the chart's cursor and its timestamped sample.
    const nearest = !previous || (next && next[0] - elapsedMs < elapsedMs - previous[0]) ? next : previous;
    return nearest && Math.abs(nearest[0] - elapsedMs) <= 750 ? nearest[1] : null;
  }

  return { plotWindow, readAt };
})();

if (typeof module === "object" && module.exports) module.exports = DriveLogTimeline;
