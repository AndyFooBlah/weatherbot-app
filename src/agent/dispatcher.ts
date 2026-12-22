// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// Tool dispatch for the weatherbot agent — part of the agent core (see
// types.ts): no browser/React/Firebase imports.
//
// One dispatcher serves both runtimes: the SPA passes its Cloud-Function
// transport, the eval harness passes a direct-toolbox transport. All the
// behavior that protects the Gemini Live session — client-side nl2time
// tools, UI-arg stripping, buckets for a long chart, the local wording of every
// timestamp a tool returns (localTimes.ts), result-size capping, and
// invalid-tool-name self-correction — lives here so production and evals
// exercise the identical code path.

import { withLocalTimes } from './localTimes';
import { describeTimeTool, resolveTimeTool } from './nl2timeTools';
import { resolveToolName } from './toolNames';
import type { ToolTransport } from './types';

/** Argument keys that are UI-only (added by toolDeclarations onto chartable
 * tools' FunctionDeclarations) and must be stripped before the call is
 * forwarded to the toolbox — the toolbox doesn't declare these and would
 * reject them as unknown parameters. */
const UI_ONLY_ARG_KEYS = new Set(['show_chart']);

/**
 * Maximum characters of tool result text handed back to Gemini Live in a
 * single tool response. Gemini's WebSocket frame limit empirically sits
 * around ~1 MB; oversized payloads close the socket with code 1007
 * ("data inconsistent with message format"), which then triggers the
 * reconnect loop, which then re-issues the same broken tool call against
 * a fresh socket — eventually exhausting reconnect attempts and ending the
 * session.
 *
 * 256 KB is well below the empirical threshold and is much larger than any
 * legitimate curated-tool result (a week of one sensor's 5-min readings is
 * ~50 KB). When a result exceeds the cap we replace it with a short
 * structured message telling the model *why* and asking for a more
 * specific filter — that nudges the next turn toward
 * (location, measurement_type) instead of silently retrying.
 */
const MAX_TOOL_RESULT_CHARS = 256 * 1024;

/**
 * A chart of observations_in_range is asked for with max_points: when the
 * window holds more five-minute readings than this, the tool answers with
 * BUCKETS that cover the whole window (each with its lowest and highest)
 * instead of readings. A week is then a week on the chart, not its last
 * 42 hours, which is what a plain cap of 500 rows gave.
 *
 * 500 is also what the chart draws at most, and it keeps the result well
 * inside Gemini Live's WebSocket frame budget: a week comes as about 170
 * hourly buckets, a month as about 370 two-hour ones, a year as 366 days.
 * Up to about 41 hours the readings themselves fit and come unchanged.
 */
const CHART_MAX_POINTS = 500;

/**
 * The backstop behind it: a cap on the rows of a chart call. One series
 * never reaches it (a bucketed series has at most max_points buckets and
 * the two part-buckets at its ends). It is there for a chart asked for
 * with no single-sensor filter, where every sensor comes back and the
 * result would otherwise pass the size cap below, and for a toolbox that
 * does not know max_points and ignores it.
 */
const CHART_ROW_LIMIT = 550;

/** The arguments of a chart call: max_points so a long window comes as
 * buckets, and the row backstop. A smaller figure the model passed for
 * either is kept (max_points is not declared to the model, see
 * APP_SET_PARAMS in toolDeclarations.ts, so that one should never come).
 * Exported for the tests. */
export function withChartCaps(args: Record<string, unknown>): Record<string, unknown> {
  const atMost = (given: unknown, cap: number) =>
    typeof given === 'number' && Number.isFinite(given) ? Math.min(given, cap) : cap;
  return {
    ...args,
    max_points: atMost(args.max_points, CHART_MAX_POINTS),
    row_limit: atMost(args.row_limit, CHART_ROW_LIMIT),
  };
}

export interface DispatcherOptions {
  /** Supplier of the currently-known tool names, used to build the
   * self-correcting "tool does not exist" message. */
  getKnownToolNames: () => string[];
}

/**
 * Create the tool dispatcher. Always resolves to a string — even on
 * error — because Gemini Live expects a tool response per call.
 */
