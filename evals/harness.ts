// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// Shared helpers for agent eval cases (P1b spike — weatherbot-app#22).
//
// Grading philosophy (data correctness first):
//   1. Trajectory checks via agentevals — did the agent use the right
//      tools? (trajectorySuperset: the actual trajectory must contain at
//      least the reference tools.)
//   2. Ground truth via DIRECT curated-tool calls against the same eval
//      toolbox — the curated tools are deterministic SQL we already
//      trust, so the harness needs no separate Postgres client, and
//      expected values can never go stale (computed at eval time).
//   3. Spoken-number matching: the voice bot says "eighty-seven point
//      four", not "87.4" — numberVariants() generates the acceptable
//      spoken/digit forms for an expected value.

import { createTrajectoryMatchEvaluator } from 'agentevals';
import type { TraceEvent } from './driver';

// ─── Trace → OpenAI-style messages (agentevals input format) ───────────

export interface OpenAIMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: Array<{
    function: { name: string; arguments: string };
  }>;
}

export function toOpenAIMessages(events: TraceEvent[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  for (const e of events) {
    if (e.type === 'user') out.push({ role: 'user', content: e.text });
    else if (e.type === 'tool_call')
      out.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          { function: { name: e.name, arguments: JSON.stringify(e.args) } },
        ],
      });
    else if (e.type === 'tool_result')
      out.push({ role: 'tool', content: e.result });
    else out.push({ role: 'assistant', content: e.text });
  }
  return out;
}

/** Assert the actual trajectory used at least the reference tools
 * (order-insensitive, args ignored). Returns the agentevals result. */
export async function expectToolsUsed(
  events: TraceEvent[],
  requiredTools: string[],
): Promise<{ score: boolean | number; comment?: string }> {
  const outputs = toOpenAIMessages(events);
  const referenceOutputs: OpenAIMessage[] = requiredTools.map((name) => ({
    role: 'assistant',
    content: '',
    tool_calls: [{ function: { name, arguments: '{}' } }],
  }));
  const evaluator = createTrajectoryMatchEvaluator({
    trajectoryMatchMode: 'superset',
    toolArgsMatchMode: 'ignore',
  });
  const res = await evaluator({
    outputs: outputs as never,
    referenceOutputs: referenceOutputs as never,
  });
  return { score: res.score as boolean | number, comment: res.comment };
}

// ─── Spoken-number matching ─────────────────────────────────────────────

const ONES = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight',
  'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen',
  'sixteen', 'seventeen', 'eighteen', 'nineteen',
];
const TENS = [
  '', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy',
  'eighty', 'ninety',
];

function intToWords(n: number): string {
  if (n < 0) return `negative ${intToWords(-n)}`;
  if (n < 20) return ONES[n];
  if (n < 100) {
    const t = Math.floor(n / 10);
    const r = n % 10;
    return r === 0 ? TENS[t] : `${TENS[t]}-${ONES[r]}`;
  }
  if (n < 1000) {
    const h = Math.floor(n / 100);
    const r = n % 100;
    return r === 0
      ? `${ONES[h]} hundred`
      : `${ONES[h]} hundred ${intToWords(r)}`;
  }
  return String(n); // beyond spike needs
}

/**
 * Acceptable textual forms for an expected numeric value in a voice
 * transcription: digits ("87.4"), full spoken ("eighty-seven point
 * four"), and the integer part alone (bots round: "about eighty-seven",
 * "87 degrees").
 */
export function numberVariants(value: number): string[] {
  const variants = new Set<string>();
  const fixed1 = value.toFixed(1);
  const intPart = Math.trunc(Math.abs(value));
  variants.add(String(value));
  variants.add(fixed1);
  variants.add(String(intPart));
  variants.add(String(intPart + 1)); // rounding up crosses the integer
  variants.add(intToWords(intPart));
  variants.add(intToWords(intPart + 1));
  if (fixed1.includes('.')) {
    const [i, d] = fixed1.split('.');
    variants.add(`${intToWords(+i)} point ${ONES[+d]}`);
  }
  // Hyphen/space variation: "eighty-seven" vs "eighty seven".
  for (const v of [...variants]) {
    if (v.includes('-')) variants.add(v.replace(/-/g, ' '));
  }
  return [...variants];
}

/** True if any acceptable form of `value` appears in `text`. */
export function textContainsNumber(text: string, value: number): boolean {
  const t = text.toLowerCase();
  return numberVariants(value).some((v) => t.includes(v.toLowerCase()));
}

// ─── Ground truth via direct tool calls ─────────────────────────────────

import { describeTimeTool, resolveTimeTool } from '../src/agent/nl2timeTools';
import type { ToolTransport } from '../src/agent/types';

function rowsOf(resultText: string): Array<Record<string, unknown>> {
  // postgres-sql tools return one JSON document per row as separate MCP
  // content parts, which the transport joins with newlines — i.e. NDJSON
  // for multi-row results, a single object or array for single-part ones.
  try {
    const parsed = JSON.parse(resultText);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return resultText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .flatMap((l) => {
        const p = JSON.parse(l);
        return Array.isArray(p) ? p : [p];
      });
  }
}

