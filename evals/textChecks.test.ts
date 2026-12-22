// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// Offline tests of the pure helpers the corpus checks rest on. A check
// that cannot fail is worse than no check: these pin what the helpers see.

import { describe, expect, it } from 'vitest';
import { namedDays, splitSeries } from './harness';

describe('namedDays', () => {
  it('finds a weekday', () => {
    expect(namedDays('The chart only goes back to Friday evening.')).toEqual({
      weekdays: ['friday'],
      monthDays: [],
    });
  });

  it('finds a day of the month said as an ordinal', () => {
    expect(namedDays('though the chart only goes back to December nineteenth.').monthDays).toEqual([19]);
    expect(namedDays('back to the twenty-first').monthDays).toEqual([21]);
    expect(namedDays('back to the twenty first').monthDays).toEqual([21]);
    expect(namedDays('since the 3rd').monthDays).toEqual([3]);
    expect(namedDays('since December 19').monthDays).toEqual([19]);
  });

  it('does not read "twenty-first" as "first" too', () => {
    expect(namedDays('the twenty-first').monthDays).not.toContain(1);
    expect(namedDays('the thirty-first').monthDays).toEqual([31]);
  });

  it('finds nothing in an answer that gives only a length and figures', () => {
    expect(
      namedDays(
        'It stayed between forty-one and sixty-four degrees. The chart only ' +
          'shows the last three days of it.',
      ),
    ).toEqual({ weekdays: [], monthDays: [] });
  });

  it('is not fooled by "second" inside another word', () => {
    expect(namedDays('It took a few seconds.').monthDays).toEqual([]);
  });
});

describe('splitSeries', () => {
  const summaryRow = {
    observed_at: null,
    sensor_id: 'AA:BB:CC:DD:EE:FF:tempf',
    display_name: 'Outdoor temperature',
    value: null,
    basis: 'estimated',
    series: {
      points: 300,
      points_returned: 2,
      truncated: true,
      hours_returned: 1.5,
      lowest: 41.2,
      lowest_at_utc: '2026-03-01T14:55:00Z',
      lowest_basis: 'measured',
      highest: 52.7,
      highest_at_utc: '2026-03-01T22:00:00Z',
      highest_basis: 'estimated',
      hours_estimated: 3,
      note: null,
    },
  };
  const rows = [
    summaryRow,
    { observed_at: '2026-03-01T22:00:00Z', sensor_id: 'AA:BB:CC:DD:EE:FF:tempf', value: 52.1, basis: 'estimated', min_in_hour: 51.4, max_in_hour: 52.7 },
    { observed_at: '2026-03-01T23:00:00Z', sensor_id: 'AA:BB:CC:DD:EE:FF:tempf', value: 50.3, basis: 'measured', min_in_hour: null, max_in_hour: null },
  ];

  it('tells the summary row from the points by its null time', () => {
    const { summaries, points } = splitSeries(rows);
    expect(summaries).toHaveLength(1);
    expect(points.map((p) => p.value)).toEqual([52.1, 50.3]);
  });

  it('reads the summary', () => {
    const [s] = splitSeries(rows).summaries;
    expect(s).toMatchObject({
      displayName: 'Outdoor temperature',
      basis: 'estimated',
      points: 300,
      pointsReturned: 2,
      truncated: true,
      hoursReturned: 1.5,
      lowest: 41.2,
      highest: 52.7,
      highestBasis: 'estimated',
      hoursEstimated: 3,
      note: null,
    });
  });

  it('keeps an estimated hour\'s own lowest and highest on its point', () => {
    const [p] = splitSeries(rows).points;
    expect(p).toMatchObject({ basis: 'estimated', minInHour: 51.4, maxInHour: 52.7 });
  });

  it('reads a summary that arrives as a JSON string', () => {
    const [s] = splitSeries([{ ...summaryRow, series: JSON.stringify(summaryRow.series) }]).summaries;
    expect(s.points).toBe(300);
  });

  it('reads a sensor with nothing: no points, and the reason', () => {
    const { summaries, points } = splitSeries([
      {
        observed_at: null,
        sensor_id: 'AA:BB:CC:DD:EE:FF:winddir',
        display_name: 'Outdoor wind direction',
        value: null,
        basis: 'none',
        series: { points: 0, points_returned: 0, truncated: false, lowest: null, highest: null, hours_estimated: 0, note: 'The vane does not follow the wind.' },
      },
    ]);
    expect(points).toEqual([]);
    expect(summaries[0]).toMatchObject({ basis: 'none', points: 0, lowest: null, note: 'The vane does not follow the wind.' });
  });
});
