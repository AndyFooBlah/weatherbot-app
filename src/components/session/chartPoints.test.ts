// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0

import { describe, expect, it } from 'vitest';
import { thinByTime, toChartPoints } from './chartPoints';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-03-01T08:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

/** A summary row as observations_in_range gives it: no time, no value. */
const summary = {
  observed_at: null,
  value: null,
  display_name: 'Outdoor temperature',
  unit: '°F',
  basis: 'estimated',
  series: { points: 0, truncated: false, lowest: 41.2, highest: 52.7 },
};

/** Two hours of five-minute readings, three hours the record estimated
 * (one point each), then one more measured hour. */
function mixedSeries(): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [summary];
  for (let m = 0; m < 120; m += 5) {
    rows.push({ observed_at: iso(T0 + m * 60_000), value: 50 + m / 60, basis: 'measured' });
  }
  for (let h = 2; h < 5; h++) {
    rows.push({
      observed_at: iso(T0 + h * HOUR),
      value: 52 + (h - 2),
      basis: 'estimated',
      min_in_hour: 51.5 + (h - 2),
      max_in_hour: 52.6 + (h - 2),
    });
  }
  for (let m = 0; m < 60; m += 5) {
    rows.push({ observed_at: iso(T0 + 5 * HOUR + m * 60_000), value: 55, basis: 'measured' });
  }
  return rows;
}

describe('toChartPoints', () => {
  it('drops the summary row and keeps every point', () => {
    const points = toChartPoints(mixedSeries(), 'observed_at', 'value');
    expect(points).toHaveLength(24 + 3 + 12);
    expect(points[0]).toEqual({ t: T0, v: 50 });
  });

  it('gives an estimated hour one point at the hour, at its value', () => {
    const points = toChartPoints(mixedSeries(), 'observed_at', 'value');
    const estimated = points.filter((p) => p.t >= T0 + 2 * HOUR && p.t < T0 + 5 * HOUR);
    expect(estimated).toEqual([
      { t: T0 + 2 * HOUR, v: 52 },
      { t: T0 + 3 * HOUR, v: 53 },
      { t: T0 + 4 * HOUR, v: 54 },
    ]);
    // Not a spike: the point is the hour's value, never its highest.
    expect(estimated.map((p) => p.v)).not.toContain(52.6);
  });

  it('leaves no stretch of an estimated span without a point', () => {
    const points = toChartPoints(mixedSeries(), 'observed_at', 'value');
    const gaps = points.slice(1).map((p, i) => p.t - points[i].t);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(HOUR);
  });

  it('is in time order whatever order the rows came in', () => {
    const points = toChartPoints(mixedSeries().reverse(), 'observed_at', 'value');
    expect(points.every((p, i) => i === 0 || p.t >= points[i - 1].t)).toBe(true);
  });

  it('returns nothing to draw for a sensor that has only its summary row', () => {
    expect(toChartPoints([summary], 'observed_at', 'value')).toEqual([]);
  });

  it('skips a point whose value is missing or not a number', () => {
    const rows = [
      { observed_at: iso(T0), value: null },
      { observed_at: iso(T0 + 1), value: '51.2' },
      { observed_at: iso(T0 + 2), value: 51.2 },
    ];
    expect(toChartPoints(rows, 'observed_at', 'value')).toEqual([{ t: T0 + 2, v: 51.2 }]);
  });
});

describe('thinByTime', () => {
  it('leaves a short series alone', () => {
    const points = toChartPoints(mixedSeries(), 'observed_at', 'value');
    expect(thinByTime(points, 500)).toBe(points);
  });

  it('keeps the hourly points of an estimated span when a long series is thinned', () => {
    // A week: six measured days of five-minute readings around one day
    // the record estimated, hour by hour.
    const points: Array<{ t: number; v: number }> = [];
    for (let h = 0; h < 7 * 24; h++) {
      const estimated = h >= 72 && h < 96;
      if (estimated) points.push({ t: T0 + h * HOUR, v: 40 });
      else for (let m = 0; m < 60; m += 5) points.push({ t: T0 + h * HOUR + m * 60_000, v: 50 });
    }
    const thinned = thinByTime(points, 500);
    expect(thinned.length).toBeLessThanOrEqual(501);
    // Thinning by position (one in four) would keep 6 of the 24 hours.
    // By time, an hourly point is lost only where it shares a slice (about
    // twenty minutes here) with the measured point just before it.
    expect(thinned.filter((p) => p.v === 40).length).toBeGreaterThanOrEqual(23);
    expect(thinned[0]).toBe(points[0]);
    expect(thinned[thinned.length - 1]).toBe(points[points.length - 1]);
    const gaps = thinned.slice(1).map((p, i) => p.t - thinned[i].t);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(HOUR + 25 * 60_000);
  });
});

describe('buckets', () => {
  /** A week of hourly buckets, as observations_in_range gives a long
   * window: value is the hour's average, with its lowest and highest. */
  function hourlyBuckets(hours: number): Record<string, unknown>[] {
    const rows: Record<string, unknown>[] = [
      { ...summary, series: { points: hours, bucket_hours: 1, truncated: false } },
    ];
    for (let h = 0; h < hours; h++) {
      rows.push({
        observed_at: iso(T0 + h * HOUR),
        value: 50,
        basis: 'measured',
        min_in_hour: null,
        max_in_hour: null,
        // One hour of the week held a peak.
        bucket: { hours: 1, low: 49, high: h === 100 ? 64.4 : 51 },
      });
    }
    return rows;
  }

  it('carries each bucket\'s lowest and highest', () => {
    const points = toChartPoints(hourlyBuckets(168), 'observed_at', 'value');
    expect(points).toHaveLength(168);
    expect(points[0]).toEqual({ t: T0, v: 50, lo: 49, hi: 51 });
    expect(Math.max(...points.map((p) => p.hi ?? -Infinity))).toBe(64.4);
  });

  it('gives a gust bucket its highest only', () => {
    const points = toChartPoints(
      [
        { observed_at: iso(T0), value: 31.99, bucket: { hours: 2, high: 31.99 } },
        { observed_at: iso(T0 + 2 * HOUR), value: 12, bucket: { hours: 2, high: 12 } },
      ],
      'observed_at',
      'value',
    );
    expect(points[0]).toEqual({ t: T0, v: 31.99, hi: 31.99 });
  });

  it('leaves a reading and an estimated hour without a range, as before', () => {
    const rows = mixedSeries().map((r) => ({ ...r, bucket: null }));
    const points = toChartPoints(rows, 'observed_at', 'value');
    expect(points.every((p) => p.lo === undefined && p.hi === undefined)).toBe(true);
    expect(points).toEqual(toChartPoints(mixedSeries(), 'observed_at', 'value'));
  });

  it('keeps the peak when buckets are thinned', () => {
    const points = toChartPoints(hourlyBuckets(1000), 'observed_at', 'value');
    const thinned = thinByTime(points, 100);
    expect(thinned.length).toBeLessThanOrEqual(101);
    expect(Math.max(...thinned.map((p) => p.hi ?? -Infinity))).toBe(64.4);
    expect(Math.min(...thinned.map((p) => p.lo ?? Infinity))).toBe(49);
    // The points handed in are not changed.
    expect(points[100].hi).toBe(64.4);
    expect(points[0].hi).toBe(51);
  });
});