export function createDispatcher(
  transport: ToolTransport,
  opts: DispatcherOptions,
): (name: string, args: Record<string, unknown>) => Promise<string> {
  return async function dispatch(
    calledAs: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    // The Live model sometimes writes a declared tool under a prefix
    // ("thinker:resolve_time"). Run the tool it means (issue 91).
    const name = resolveToolName(calledAs, opts.getKnownToolNames());
    if (name !== calledAs) {
      console.warn(`[dispatcher] tool called as "${calledAs}"; running "${name}"`);
    }
    // Client-side nl2time tools: pure deterministic datetime work — no
    // toolbox, no DB round-trip. Answer locally and return.
    if (name === 'resolve_time') {
      try {
        return JSON.stringify(resolveTimeTool(String(args.when ?? '')));
      } catch (err) {
        return `resolve_time couldn't interpret "${String(args.when ?? '')}": ` +
          `${(err as Error).message}`;
      }
    }
    if (name === 'describe_time') {
      try {
        const input = Array.isArray(args.utc_isos)
          ? (args.utc_isos as string[])
          : [String(args.utc_isos ?? args.utc_iso ?? '')];
        return JSON.stringify(describeTimeTool(input));
      } catch (err) {
        return `describe_time failed: ${(err as Error).message}. Pass UTC ` +
          `ISO 8601 timestamps exactly as returned by other tools.`;
      }
    }

    // Strip UI-only args (e.g. show_chart) — the toolbox would reject them
    // as unknown parameters. The original `args` object is still attached
    // to the in-memory tool Message so the UI can read it back.
    let toolboxArgs = Object.fromEntries(
      Object.entries(args).filter(([k]) => !UI_ONLY_ARG_KEYS.has(k)),
    );

    // A chart draws the whole window: ask for buckets when it is long.
    if (name === 'observations_in_range' && args.show_chart === true) {
      toolboxArgs = withChartCaps(toolboxArgs);
    }
    try {
      const result = await transport.callTool(name, toolboxArgs);
      if (result.isError) {
        return `Tool "${name}" returned an error: ${result.content?.[0]?.text ?? 'unknown'}`;
      }
      // MCP convention: result.content is an array of { type, text }. For our
      // postgres-sql tools the text is a JSON-string of the row(s). Each
      // timestamp in a row gets its local wording put beside it (the model
      // must never have a UTC value as the only thing to read a time from),
      // then the parts are concatenated and handed to Gemini.
      const text = withLocalTimes(
        name,
        (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text),
      ).join('\n');
      if (!text) return '(empty result)';

      if (text.length > MAX_TOOL_RESULT_CHARS) {
        console.warn(
          `[dispatcher] ${name} result is ${text.length} chars; ` +
            `capping at ${MAX_TOOL_RESULT_CHARS} to protect the Live WebSocket. ` +
            `Args were: ${JSON.stringify(toolboxArgs).slice(0, 200)}`,
        );
        // Show the model the very first chunk (so it still has *some* signal
        // about the shape of the data) plus an explicit guidance line. We
        // intentionally don't truncate to JSON; the model handles a system
        // hint better than a half-parsed object.
        const sample = text.slice(0, 4000);
        return [
          `[Tool "${name}" returned ${text.length.toLocaleString()} characters, ` +
            `which is larger than the conversation transport can carry. ` +
            `Re-call the tool with a tighter filter — typically by adding ` +
            `location and measurement_type (or a sensor_id from list_sensors) ` +
            `so only ONE sensor's readings come back. ` +
            `Below is a short sample of the first few rows for context.]`,
          '',
          sample,
        ].join('\n');
      }
      return text;
    } catch (err) {
      const msg = (err as Error).message ?? String(err);
      console.error(`[dispatcher] ${name} failed`, err);
      // When the model invents a tool name (e.g. a stale memory like
      // "lookup_sensor"), the toolbox chain returns
      // "invalid tool name: tool with name '<X>' does not exist".
      // Surface the *actual* available tool names back to the model so
      // it can self-correct in the same turn instead of looping on the
      // bad name. Without this, Gemini happily retries the same wrong
      // call ("Let me try again.") and burns the conversation.
      if (/invalid tool name|does not exist/i.test(msg)) {
        const available = opts.getKnownToolNames();
        const availStr = available.length > 0 ? available.join(', ') : '(unknown)';
        return (
          `Tool "${name}" does not exist. ` +
          `The available tools right now are: ${availStr}. ` +
          `Pick the closest match by intent — do NOT retry "${name}". ` +
          `For finding the current value at a location, use latest_observation ` +
          `with location + measurement_type filters directly.`
        );
      }
      return `Tool "${name}" failed: ${msg}`;
    }
  };
}
