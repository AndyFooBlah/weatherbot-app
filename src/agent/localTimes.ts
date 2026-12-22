// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// The local wording of every timestamp a tool returns, put into the row
// itself, beside the timestamp — part of the agent core (see types.ts): no
// browser/React/Firebase imports.
//
// Why. The tools speak UTC, in and out, and that stays. The rule used to
// be that the model passes a timestamp through describe_time before it
// says when something happened. It mostly did. But a Live model starts
// speaking from the row it has just been given, and in about one answer
// in ten (six in ten for some questions) it read the UTC date or hour
// aloud first — "on December twentieth at nine in the morning" for one in
// the morning — sometimes correcting itself a sentence later, sometimes
// not. Three tools in a row had this fault, and rewording the rule moved
// its rate without ending it. What ended it elsewhere was changing what
// the model is handed. So the dispatcher now does the describe_time step
// itself, with the same nl2time code, before the model sees the row:
//
//   { "occurred_at": "2026-12-17T04:00:00Z", ... }
//     becomes
//   { "occurred_at_local": "last Wednesday at 8:00 PM",
//     "occurred_at": "2026-12-17T04:00:00Z", ... }
//
// The right words are then in the row the answer is formed from, and they
// come first. The UTC value stays after them, for the next tool call: asked
// "what was the temperature when I cleaned the pool filter?", the model
// passes it on, and without it two answers in ten invented a window.
//
// One exception, also measured. The times of a series' lowest and highest
// are only ever said, and that row is recalled from far back in a long
// result ("what time was it most humid?" after a chart). With the UTC
// value still there, 4 of 27 such answers read it aloud ("forty minutes
// past midnight on Monday" for Sunday at 4:40 PM); with it gone, 0 of 22.
// There the local wording replaces the UTC value.

import { describeTimeTool } from './nl2timeTools';

/** A UTC instant as the tools return it: ISO 8601 with a Z or an offset. */
const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

/** Rows past this many in one result are left as they are: nobody says a
 * hundred times aloud, and the result has to stay small. The points of a
 * series do not count: a second sensor's summary row comes after all of
 * the first one's points, and it must still get its local times. */
const MAX_ROWS = 100;

const MAX_DEPTH = 3;

/** Bookkeeping stamps: when a row was written, not when anything
 * happened. Left without a local wording, so that "last Wednesday at 8:01
 * PM" (when the note was typed) cannot be said for "last Wednesday at
 * 8:00 PM" (when the thing was done) — or for a plan logged ahead of time. */
const BOOKKEEPING = new Set(['created_at', 'updated_at']);

/** Timestamps that are only ever said, never passed to another tool: the
 * local wording REPLACES them (see the note at the top of this file). */
const SAY_ONLY = new Set(['lowest_at_utc', 'highest_at_utc']);

/** The name of the field that carries a timestamp field's local wording:
 * occurred_at → occurred_at_local, min_at_utc → min_at_local,
 * from_ts → from_local. */
export const localFieldName = (key: string): string =>
  `${key.replace(/_(?:utc|ts)$/, '')}_local`;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const isObject = (v: Json): v is { [k: string]: Json } =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** One object with a `…_local` field put before each timestamp field (in
 * place of it, for a say-only one). Returns the same object when there is
 * nothing to add. */
const annotate = (
  row: { [k: string]: Json },
  now: Date | undefined,
  depth: number,
): { [k: string]: Json } => {
  let changed = false;
  const out: { [k: string]: Json } = {};
  for (const [key, value] of Object.entries(row)) {
    if (
      typeof value === 'string' &&
      ISO_INSTANT.test(value) &&
      !key.endsWith('_local') &&
      !BOOKKEEPING.has(key)
    ) {
      const name = localFieldName(key);
      let described = false;
      if (!(name in row)) {
        try {
          out[name] = describeTimeTool(value, now)[0].text;
          described = true;
          changed = true;
        } catch {
          // Not an instant nl2time can read: leave the field alone.
        }
      }
      if (!(described && SAY_ONLY.has(key))) out[key] = value;
    } else if (isObject(value) && depth < MAX_DEPTH) {
      const inner = annotate(value, now, depth + 1);
      if (inner !== value) changed = true;
      out[key] = inner;
    } else {
      out[key] = value;
    }
  }
  return changed ? out : row;
};

/** A point of a series: one of hundreds of rows, each with its own
 * observed_at. They are drawn, not spoken; when the model does want to
 * say when a point was, describe_time is still there. The series' summary
 * row (observed_at null, a `series` object) is annotated like any row. */
const isSeriesPoint = (tool: string, row: { [k: string]: Json }): boolean =>
  tool === 'observations_in_range' && !isObject(row.series ?? null);

/**
 * A tool result's text parts (one JSON row each, or one JSON array), with
 * the local wording added beside every timestamp. A part that is not JSON,
 * or that has no timestamp, comes back byte for byte as it went in. This
 * never throws: a tool result must reach the model whatever happens here.
 */
export function withLocalTimes(
  tool: string,
  parts: string[],
  now?: Date,
): string[] {
  // ask_data returns a query result in its own shape (columns, and rows
  // of {value}), whatever the generated SQL selected. It is left exactly
  // as it comes; the prompt keeps describe_time for its timestamps.
  if (tool === 'ask_data') return parts;
  let rows = 0;
  return parts.map((part) => {
    if (rows >= MAX_ROWS) return part;
    const first = part.trimStart()[0];
    if (first !== '{' && first !== '[') return part;
    try {
      const parsed = JSON.parse(part) as Json;
      if (isObject(parsed)) {
        if (isSeriesPoint(tool, parsed)) return part;
        rows += 1;
        const out = annotate(parsed, now, 0);
        return out === parsed ? part : JSON.stringify(out);
      }
      if (Array.isArray(parsed)) {
        let changed = false;
        const out = parsed.map((item) => {
          if (!isObject(item) || rows >= MAX_ROWS) return item;
          if (isSeriesPoint(tool, item)) return item;
          rows += 1;
          const annotated = annotate(item, now, 0);
          if (annotated !== item) changed = true;
          return annotated;
        });
        return changed ? JSON.stringify(out) : part;
      }
      return part;
    } catch {
      return part;
    }
  });
}
