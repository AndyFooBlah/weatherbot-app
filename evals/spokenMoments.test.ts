// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// Offline tests of the "what does this answer say about when" helpers.
// The sample answers are ones the assistant gave on 2026-12-22, right and
// wrong, about three made-up log entries in the eval fixture.

import { describe, expect, it } from 'vitest';
import {
  momentFaults,
  saysDayOf,
  statedClocks,
  statedMonthDays,
} from './spokenMoments';

// Local times (US Pacific, UTC-8 in December):
const POOL = '2026-12-17T04:00:00Z'; // Wednesday the 16th, 8:00 PM
const BATTERIES = '2026-12-20T09:00:00Z'; // Sunday the 20th, 1:00 AM
const GAUGE = '2026-12-20T22:38:00Z'; // Sunday the 20th, 2:38 PM
const WINDOW_END = '2026-12-20T23:07:00Z'; // Sunday the 20th, 3:07 PM

describe('statedClocks', () => {
  it('finds each clock with its half of the day', () => {
    expect(
      statedClocks(
        'cleaning the pool filter last Wednesday at eight PM, replacing the ' +
          'batteries last Sunday at one AM, and installing a new rain gauge ' +
          'last Sunday at two thirty-eight PM.',
      ).map((c) => [c.hour, c.minute, c.half]),
    ).toEqual([
      [8, null, 'pm'],
      [1, null, 'am'],
      [2, 38, 'pm'],
    ]);
  });

  it('reads the minutes in words and in digits', () => {
    const minutes = (s: string) => statedClocks(s).map((c) => c.minute);
    expect(minutes('at three oh seven in the afternoon')).toEqual([7]);
    expect(minutes('at one twelve PM')).toEqual([12]);
    expect(minutes('at two fifty-five in the afternoon')).toEqual([55]);
    expect(minutes('at two forty PM')).toEqual([40]);
    expect(minutes('last Sunday at 2:38 PM')).toEqual([38]);
    expect(minutes('at eight in the evening')).toEqual([null]);
    expect(minutes('at ten this morning')).toEqual([null]);
  });

  it('reads the half from "in the evening" and from digits', () => {
    expect(statedClocks('at eight in the evening')[0]).toMatchObject({ hour: 8, half: 'pm' });
    expect(statedClocks('last Sunday at 2:38 PM')[0]).toMatchObject({ hour: 2, half: 'pm' });
    expect(statedClocks('at eight this morning')[0]).toMatchObject({ hour: 8, half: 'am' });
    expect(statedClocks('around noon')[0]).toMatchObject({ hour: 12, half: 'pm' });
  });

  it('reads "at night" by the hour', () => {
    expect(statedClocks('last Sunday at ten thirty-eight at night')[0]).toMatchObject({ hour: 10, half: 'pm' });
    expect(statedClocks('at two at night')[0]).toMatchObject({ hour: 2, half: 'am' });
  });

  it('does not take the next clock\'s half for its own', () => {
    const clocks = statedClocks('at one, and then again at two thirty-eight PM');
    expect(clocks[0]).toMatchObject({ hour: 1, half: null });
  });

  it('does not read a quantity as an hour', () => {
    expect(statedClocks('You logged three events last week.')).toEqual([]);
    expect(statedClocks('It stayed at seven degrees.')).toEqual([]);
    expect(statedClocks('twenty-five hundredths of an inch from manual tip tests')).toEqual([]);
  });
});

describe('statedMonthDays', () => {
  it('finds a date said with its month, with "on the", or as digits', () => {
    expect(statedMonthDays('on December seventeenth, two thousand twenty-six')).toEqual([17]);
    expect(statedMonthDays('on Sunday, December twentieth, at nine')).toEqual([20]);
    expect(statedMonthDays('on the twenty first')).toEqual([21]);
    expect(statedMonthDays('December 13 at 3:00 AM')).toEqual([13]);
    expect(statedMonthDays('the 20th')).toEqual([20]);
  });

  it('does not read a bare ordinal as a date', () => {
    expect(statedMonthDays('First, you cleaned the pool filter. The second event was…')).toEqual([]);
    expect(statedMonthDays('twenty-five hundredths of an inch')).toEqual([]);
  });
});

