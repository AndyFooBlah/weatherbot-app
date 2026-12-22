// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0

import { describe, expect, it } from 'vitest';
import { localFieldName, withLocalTimes } from './localTimes';
import { describeTimeTool } from './nl2timeTools';

// A fixed "now" (a Tuesday morning, US Pacific) so the wording is stable.
const NOW = new Date('2026-12-22T16:00:00Z');
const say = (iso: string) => describeTimeTool(iso, NOW)[0].text;
const one = (tool: string, row: unknown) =>
  JSON.parse(withLocalTimes(tool, [JSON.stringify(row)], NOW)[0]);

describe('localFieldName', () => {
  it('drops a _utc or _ts ending before adding _local', () => {
    expect(localFieldName('occurred_at')).toBe('occurred_at_local');
    expect(localFieldName('min_at_utc')).toBe('min_at_local');
    expect(localFieldName('from_ts')).toBe('from_local');
    expect(localFieldName('gauge_first_reading_at')).toBe('gauge_first_reading_at_local');
  });
});

describe('withLocalTimes', () => {
  it('puts the local wording BEFORE the timestamp it describes', () => {
    const out = one('list_events', {
      event_id: 7,
      occurred_at: '2026-12-17T04:00:00Z',
      note: 'Cleaned the pool filter',
    });
    expect(Object.keys(out)).toEqual(['event_id', 'occurred_at_local', 'occurred_at', 'note']);
    // Stored on the 17th in UTC; it happened on the evening of the 16th.
    expect(out.occurred_at_local).toBe(say('2026-12-17T04:00:00Z'));
    expect(out.occurred_at_local).toMatch(/wednesday/i);
    expect(out.occurred_at_local).toMatch(/8(:00)? ?pm/i);
    expect(out.occurred_at).toBe('2026-12-17T04:00:00Z');
  });

  it('describes every timestamp of a row, whatever the tool', () => {
    const rain = one('rain_total', {
      rain_inches: 0.22,
      last_rain_at: '2026-12-21T16:25:00Z',
      gauge_first_reading_at: '2026-12-20T22:38:00Z',
      gauge_notes: null,
    });
    expect(rain.last_rain_at_local).toBe(say('2026-12-21T16:25:00Z'));
    expect(rain.gauge_first_reading_at_local).toBe(say('2026-12-20T22:38:00Z'));
    const window = one('list_rain_exclusions', {
      from_ts: '2026-12-20T22:38:00Z',
      to_ts: '2026-12-20T23:07:00Z',
      reason: 'manual tip tests',
    });
    expect(Object.keys(window)).toEqual(['from_local', 'from_ts', 'to_local', 'to_ts', 'reason']);
    const summary = one('summarize_period', {
      min_value: 40.5,
      min_at_utc: '2026-12-21T13:55:00Z',
      max_value: 52.7,
      max_at_utc: '2026-12-21T19:55:00Z',
    });
    expect(summary.min_at_local).toBe(say('2026-12-21T13:55:00Z'));
    expect(summary.max_at_local).toBe(say('2026-12-21T19:55:00Z'));
  });

  it('gives a series summary the local times of its extremes, and only those', () => {
    const out = one('observations_in_range', {
      observed_at: null,
      value: null,
      series: {
        lowest: 72,
        lowest_at_utc: '2026-12-20T15:10:00Z',
        highest: 95,
        highest_at_utc: '2026-12-21T00:40:00Z',
      },
    });
    // Stored as 00:40 on Monday the 21st in UTC: Sunday afternoon here.
    // The UTC value is gone, so there is nothing else to read a time from.
    expect(Object.keys(out.series)).toEqual([
      'lowest', 'lowest_at_local', 'highest', 'highest_at_local',
    ]);
    expect(out.series.highest_at_local).toBe(say('2026-12-21T00:40:00Z'));
    expect(out.series.highest_at_local).toMatch(/sunday/i);
    expect(JSON.stringify(out)).not.toContain('2026-12-21T00:40');
  });

  it('reaches the summary of a second sensor, after hundreds of points', () => {
    const summary = (name: string) =>
      JSON.stringify({
        observed_at: null,
        display_name: name,
        value: null,
        series: { highest: 60, highest_at_utc: '2026-12-21T19:55:00Z' },
      });
    const points = Array.from({ length: 300 }, (_, i) =>
      JSON.stringify({
        observed_at: new Date(Date.UTC(2026, 11, 21, 8, 5 * i)).toISOString(),
        value: 50,
      }),
    );
    const parts = [summary('Outdoor'), ...points, summary('Garage'), ...points];
    const out = withLocalTimes('observations_in_range', parts, NOW);
    const second = JSON.parse(out[301]);
    expect(second.display_name).toBe('Garage');
    expect(second.series.highest_at_local).toBe(say('2026-12-21T19:55:00Z'));
    expect('highest_at_utc' in second.series).toBe(false);
    // The points come back byte for byte.
    expect(out[1]).toBe(parts[1]);
    expect(out[302]).toBe(parts[302]);
  });

  it('keeps the UTC value where it may be passed on to another tool', () => {
    const out = one('summarize_period', { max_value: 52.7, max_at_utc: '2026-12-21T19:55:00Z' });
    expect(Object.keys(out)).toEqual(['max_value', 'max_at_local', 'max_at_utc']);
  });

  it('leaves the points of a series byte for byte as they came', () => {
    const point = '{"observed_at":"2026-12-21T19:55:00Z","value":52.70,"series":null}';
    expect(withLocalTimes('observations_in_range', [point], NOW)).toEqual([point]);
  });

  it('returns a part with no timestamp unchanged, to the byte', () => {
    const parts = [
      '{"value":64.380,"unit":"°F","notes":null}',
      'not json at all',
      '',
      '{"when":"2026-12-17","at":"8 PM"}',
    ];
    expect(withLocalTimes('latest_observation', parts, NOW)).toEqual(parts);
  });

  it('does not describe a field that is already local, or describe twice', () => {
    const row = {
      occurred_at_local: 'already here',
      occurred_at: '2026-12-17T04:00:00Z',
    };
    expect(one('list_events', row)).toEqual(row);
  });

  it('gives no local wording to when a row was written', () => {
    // A plan logged ahead of time: written this morning, happening tonight.
    const out = one('list_events', {
      occurred_at: '2026-12-23T05:00:00Z',
      note: 'refill the bird feeder',
      created_at: '2026-12-22T15:00:00Z',
    });
    expect(Object.keys(out)).toEqual(['occurred_at_local', 'occurred_at', 'note', 'created_at']);
    expect(out.occurred_at_local).toMatch(/9 ?pm/i);
  });

  it('handles a result that is one JSON array', () => {
    const out = JSON.parse(
      withLocalTimes(
        'list_events',
        [JSON.stringify([{ t: '2026-12-17T04:00:00Z' }, { t: '2026-12-20T09:00:00Z' }])],
        NOW,
      )[0],
    );
    expect(out[0].t_local).toBe(say('2026-12-17T04:00:00Z'));
    expect(out[1].t_local).toBe(say('2026-12-20T09:00:00Z'));
  });

  it('leaves a free-form query result exactly as it came', () => {
    const part = JSON.stringify({
      query_result: { columns: [{ name: 't' }], rows: [{ values: [{ value: '2026-12-17T04:00:00Z' }] }] },
      generated_at: '2026-12-22T15:00:00Z',
    });
    expect(withLocalTimes('ask_data', [part], NOW)).toEqual([part]);
  });

  it('stops after a hundred rows', () => {
    const parts = Array.from({ length: 120 }, () => '{"occurred_at":"2026-12-17T04:00:00Z"}');
    const out = withLocalTimes('list_events', parts, NOW);
    expect(out.filter((p) => p.includes('occurred_at_local'))).toHaveLength(100);
    expect(out[119]).toBe(parts[119]);
  });

  it('reads timestamps with fractions and offsets, and nothing else', () => {
    const out = one('list_events', {
      last_seen_at: '2026-12-22T12:56:24.892233Z',
      with_offset: '2026-12-22T04:56:24-08:00',
      a_date: '2026-12-22',
      a_number: 20261222,
      a_note: 'at 2026-12-22T04:56:24Z we tested',
    });
    expect(out.last_seen_at_local).toBeTypeOf('string');
    expect(out.with_offset_local).toBeTypeOf('string');
    expect(Object.keys(out)).not.toContain('a_date_local');
    expect(Object.keys(out)).not.toContain('a_number_local');
    expect(Object.keys(out)).not.toContain('a_note_local');
  });
});