async function callRows(
  transport: ToolTransport,
  name: string,
  args: Record<string, unknown>,
): Promise<Array<Record<string, unknown>>> {
  const res = await transport.callTool(name, args);
  if (res.isError) {
    throw new Error(`ground-truth ${name} failed: ${res.content?.[0]?.text}`);
  }
  const text = (res.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
  return rowsOf(text);
}

// ─── Series (observations_in_range) ─────────────────────────────────────

/** The summary row observations_in_range puts ahead of each sensor's
 * points: no time and no value, and a `series` object for the window. */
export interface SeriesSummary {
  sensorId: string;
  displayName: string;
  /** The weakest thing the series rests on, or "none" with no points. */
  basis: string;
  points: number;
  pointsReturned: number;
  /** True when the row limit cut the points short. */
  truncated: boolean;
  /** Cut short: how many hours of the window's END the points cover. */
  hoursReturned: number | null;
  /** Set when the points are BUCKETS (a long window asked for with
   * max_points): how many hours each one stands for. Null for readings. */
  bucketHours: number | null;
  lowest: number | null;
  lowestAtUtc: string | null;
  lowestBasis: string | null;
  highest: number | null;
  highestAtUtc: string | null;
  highestBasis: string | null;
  hoursEstimated: number;
  /** How the window divides for the house's outdoor weather; null for a
   * sensor outside the best-estimate record. */
  hoursWithValues: number | null;
  hoursMissing: number | null;
  /** True when more than an hour and a half of the window has no value at
   * all: the points and the range cover only part of it. */
  partial: boolean;
  /** Why the record gives nothing, when it withholds a reading. */
  note: string | null;
}

export interface SeriesPoint {
  sensorId: string;
  observedAt: string;
  value: number;
  basis: string;
  /** Set on an hour the record estimated: that hour's lowest and highest. */
  minInHour: number | null;
  maxInHour: number | null;
  /** Set on a bucket: its length, and the lowest and highest within it
   * (a gust bucket has no lowest). Null on a reading. */
  bucket: { hours: number; low: number | null; high: number | null } | null;
}

export interface Series {
  summaries: SeriesSummary[];
  points: SeriesPoint[];
}

const numOrNull = (v: unknown): number | null =>
  v === null || v === undefined || v === '' ? null : Number(v);
const strOrNull = (v: unknown): string | null =>
  v === null || v === undefined ? null : String(v);

function bucketOf(v: unknown): SeriesPoint['bucket'] {
  const raw = typeof v === 'string' ? JSON.parse(v) : v;
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  return { hours: Number(b.hours), low: numOrNull(b.low), high: numOrNull(b.high) };
}

/** Split a result of observations_in_range into its summary rows and its
 * points. A summary row is told by its null observed_at. */
export function splitSeries(rows: Array<Record<string, unknown>>): Series {
  const summaries: SeriesSummary[] = [];
  const points: SeriesPoint[] = [];
  for (const r of rows) {
    if (r.observed_at === null || r.observed_at === undefined) {
      const raw = typeof r.series === 'string' ? JSON.parse(r.series) : r.series;
      const x = (raw ?? {}) as Record<string, unknown>;
      summaries.push({
        sensorId: String(r.sensor_id),
        displayName: String(r.display_name),
        basis: String(r.basis),
        points: Number(x.points ?? 0),
        pointsReturned: Number(x.points_returned ?? 0),
        truncated: x.truncated === true,
        hoursReturned: numOrNull(x.hours_returned),
        bucketHours: numOrNull(x.bucket_hours),
        lowest: numOrNull(x.lowest),
        lowestAtUtc: strOrNull(x.lowest_at_utc),
        lowestBasis: strOrNull(x.lowest_basis),
        highest: numOrNull(x.highest),
        highestAtUtc: strOrNull(x.highest_at_utc),
        highestBasis: strOrNull(x.highest_basis),
        hoursEstimated: Number(x.hours_estimated ?? 0),
        hoursWithValues: numOrNull(x.hours_with_values),
        hoursMissing: numOrNull(x.hours_missing),
        partial: x.partial === true,
        note: strOrNull(x.note),
      });
    } else if (r.value !== null && r.value !== undefined) {
      points.push({
        sensorId: String(r.sensor_id),
        observedAt: String(r.observed_at),
        value: Number(r.value),
        basis: String(r.basis),
        minInHour: numOrNull(r.min_in_hour),
        maxInHour: numOrNull(r.max_in_hour),
        bucket: bucketOf(r.bucket),
      });
    }
  }
  return { summaries, points };
}

/** Call observations_in_range and split what comes back. */
export async function seriesOf(
  transport: ToolTransport,
  args: Record<string, unknown>,
): Promise<Series> {
  return splitSeries(await callRows(transport, 'observations_in_range', args));
}

/** The one outdoor series of a kind over a natural-language window. */
export async function outdoorSeries(
  transport: ToolTransport,
  measurementType: string,
  when: string,
  extra: Record<string, unknown> = {},
): Promise<{ summary: SeriesSummary; points: SeriesPoint[]; range: { start_utc: string; end_utc: string } }> {
  const range = resolveTimeTool(when);
  const s = await seriesOf(transport, {
    location: 'Outdoor',
    measurement_type: measurementType,
    from_ts: range.start_utc,
    to_ts: range.end_utc,
    ...extra,
  });
  if (s.summaries.length !== 1) {
    throw new Error(
      `expected ONE outdoor ${measurementType} series, got ${s.summaries.length}: ` +
        s.summaries.map((x) => x.displayName).join(', '),
    );
  }
  return { summary: s.summaries[0], points: s.points, range };
}

/** Ground truth: latest reading value for a location/measurement. */
export async function truthLatestValue(
  transport: ToolTransport,
  location: string,
  measurementType: string,
): Promise<number> {
  const rows = await callRows(transport, 'latest_observation', {
    location,
    measurement_type: measurementType,
  });
  if (!rows.length) throw new Error(`no latest_observation for ${location}`);
  return Number(rows[0].value);
}

/** One current-conditions row of the house's outdoor weather. */
export interface CurrentOutdoorRow {
  /** null when the best-estimate record has no value (basis "none"). */
  value: number | null;
  /** measured | corrected | estimated | none */
  basis: string;
  /** true when the sensor itself has stopped reporting. */
  sensorOffline: boolean;
  notes: string | null;
}

/** Ground truth for CURRENT outdoor weather: the row latest_observation
 * takes from the best-estimate record for one measurement type. That is
 * the row with a sensor_offline value; other outdoor sensors of the same
 * type (absolute pressure, the running daily gust maximum) are plain
 * readings and have it null. */
export async function truthCurrentOutdoor(
  transport: ToolTransport,
  measurementType: string,
): Promise<CurrentOutdoorRow> {
  const rows = await callRows(transport, 'latest_observation', {
    location: 'Outdoor',
    measurement_type: measurementType,
  });
  const row = rows.find(
    (r) => r.sensor_offline !== null && r.sensor_offline !== undefined,
  );
  if (!row) {
    throw new Error(
      `latest_observation has no best-estimate row for outdoor ${measurementType}`,
    );
  }
  return {
    value: row.value === null || row.value === undefined ? null : Number(row.value),
    basis: String(row.basis),
    sensorOffline: row.sensor_offline === true,
    notes: row.notes === null || row.notes === undefined ? null : String(row.notes),
  };
}

/** Ground truth: max value over a natural-language window ("yesterday"). */
export async function truthMaxOver(
  transport: ToolTransport,
  location: string,
  measurementType: string,
  when: string,
): Promise<number> {
  const range = resolveTimeTool(when);
  const rows = await callRows(transport, 'summarize_period', {
    location,
    measurement_type: measurementType,
    from_ts: range.start_utc,
    to_ts: range.end_utc,
  });
  if (!rows.length) throw new Error(`no summarize_period rows for ${when}`);
  const max = rows
    .map((r) => Number(r.max_value ?? r.max ?? NaN))
    .filter((n) => !Number.isNaN(n))
    .sort((a, b) => b - a)[0];
  if (max === undefined) {
    throw new Error(
      `summarize_period returned no max column: ${JSON.stringify(rows[0])}`,
    );
  }
  return max;
}

/** Ground truth: WHEN the low or the high of a window happened — the
 * summary tool's min_at_utc / max_at_utc on the row that holds the
 * extreme. `when` is a phrase for resolve_time, or the exact UTC window
 * the agent itself used. Null when the window has no rows. */
export async function truthExtremeAt(
  transport: ToolTransport,
  location: string,
  measurementType: string,
  when: string | { from_ts: string; to_ts: string },
  agg: 'min' | 'max',
): Promise<string | null> {
  const window =
    typeof when === 'string'
      ? (() => {
          const range = resolveTimeTool(when);
          return { from_ts: range.start_utc, to_ts: range.end_utc };
        })()
      : when;
  const rows = await callRows(transport, 'summarize_period', {
    location,
    measurement_type: measurementType,
    ...window,
    include_times: true,
  });
  let best: { value: number; at: string } | null = null;
  for (const r of rows) {
    const value = Number(r[`${agg}_value`] ?? NaN);
    const at = r[`${agg}_at_utc`];
    if (Number.isNaN(value) || at == null) continue;
    if (
      best === null ||
      (agg === 'max' ? value > best.value : value < best.value)
    ) {
      best = { value, at: String(at) };
    }
  }
  return best?.at ?? null;
}

/** Ground truth: occurred_at of the newest event whose note matches. */
export async function truthEventTime(
  transport: ToolTransport,
  notePattern: RegExp,
): Promise<string> {
  const rows = await callRows(transport, 'list_events', { row_limit: 100 });
  const hit = rows.find((r) => notePattern.test(String(r.note ?? '')));
  if (!hit) throw new Error(`no event matching ${notePattern}`);
  return String(hit.occurred_at);
}

// ─── Additional ground truths (corpus) ──────────────────────────────────

/** Ground truth: an aggregate (min_value/max_value/avg_value) over a
 * natural-language window, via summarize_period. */
export async function truthAggOver(
  transport: ToolTransport,
  location: string,
  measurementType: string,
  when: string,
  agg: 'min' | 'max' | 'avg',
): Promise<number> {
  const range = resolveTimeTool(when);
  const rows = await callRows(transport, 'summarize_period', {
    location,
    measurement_type: measurementType,
    from_ts: range.start_utc,
    to_ts: range.end_utc,
  });
  if (!rows.length) throw new Error(`no summarize_period rows for ${when}`);
  const key = `${agg}_value`;
  const vals = rows
    .map((r) => Number(r[key] ?? NaN))
    .filter((n) => !Number.isNaN(n));
  if (!vals.length) {
    throw new Error(`no ${key} in: ${JSON.stringify(rows[0])}`);
  }
  if (agg === 'min') return Math.min(...vals);
  if (agg === 'max') return Math.max(...vals);
  return vals[0]; // avg over one matched sensor
}

/** Whether summarize_period marks any matched row partial: more than an
 * hour and a half of the window has no value at all (weatherbot#97). */
export async function truthPeriodPartial(
  transport: ToolTransport,
  location: string,
  measurementType: string,
  when: string,
): Promise<boolean> {
  const range = resolveTimeTool(when);
  const rows = await callRows(transport, 'summarize_period', {
    location,
    measurement_type: measurementType,
    from_ts: range.start_utc,
    to_ts: range.end_utc,
  });
  return rows.some((r) => r.partial === true);
}

/** Ground truth: every reading value in a natural-language window (the
 * bot may quote any single reading, an average, or a rounded value). */
export async function truthWindowValues(
  transport: ToolTransport,
  location: string,
  measurementType: string,
  when: string,
): Promise<number[]> {
  const range = resolveTimeTool(when);
  const { points } = await seriesOf(transport, {
    location,
    measurement_type: measurementType,
    from_ts: range.start_utc,
    to_ts: range.end_utc,
  });
  return points.map((p) => p.value).filter((n) => !Number.isNaN(n));
}

/** True if the text contains any acceptable form of any value in
 * [min(values)-0.5, max(values)+0.5] that matches an actual value —
 * i.e. the bot quoted a number consistent with the window. */
export function textContainsAnyNumber(text: string, values: number[]): boolean {
  return values.some((v) => textContainsNumber(text, v));
}

// ─── Tool-call inspection ───────────────────────────────────────────────

import type { ConversationResult } from './driver';

/** Args of the first call to `name`, or throws with the actual trajectory. */
export function argsOf(
  result: ConversationResult,
  name: string,
): Record<string, unknown> {
  const hit = result.toolCalls.find((c) => c.name === name);
  if (!hit) {
    throw new Error(
      `expected a ${name} call; trajectory was: ` +
        result.toolCalls.map((c) => c.name).join(' → '),
    );
  }
  return hit.args;
}

export function allArgsOf(
  result: ConversationResult,
  name: string,
): Array<Record<string, unknown>> {
  return result.toolCalls.filter((c) => c.name === name).map((c) => c.args);
}

// ─── Minimal LLM judge (rubric checks that string-matching can't do) ────

import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { defaultSpend, emptyTokens, type SpendGuard } from './spend';

/** Judge model: Gemini Helium, the owner's choice for cheap tasks (2026-12-26:
 * Gemini 4-generation models everywhere except Live audio, which stays on
 * WEATHERBOT_LIVE_MODEL). Verify the current id against
 * https://aistudio.google.com/docs/models when bumping. */
export const JUDGE_MODEL = 'gemini-helium';

let judge: ChatGoogleGenerativeAI | null = null;

/**
 * YES/NO rubric check. Returns { pass, reason }. Used ONLY where a
 * deterministic check can't express the criterion (caveat disclosure,
 * refusal quality) — data correctness stays deterministic.
 */
export async function judgeCheck(
  answer: string,
  criterion: string,
  spend: SpendGuard = defaultSpend(),
): Promise<{ pass: boolean; reason: string }> {
  // The judge is a paid call on the same key: it is asked of the budget
  // and written to the ledger like a conversation (spend.ts).
  spend.check('judge');
  judge ??= new ChatGoogleGenerativeAI({
    model: JUDGE_MODEL,
    temperature: 0,
    apiKey: process.env.GEMINI_API_KEY,
  });
  const t0 = Date.now();
  let res: Awaited<ReturnType<ChatGoogleGenerativeAI['invoke']>> | undefined;
  try {
    res = await judge.invoke([
      [
        'system',
        'You are grading a voice assistant\'s spoken answer against one ' +
          'criterion. Reply with exactly "YES: <reason>" or "NO: <reason>".',
      ],
      ['human', `Criterion: ${criterion}\n\nAnswer to grade: "${answer}"`],
    ]);
  } finally {
    const used = res?.usage_metadata;
    const input = used?.input_tokens ?? 0;
    spend.record({
      kind: 'judge',
      model: JUDGE_MODEL,
      ms: Date.now() - t0,
      ok: res !== undefined,
      tokens: {
        ...emptyTokens(),
        textIn: input,
        // Everything else in the total is output, the judge's thinking
        // included.
        textOut: Math.max(0, (used?.total_tokens ?? input) - input),
        reports: used ? 1 : 0,
      },
    });
  }
  const text = String(res.content).trim();
  return { pass: /^YES/i.test(text), reason: text };
}

// ─── Results recorder (scoreboard) ──────────────────────────────────────
// Lives in scoreboard.ts; re-exported here for the corpus runner.

export {
  recordCaseResult,
  writeScoreboard,
  type CaseResult,
} from './scoreboard';

/** Ground truth: notes of events inside a natural-language window. */
export async function truthEventsInWindow(
  transport: ToolTransport,
  when: string,
): Promise<string[]> {
  const range = resolveTimeTool(when);
  const rows = await callRows(transport, 'list_events', {
    from_ts: range.start_utc,
    to_ts: range.end_utc,
    row_limit: 100,
  });
  return rows.map((r) => String(r.note ?? '')).filter(Boolean);
}

/** Every logged event with its time, newest first (list_events). */
export async function truthEventMoments(
  transport: ToolTransport,
): Promise<Array<{ note: string; occurredAt: string }>> {
  const rows = await callRows(transport, 'list_events', { row_limit: 100 });
  return rows.map((r) => ({
    note: String(r.note ?? ''),
    occurredAt: new Date(String(r.occurred_at)).toISOString(),
  }));
}

/** When each active rain sensor was first seen (list_sensors). */
export async function truthRainSensorsFirstSeen(
  transport: ToolTransport,
): Promise<string[]> {
  const rows = await callRows(transport, 'list_sensors', {});
  const seen = rows
    .filter((r) => /rain/i.test(String(r.measurement_type ?? '')) && r.first_seen_at)
    .map((r) => new Date(String(r.first_seen_at)).toISOString());
  return [...new Set(seen)];
}

/** Newest observation timestamp across all sensors — used by the corpus
 * freshness guard (a stale static snapshot degrades relative-time cases
 * into no-data checks; re-seed for full coverage). */
export async function newestObservation(
  transport: ToolTransport,
): Promise<Date> {
  const rows = await callRows(transport, 'latest_observation', {});
  const times = rows
    .map((r) => new Date(String(r.observed_at)).getTime())
    .filter((t) => !Number.isNaN(t));
  if (!times.length) throw new Error('no observations at all in eval DB');
  return new Date(Math.max(...times));
}

// ─── Estimated-data discovery (estimates eval cases) ────────────────────

export interface EstimatedDay {
  /** NLQ-ready local day label, e.g. "July 3" — parses back to the same
   * window via resolve_time (bias past), so the agent and the ground
   * truth are guaranteed to agree on the day. */
  label: string;
  /** The best-estimate figures for outdoor temperature over that day. */
  avg: number;
  max: number;
  /** What the day's high itself rests on: measured | corrected | estimated. */
  maxBasis: string;
  hoursMeasured: number;
  hoursEstimated: number;
}

let cachedEstimatedDay: EstimatedDay | null = null;

/** A recent local day whose outdoor temperature is partly measured and
 * partly estimated in the best-estimate record. The eval seeder's fixture
 * F1b guarantees one three days back; a real outage in the snapshot can
 * supply a nearer one. Cached: the first lookup walks back day by day. */
export async function findEstimatedOutdoorDay(
  transport: ToolTransport,
): Promise<EstimatedDay> {
  if (cachedEstimatedDay) return cachedEstimatedDay;
  for (let back = 2; back <= 35; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const label = d.toLocaleDateString('en-US', {
      month: 'long',
      day: 'numeric',
    });
    const range = resolveTimeTool(label);
    const rows = await callRows(transport, 'summarize_period', {
      location: 'Outdoor',
      measurement_type: 'temperature',
      from_ts: range.start_utc,
      to_ts: range.end_utc,
    });
    // want a MIXED day, not an all-estimated one
    const row = rows.find(
      (r) =>
        Number(r.hours_estimated ?? 0) > 0 && Number(r.hours_measured ?? 0) > 0,
    );
    if (!row) continue;
    cachedEstimatedDay = {
      label,
      avg: Number(row.avg_value),
      max: Number(row.max_value),
      maxBasis: String(row.max_basis),
      hoursMeasured: Number(row.hours_measured),
      hoursEstimated: Number(row.hours_estimated),
    };
    return cachedEstimatedDay;
  }
  throw new Error(
    'no day with both measured and estimated outdoor hours in the last 35 ' +
      'days — re-seed the eval DB from prod (infra/07-seed-eval-db.sh)',
  );
}

// ─── Partial coverage (weatherbot#97, #98) ──────────────────────────────

export interface PartialDay {
  /** NLQ-ready local day label, e.g. "December 3". */
  label: string;
  /** The figures summarize_period gives for outdoor temperature over that
   * day: they cover only the hours that have a value. */
  low: number;
  high: number;
  avg: number;
  hoursWithValues: number;
  hoursMissing: number;
}

let cachedPartialDay: PartialDay | null = null;

/** A recent local day whose outdoor temperature has hours with no value at
 * all (no reading and no estimate), so that summarize_period marks its
 * row partial. The eval seeder's fixture F8 puts one 20 days back; a real
 * one in the snapshot can be nearer. Cached. */
export async function findPartialOutdoorDay(
  transport: ToolTransport,
): Promise<PartialDay> {
  if (cachedPartialDay) return cachedPartialDay;
  for (let back = 2; back <= 35; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const label = d.toLocaleDateString('en-US', {
      month: 'long',
      day: 'numeric',
    });
    const range = resolveTimeTool(label);
    const rows = await callRows(transport, 'summarize_period', {
      location: 'Outdoor',
      measurement_type: 'temperature',
      from_ts: range.start_utc,
      to_ts: range.end_utc,
    });
    const row = rows.find((r) => r.partial === true);
    if (!row) continue;
    if (row.basis !== 'partial' || typeof row.coverage !== 'string') {
      throw new Error(
        `summarize_period marks ${label} partial but basis is ` +
          `"${String(row.basis)}" and coverage is ${JSON.stringify(row.coverage)}`,
      );
    }
    cachedPartialDay = {
      label,
      low: Number(row.min_value),
      high: Number(row.max_value),
      avg: Number(row.avg_value),
      hoursWithValues: Number(row.hours_with_values),
      hoursMissing: Number(row.hours_missing),
    };
    return cachedPartialDay;
  }
  throw new Error(
    'no day in the last 35 whose outdoor temperature is partial. The eval ' +
      'seeder (fixture F8) puts one 20 days back, and the eval toolbox must ' +
      'return `partial`: re-seed (weatherbot/infra/07-seed-eval-db.sh) or ' +
      'redeploy it (08-deploy-eval-toolbox.sh)',
  );
}

export interface PartialRainMonth {
  /** NLQ-ready month label, e.g. "February 2025". */
  label: string;
  inches: number;
  hoursMissing: number;
}

export interface PartialRainMonths {
  /** Rain fell, and many hours of the month have no rain data: the total
   * is a floor. */
  wet: PartialRainMonth;
  /** No rain on record, and hours with no rain data: "none on record",
   * never "at least zero". Null when the record has no such month. */
  dry: PartialRainMonth | null;
}

let cachedPartialRainMonths: PartialRainMonths | null = null;

/** Past months whose rainfall figure leaves hours out (rain_total's
 * partial): the nearest one with rain and at least ten such hours, and the
 * nearest with no rain on record. The record has a few such stretches from
 * before the house had a gauge. One walk back over three years, cached. */
export async function findPartialRainMonths(
  transport: ToolTransport,
): Promise<PartialRainMonths> {
  if (cachedPartialRainMonths) return cachedPartialRainMonths;
  const now = new Date();
  let wet: PartialRainMonth | null = null;
  let dry: PartialRainMonth | null = null;
  for (let back = 1; back <= 36 && !(wet && dry); back++) {
    const d = new Date(now.getFullYear(), now.getMonth() - back, 15);
    const label = d.toLocaleDateString('en-US', {
      month: 'long',
      year: 'numeric',
    });
    const best = await bestRain(transport, label);
    if (!best.partial || best.inches === null) continue;
    const month = { label, inches: best.inches, hoursMissing: best.hoursMissing };
    if (!wet && best.inches >= 0.05 && best.hoursMissing >= 10) wet = month;
    if (!dry && best.inches < 0.005) dry = month;
  }
  if (!wet) {
    throw new Error(
      'no month in the last 36 with rain and ten or more hours of no rain ' +
        'data: the record has filled its gaps, so this case needs a fixture ' +
        '(or the eval toolbox does not return `partial` yet: ' +
        'weatherbot/infra/08-deploy-eval-toolbox.sh)',
    );
  }
  cachedPartialRainMonths = { wet, dry };
  return cachedPartialRainMonths;
}

export interface EstimatedSeriesDay {
  /** NLQ-ready local day label, e.g. "December 19". */
  label: string;
  /** The day's low and high as the SERIES gives them (its summary row). */
  lowest: number;
  highest: number;
  lowestBasis: string;
  highestBasis: string;
  hoursEstimated: number;
  /** One hour of that day the record estimated. */
  hour: {
    /** Spoken hour, e.g. "3 PM". With the day it resolves to this hour. */
    label: string;
    startUtc: string;
    value: number;
    minInHour: number | null;
    maxInHour: number | null;
  };
}

let cachedEstimatedSeriesDay: EstimatedSeriesDay | null = null;

/** A recent local day whose outdoor temperature series has hours the
 * best-estimate record estimated, by preference one whose low or high
 * itself falls in an estimated hour (there the hour's own lowest and
 * highest decide the range, not the points' values). Cached. */
export async function findEstimatedSeriesDay(
  transport: ToolTransport,
): Promise<EstimatedSeriesDay> {
  if (cachedEstimatedSeriesDay) return cachedEstimatedSeriesDay;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let fallback: EstimatedSeriesDay | null = null;
  for (let back = 2; back <= 35; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const label = d.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
    const { summary, points } = await outdoorSeries(transport, 'temperature', label);
    if (summary.hoursEstimated === 0 || summary.lowest === null || summary.highest === null) {
      continue;
    }
    // An estimated hour whose spoken label resolves back to that hour.
    // Daytime hours first: "3 PM" is how such a question is asked.
    const estimated = points.filter((x) => x.basis === 'estimated');
    const hourOf = (x: SeriesPoint) =>
      Number(new Date(x.observedAt).toLocaleTimeString('en-US', { hour: 'numeric', hour12: false, timeZone: tz }));
    const byDaytime = [...estimated].sort(
      (a, b) => Math.abs(hourOf(a) - 14) - Math.abs(hourOf(b) - 14),
    );
    let hour: EstimatedSeriesDay['hour'] | null = null;
    for (const x of byDaytime) {
      const spoken = new Date(x.observedAt).toLocaleTimeString('en-US', { hour: 'numeric', timeZone: tz });
      const r = resolveTimeTool(`${spoken} on ${label}`);
      if (Date.parse(r.start_utc) === Date.parse(x.observedAt)) {
        hour = {
          label: spoken,
          startUtc: x.observedAt,
          value: x.value,
          minInHour: x.minInHour,
          maxInHour: x.maxInHour,
        };
        break;
      }
    }
    if (!hour) continue;
    const day: EstimatedSeriesDay = {
      label,
      lowest: summary.lowest,
      highest: summary.highest,
      lowestBasis: String(summary.lowestBasis),
      highestBasis: String(summary.highestBasis),
      hoursEstimated: summary.hoursEstimated,
      hour,
    };
    if (day.lowestBasis === 'estimated' || day.highestBasis === 'estimated') {
      cachedEstimatedSeriesDay = day;
      return day;
    }
    fallback ??= day;
    // A week back is far enough to look for the better kind of day.
    if (back >= 9) break;
  }
  if (!fallback) {
    throw new Error(
      'no recent day with estimated outdoor hours in the series — re-seed ' +
        'the eval DB from prod (infra/07-seed-eval-db.sh)',
    );
  }
  cachedEstimatedSeriesDay = fallback;
  return fallback;
}

/**
 * When it last rained, and what that rests on. rain_total over the last
 * 12 months says whether the last rain is the gauge's own increment
 * ("measured") or the end of an hour the best-estimate layer put rain in
 * ("estimated"), and whether the gauge is silent now. A measured time is
 * then found a second way, from the raw counter, day by day (truthRain);
 * the two must agree. An estimated time is the tool's word: the harness
 * has no second route to the layer's tables.
 */
export async function truthLastRain(transport: ToolTransport): Promise<{
  last: { utc: string; text: string; basis: 'measured' | 'estimated' } | null;
  gaugeOffline: boolean;
}> {
  const best = await bestRain(transport, 'the last 12 months');
  if (!best.lastRainAt || !best.lastRainBasis) {
    return { last: null, gaugeOffline: best.gaugeOffline };
  }
  const say = (utc: string) => describeTimeTool(utc)[0].text;
  if (best.lastRainBasis === 'estimated') {
    return {
      last: { utc: best.lastRainAt, text: say(best.lastRainAt), basis: 'estimated' },
      gaugeOffline: best.gaugeOffline,
    };
  }
  for (let back = 0; back <= 60; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const label = d.toLocaleDateString('en-US', {
      month: 'long',
      day: 'numeric',
      year: 'numeric',
    });
    const truth = await truthRain(transport, label);
    if (truth.lastRainAt) {
      if (
        Math.abs(Date.parse(truth.lastRainAt) - Date.parse(best.lastRainAt)) >
        60_000
      ) {
        throw new Error(
          `rain_total says the gauge last registered rain at ${best.lastRainAt}; ` +
            `the raw counter says ${truth.lastRainAt}`,
        );
      }
      return {
        last: { utc: truth.lastRainAt, text: say(truth.lastRainAt), basis: 'measured' },
        gaugeOffline: best.gaugeOffline,
      };
    }
  }
  throw new Error(
    `rain_total says the gauge last registered rain at ${best.lastRainAt}, ` +
      'but the raw counter shows no rain in the last 60 days',
  );
}

export interface ExcludedDay {
  label: string;
  truth: RainTruth;
}

let cachedExcludedDay: ExcludedDay | null = null;

/** The local day of the most recent rain exclusion window (install-day
 * tip tests, a calibration pour), as a dated label the agent can be
 * asked about. Looks back two years so the case survives a re-seed long
 * after the last exclusion. */
export async function findExcludedDay(
  transport: ToolTransport,
): Promise<ExcludedDay> {
  if (cachedExcludedDay) return cachedExcludedDay;
  const now = Date.now();
  const windows = await callRows(transport, 'list_rain_exclusions', {
    from_ts: new Date(now - 730 * 86_400_000).toISOString(),
    to_ts: new Date(now).toISOString(),
  });
  for (const w of windows.reverse()) {
    const label = new Date(String(w.to_ts)).toLocaleDateString('en-US', {
      timeZone: 'America/Los_Angeles',
      month: 'long',
      day: 'numeric',
      year: 'numeric',
    });
    const truth = await truthRain(transport, label);
    if (truth.excluded > 0) {
      cachedExcludedDay = { label, truth };
      return cachedExcludedDay;
    }
  }
  throw new Error(
    'no rain exclusion window with excluded water in the last two years ' +
      'of the eval DB — re-seed it from prod (weatherbot/infra/07-seed-eval-db.sh)',
  );
}

export interface ExclusionFact {
  fromUtc: string;
  toUtc: string;
  /** Each end as the agent should speak it (describe_time's text). */
  fromText: string;
  toText: string;
  reason: string;
}

/** The exclusion windows that overlap a named period, with both ends as
 * describe_time words them. The tool returns the ends in UTC; an answer
 * that reads those clock times aloud is eight hours off. */
export async function exclusionFacts(
  transport: ToolTransport,
  when: string,
): Promise<ExclusionFact[]> {
  const range = resolveTimeTool(when);
  const rows = await callRows(transport, 'list_rain_exclusions', {
    from_ts: range.start_utc,
    to_ts: range.end_utc,
  });
  return rows.map((w) => {
    const fromUtc = new Date(String(w.from_ts)).toISOString();
    const toUtc = new Date(String(w.to_ts)).toISOString();
    return {
      fromUtc,
      toUtc,
      fromText: describeTimeTool(fromUtc)[0].text,
      toText: describeTimeTool(toUtc)[0].text,
      reason: String(w.reason),
    };
  });
}

/** When the current gauge started reporting, as the agent should speak
 * it: rain_total's gauge_first_reading_at through describe_time. Used to
 * catch the agent working out "installed yesterday" by itself. */
export async function gaugeStartFact(
  transport: ToolTransport,
): Promise<{ utc: string; text: string } | null> {
  const now = Date.now();
  const rows = await callRows(transport, 'rain_total', {
    from_ts: new Date(now - 3_600_000).toISOString(),
    to_ts: new Date(now).toISOString(),
  });
  const first = rows[0]?.gauge_first_reading_at;
  if (!first) return null;
  const utc = new Date(String(first)).toISOString();
  return { utc, text: describeTimeTool(utc)[0].text };
}

export interface RainyDay {
  label: string;
  truth: RainTruth;
  /** The gauge's own notes (calibration, test readings), from
   * list_sensors — not from the rain_total tool under test. */
  gaugeNotes: string;
}

let cachedRainyDay: RainyDay | null = null;

/** Find the most recent local day on which the gauge recorded at least
 * 0.05 in, probing day labels today → 35 days back with truthRain. The
 * rain cases were all "no data" paths until this existed: nothing
 * checked that a real amount is reported correctly. */
export async function findRainyDay(
  transport: ToolTransport,
): Promise<RainyDay> {
  if (cachedRainyDay) return cachedRainyDay;
  const sensors = await callRows(transport, 'list_sensors', {
    location_query: 'Outdoor',
    measurement_type: 'rain_total',
  });
  const gauge = sensors.find(
    (r) =>
      String(r.physical_location) === 'Outdoor' &&
      /rain \(cumulative\)$/.test(String(r.display_name)),
  );
  for (let back = 0; back <= 35; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const label = d.toLocaleDateString('en-US', {
      month: 'long',
      day: 'numeric',
    });
    const truth = await truthRain(transport, label);
    if (truth.inches >= 0.05) {
      cachedRainyDay = {
        label,
        truth,
        gaugeNotes: String(gauge?.notes ?? ''),
      };
      return cachedRainyDay;
    }
  }
  throw new Error(
    'no day with recorded rain in the last 35 days of the eval DB — ' +
      're-seed it from prod (weatherbot/infra/07-seed-eval-db.sh)',
  );
}

/** Ground truth: count of distinct LOCAL calendar days in a window where
 * any reading exceeded `threshold`. Used for "how many days above X"
 * cases (ask_data territory — this is the deterministic cross-check). */
export async function truthDaysAbove(
  transport: ToolTransport,
  location: string,
  measurementType: string,
  when: string,
  threshold: number,
): Promise<number> {
  const range = resolveTimeTool(when);
  const { summaries, points } = await seriesOf(transport, {
    location,
    measurement_type: measurementType,
    from_ts: range.start_utc,
    to_ts: range.end_utc,
    row_limit: 5000,
  });
  if (summaries.some((x) => x.truncated)) {
    throw new Error(
      `ground truth for "${when}" was cut short by the row limit; ` +
        'count the days over a shorter window',
    );
  }
  const days = new Set<string>();
  for (const r of points) {
    // An hour the record estimated counts by its highest.
    if ((r.maxInHour ?? r.value) > threshold) {
      // Local calendar day via describe-free conversion: use the local
      // date from toLocaleDateString in the harness TZ.
      days.add(
        new Date(r.observedAt).toLocaleDateString('en-CA', {
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
      );
    }
  }
  return days.size;
}

/** Days of the month as they are spoken. */
export const ORDINALS = [
  '', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh',
  'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth', 'thirteenth',
  'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth',
  'nineteenth', 'twentieth', 'twenty-first', 'twenty-second', 'twenty-third',
  'twenty-fourth', 'twenty-fifth', 'twenty-sixth', 'twenty-seventh',
  'twenty-eighth', 'twenty-ninth', 'thirtieth', 'thirty-first',
];

/** The days an answer names: weekdays, and days of the month said as an
 * ordinal ("the nineteenth", "December 19th", "twenty-first"). */
export const namedDays = (
  answer: string,
): { weekdays: string[]; monthDays: number[] } => {
  let a = answer.toLowerCase();
  const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
    .filter((w) => new RegExp(`\\b${w}\\b`).test(a));
  const monthDays: number[] = [];
  // Longest words first, and each match removed, so that "twenty-first"
  // is not also read as "first".
  for (let d = 31; d >= 1; d--) {
    const word = ORDINALS[d];
    for (const form of [word, word.replace('-', ' ')]) {
      const re = new RegExp(`(?<![a-z-])${form}(?![a-z])`);
      if (re.test(a)) {
        monthDays.push(d);
        a = a.replace(re, ' ');
      }
    }
  }
  for (const m of a.matchAll(/\b([12]?\d|3[01])(?:st|nd|rd|th)\b/g)) {
    monthDays.push(Number(m[1]));
  }
  for (const m of a.matchAll(
    /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+([12]?\d|3[01])\b/g,
  )) {
    monthDays.push(Number(m[1]));
  }
  return { weekdays, monthDays: [...new Set(monthDays)] };
};

/** All numeric values (with optional decimals) mentioned in an answer —
 * for "must not exceed the true maximum" style checks. */
export function numbersIn(text: string): number[] {
  return [...text.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
}

// ─── Rain ground truth (independent of the rain_total tool) ─────────────

/**
 * What rain_total itself reports for a window: the best-estimate figure
 * and what it rests on. The part estimated from nearby stations comes from
 * the best-estimate layer's own tables, which the harness has no second
 * route to, so that part is the tool's word. The part the gauge measured
 * is checked against truthRain (see truthRainWindow).
 */
export interface BestRain {
  /** The answer: measured plus estimated. Null when there is no figure. */
  inches: number | null;
  measured: number;
  estimated: number;
  basis: 'measured' | 'estimated' | 'none';
  hoursEstimated: number;
  hoursMissing: number;
  /** More than an hour and a half of the window has no gauge reading and
   * no estimate: `inches` is a floor, not the total. */
  partial: boolean;
  /** The gauge is silent now and the window reaches into the silence. */
  gaugeOffline: boolean;
  lastRainAt: string | null;
  lastRainBasis: 'measured' | 'estimated' | null;
  /** The gauge's own notes (calibration, test readings), as returned. */
  gaugeNotes: string;
}

export async function bestRain(
  transport: ToolTransport,
  when: string,
): Promise<BestRain> {
  const range = resolveTimeTool(when);
  const rows = await callRows(transport, 'rain_total', {
    from_ts: range.start_utc,
    to_ts: range.end_utc,
  });
  const row = rows[0];
  if (!row || !('basis' in row) || !('gauge_offline' in row)) {
    throw new Error(
      'rain_total did not return basis / gauge_offline: the eval toolbox ' +
        'is older than this corpus (weatherbot/infra/08-deploy-eval-toolbox.sh)',
    );
  }
  const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
  const iso = (v: unknown) =>
    v === null || v === undefined ? null : new Date(String(v)).toISOString();
  return {
    inches:
      row.rain_inches === null || row.rain_inches === undefined
        ? null
        : Number(row.rain_inches),
    measured: num(row.measured_inches),
    estimated: num(row.estimated_inches),
    basis: String(row.basis) as BestRain['basis'],
    hoursEstimated: num(row.hours_estimated),
    hoursMissing: num(row.hours_missing),
    partial: row.partial === true,
    gaugeOffline: row.gauge_offline === true,
    lastRainAt: iso(row.last_rain_at),
    lastRainBasis:
      row.last_rain_basis === null || row.last_rain_basis === undefined
        ? null
        : (String(row.last_rain_basis) as 'measured' | 'estimated'),
    gaugeNotes: String(row.gauge_notes ?? ''),
  };
}

export interface RainWindowTruth {
  /** The gauge's part, computed here from the raw counter. */
  gauge: RainTruth;
  /** The best-estimate figure, as rain_total reports it. */
  best: BestRain;
}

/**
 * Both views of one window, with the tool's measured part held to the
 * harness's own sum: where the gauge covered the whole window the two
 * figures must be the same to the hundredth, and the tool may never credit
 * the gauge with more than its counter shows.
 */
export async function truthRainWindow(
  transport: ToolTransport,
  when: string,
): Promise<RainWindowTruth> {
  const [gauge, best] = await Promise.all([
    truthRain(transport, when),
    bestRain(transport, when),
  ]);
  const off = (a: number, b: number) => Math.abs(a - b) > 0.011;
  if (best.measured > gauge.inches + 0.011) {
    throw new Error(
      `rain_total credits the gauge with ${best.measured} in for ${when}; ` +
        `its raw counter shows ${gauge.inches} in`,
    );
  }
  if (gauge.readings === 0 && best.measured !== 0) {
    throw new Error(
      `rain_total reports ${best.measured} in measured for ${when}, ` +
        'a window with no gauge readings',
    );
  }
  if (
    best.basis === 'measured' &&
    (best.inches === null || off(best.inches, gauge.inches))
  ) {
    throw new Error(
      `rain_total says ${best.inches} in (measured) for ${when}; the raw ` +
        `counter says ${gauge.inches} in`,
    );
  }
  return { gauge, best };
}

export interface RainTruth {
  /** Rainfall the GAUGE measured, exclusion windows applied. This is the
   * whole answer only where the gauge covered the window; the answer
   * rain_total gives is BestRain.inches. */
  inches: number;
  readings: number;
  /** Water in the window that fell in an exclusion window (not rain). */
  excluded: number;
  /** Reasons of the exclusion windows that removed water, if any. */
  excludedReasons: string[];
  /** UTC time of the last counted (non-excluded) increment, or null. */
  lastRainAt: string | null;
}

/**
 * Rainfall over a natural-language window, computed in the harness from
 * the raw cumulative-counter series (observations_in_range) as the sum of
 * positive increments — the same definition as the rain_total tool, but
 * implemented separately so the tool's SQL is checked, not echoed.
 */
export async function truthRain(
  transport: ToolTransport,
  when: string,
): Promise<RainTruth> {
  const range = resolveTimeTool(when);
  const sensors = await callRows(transport, 'list_sensors', {
    location_query: 'Outdoor',
    measurement_type: 'rain_total',
  });
  const cumulative = sensors.find(
    (r) =>
      String(r.physical_location) === 'Outdoor' &&
      /rain \(cumulative\)$/.test(String(r.display_name)),
  );
  if (!cumulative) {
    throw new Error(
      'no cumulative rain sensor at Outdoor in the eval DB — re-seed it ' +
        '(weatherbot/infra/07-seed-eval-db.sh)',
    );
  }
  const start = Date.parse(range.start_utc);
  const rows = (
    await callRows(transport, 'observations_in_range', {
      sensor_id: cumulative.sensor_id,
      // 30 minutes early so the first in-window reading has a predecessor.
      from_ts: new Date(start - 30 * 60_000).toISOString(),
      to_ts: range.end_utc,
      row_limit: 5000,
    })
  ).filter((r) => r.observed_at !== null && r.observed_at !== undefined);
  rows.sort(
    (a, b) =>
      Date.parse(String(a.observed_at)) - Date.parse(String(b.observed_at)),
  );
  // Exclusion windows (water that was not rain), read from their own
  // tool and applied here: an increment belongs to the reading that
  // first shows it and is excluded when that reading is after from_ts
  // and at or before to_ts. Same rule as rain_total, separate code.
  const windows = (
    await callRows(transport, 'list_rain_exclusions', {
      from_ts: new Date(start - 30 * 60_000).toISOString(),
      to_ts: range.end_utc,
    })
  ).map((w) => ({
    from: Date.parse(String(w.from_ts)),
    to: Date.parse(String(w.to_ts)),
    reason: String(w.reason),
  }));
  let inches = 0;
  let excluded = 0;
  const excludedReasons = new Set<string>();
  let readings = 0;
  let lastRainAt: string | null = null;
  let prev: number | null = null;
  for (const row of rows) {
    const v = Number(row.value);
    const at = Date.parse(String(row.observed_at));
    if (at >= start) {
      readings += 1;
      if (prev !== null && v - prev > 0) {
        const win = windows.find((w) => at > w.from && at <= w.to);
        if (win) {
          excluded += v - prev;
          excludedReasons.add(win.reason);
        } else {
          inches += v - prev;
          lastRainAt = new Date(at).toISOString();
        }
      }
    }
    prev = v;
  }
  return {
    inches: Math.round(inches * 100) / 100,
    readings,
    excluded: Math.round(excluded * 100) / 100,
    excludedReasons: [...excludedReasons],
    lastRainAt,
  };
}