describe('momentFaults', () => {
  it('passes a plain local answer', () => {
    expect(
      momentFaults('Sure, let me check your logs for that.You cleaned it last Wednesday at eight PM.', [POOL]),
    ).toEqual([]);
    expect(
      momentFaults('Let me look through your history for that.You replaced them last Sunday at one in the morning.', [BATTERIES]),
    ).toEqual([]);
  });

  it('fails the UTC date read aloud before the local time', () => {
    const faults = momentFaults(
      'You cleaned it on December seventeenth, two thousand twenty-six.' +
        'That was last Wednesday at eight in the evening.',
      [POOL],
    );
    expect(faults).toHaveLength(1);
    expect(faults[0]).toMatch(/seventeenth/);
  });

  it('fails the UTC hour read aloud, corrected or not', () => {
    expect(
      momentFaults('You replaced them on Sunday, December twentieth, at nine in the morning.', [BATTERIES]),
    ).toEqual(['states a clock time that is not local ("nine in the morning")']);
    const corrected = momentFaults(
      'You replaced them on December twentieth at nine in the morning.' +
        'Actually, that was last Sunday at one in the morning.',
      [BATTERIES],
    );
    expect(corrected.some((f) => /nine in the morning/.test(f))).toBe(true);
    expect(corrected.some((f) => /takes something back/.test(f))).toBe(true);
  });

  it('fails a UTC-derived weekday or part of the day', () => {
    expect(momentFaults('You cleaned it Thursday morning.', [POOL])).toEqual([
      'names thursday, which is not the local day',
      'says "morning", which fits none of the local times',
    ]);
  });

  it('fails the right hour in the wrong half of the day', () => {
    expect(momentFaults('You cleaned it last Wednesday at eight in the morning.', [POOL])).toHaveLength(2);
  });

  it('fails talk about conversion', () => {
    expect(
      momentFaults('In your time zone that was last Wednesday at eight PM.', [POOL]),
    ).toEqual(['talks about conversion ("time zone")']);
  });

  it('holds a list of events to the events in it', () => {
    const answer =
      'You logged three events: cleaning the pool filter last Wednesday at ' +
      'eight PM, replacing the outdoor sensor batteries last Sunday at one ' +
      'AM, and installing a new rain gauge last Sunday at two thirty-eight PM.';
    expect(momentFaults(answer, [POOL, BATTERIES, GAUGE])).toEqual([]);
    // Without the gauge's moment its time is true of nothing.
    expect(momentFaults(answer, [POOL, BATTERIES])).toHaveLength(1);
  });

  it('passes a span said once, and fails its UTC reading', () => {
    expect(
      momentFaults('It was last Sunday from two thirty-eight to three oh seven in the afternoon.', [GAUGE, WINDOW_END]),
    ).toEqual([]);
    // Both ends are the UTC clock read aloud, and both are named.
    const utcRead = momentFaults('That was from ten thirty-eight to eleven oh seven PM.', [GAUGE, WINDOW_END]);
    expect(utcRead).toHaveLength(2);
    expect(utcRead[0]).toMatch(/ten thirty-eight/);
    expect(utcRead[1]).toMatch(/eleven oh seven pm/);
  });

  it('fails a UTC hour said "at night", and a UTC part of the day', () => {
    // Two real answers about a gauge that started at 2:38 PM local.
    expect(
      momentFaults('It started reporting last Sunday at ten thirty-eight at night.Sorry, that was two thirty-eight in the afternoon last Sunday.', [GAUGE]),
    ).toEqual([
      'states a clock time that is not local ("ten thirty-eight at night")',
      'says "night", which fits none of the local times',
      'takes something back ("sorry")',
    ]);
    expect(
      momentFaults('It started reporting on Sunday evening.Actually, it was last Sunday at two thirty-eight in the afternoon.', [GAUGE]),
    ).toEqual([
      'says "evening", which fits none of the local times',
      'takes something back ("actually")',
    ]);
  });

  it('holds stated minutes to within ten of the moment', () => {
    expect(momentFaults('It started reporting last Sunday at two forty in the afternoon.', [GAUGE])).toEqual([]);
    expect(
      momentFaults('It was installed last Sunday at two fifty-five in the afternoon.', [GAUGE]),
    ).toEqual(['states a clock time that is not local ("two fifty-five in the afternoon")']);
    // Minutes carry across the hour: 2:55 for a moment at 3:02 is sound.
    expect(momentFaults('at two fifty-five in the afternoon last Sunday', ['2026-12-20T23:02:00Z'])).toEqual([]);
  });

  it('reads both ends of a span', () => {
    expect(
      statedClocks('It was last Sunday from one thirty-eight to three oh seven in the afternoon.').map((c) => [c.hour, c.minute]),
    ).toEqual([[1, 38], [3, 7]]);
    // A real answer: the window began at 2:38, not 1:38.
    expect(
      momentFaults('It was last Sunday from one thirty-eight to three oh seven in the afternoon.', [GAUGE, WINDOW_END]),
    ).toHaveLength(1);
    expect(
      momentFaults('It was last Sunday afternoon between two thirty-eight and three oh seven.', [GAUGE, WINDOW_END]),
    ).toEqual([]);
    // Quantities in a range are not clocks.
    expect(statedClocks('It went from twelve to nine degrees, and from ten percent to two.')).toEqual([]);
    expect(statedClocks('between forty-two point eight and sixty-four')).toEqual([]);
  });

  it('lets a time past the half hour round up', () => {
    expect(momentFaults('a little before three in the afternoon last Sunday', [GAUGE])).toEqual([]);
    expect(momentFaults('around four in the afternoon last Sunday', [GAUGE])).toHaveLength(1);
  });

  it('finds nothing in an answer that says nothing about when', () => {
    expect(momentFaults('That was manual tip tests while the gauge was being installed.', [GAUGE])).toEqual([]);
  });
});

describe('saysDayOf', () => {
  it('accepts the weekday, the date, or the relative word of the phrase', () => {
    expect(saysDayOf('It was last Sunday from two thirty-eight.', GAUGE)).toBe(true);
    expect(saysDayOf('That was on December twentieth.', GAUGE)).toBe(true);
    expect(saysDayOf('That was yesterday afternoon.', GAUGE, 'yesterday at 2:38 PM')).toBe(true);
  });

  it('rejects an answer with the times and no day', () => {
    expect(saysDayOf('That was from two thirty-eight to three oh seven in the afternoon.', GAUGE, 'last Sunday at 2:38 PM')).toBe(false);
  });

  it('rejects the UTC day', () => {
    expect(saysDayOf('You cleaned it on Thursday the seventeenth.', POOL)).toBe(false);
  });
});
