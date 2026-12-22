// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// The points a time-series chart draws, taken from tool result rows. Kept
// apart from the chart component so it can be tested without rendering.
//
// observations_in_range returns, for each sensor, a SUMMARY row (no time,
// no value) ahead of its points. For the house's outdoor weather the
// points are mixed in cadence: one for each house reading (about every
// five minutes) where the house measured the hour, and ONE for an hour the
// best-estimate record filled in. The chart's x axis is time, so an
// estimated hour is drawn as a stretch of line at that hour's value: not
// as a spike, and not as a gap.

export interface ChartPoint {
  /** Milliseconds since the epoch. */
  t: number;
  v: number;
}

/** Rows to points: every row with a time and a number, in time order.
 * A summary row (null time and value) and a row with no value drop out. */
export function toChartPoints(
  rows: Record<string, unknown>[],
  xField: string,
  yField: string,
): ChartPoint[] {
  const points: ChartPoint[] = [];
  for (const row of rows) {
    const x = row[xField];
    const y = row[yField];
    const t = typeof x === 'string' ? new Date(x).getTime() : NaN;
    if (!Number.isFinite(t) || typeof y !== 'number' || !Number.isFinite(y)) {
      continue;
    }
    points.push({ t, v: y });
  }
  // Rows come sorted by sensor and then time. For the one series a chart
  // is asked for that is time order already; sorting keeps the line from
  // doubling back if a result ever arrives otherwise.
  return points.sort((a, b) => a.t - b.t);
}

/** Thin a long series for drawing. Points are kept by TIME, not by
 * position: the span is cut into `maxPoints` equal slices and the first
 * point of each slice is kept, with the last point of all. Thinning by
 * position would keep one point in N, which in a mixed series drops most
 * of the hourly points and leaves the measured stretches untouched. */
export function thinByTime(points: ChartPoint[], maxPoints = 500): ChartPoint[] {
  if (points.length <= maxPoints) return points;
  const first = points[0].t;
  const span = points[points.length - 1].t - first;
  if (span <= 0) return points.slice(0, maxPoints);
  const kept: ChartPoint[] = [];
  let lastSlice = -1;
  for (const p of points) {
    const slice = Math.min(
      maxPoints - 1,
      Math.floor(((p.t - first) / span) * maxPoints),
    );
    if (slice !== lastSlice) {
      kept.push(p);
      lastSlice = slice;
    }
  }
  const end = points[points.length - 1];
  if (kept[kept.length - 1] !== end) kept.push(end);
  return kept;
}
