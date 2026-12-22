// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// The corpus scoreboard: what each case did on EVERY attempt, not only on
// the one that counted.
//
// Why. Each case is retried once, so that one wobble of a live model does
// not fail a whole run. That is right, and it hid a fault: a case that
// failed its first attempt three runs in ten still showed as a pass every
// time, and the run read "49 of 49". A wrong answer one time in three is a
// fault, not a flake. So the scoreboard now keeps the first attempt, counts
// the retries, names the cases that needed one, and fails the run when a
// case that needed a retry today has needed one too often lately.
//
// The pure parts (no file system, no clock) are tested in
// scoreboard.test.ts; the corpus runner uses recordCaseResult and
// writeScoreboard.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join as pathJoin } from 'node:path';

/** What one attempt at a case produced. */
export interface AttemptResult {
  ok: boolean;
  ms: number;
  error?: string;
  /** The last turn's answer. */
  answer?: string;
  /** Every turn's answer, so a multi-turn case can be read in full. */
  answers?: string[];
  trajectory?: string[];
}

/** One attempt, as the corpus runner reports it. */
export interface CaseAttempt extends AttemptResult {
  id: string;
  tags: string[];
}

/** A case's line in last-run.json. The top-level fields are the attempt
 * that counted (the last one), as before. */
export interface CaseResult extends CaseAttempt {
  /** Did the first attempt pass? False for a case that passed on retry. */
  firstAttemptOk: boolean;
  /** How many attempts after the first. */
  retries: number;
  /** The first attempt, kept when it was not the one that counted, so
   * the answer that failed can be read. */
  firstAttempt?: AttemptResult;
  /** True when the first attempt never reached the model's answer: the
   * API refused the session (quota, rate limit) or the connection failed.
   * Such a retry says nothing about the agent and is not counted. */
  firstAttemptInfra?: boolean;
}

/** One finished run, as kept in the history file: one line per run. */
export interface RunRecord {
  at: string;
  cases: Record<string, { ok: boolean; retried: boolean }>;
}

export interface FlakyCase {
  id: string;
  /** Runs, among the last `window` that included the case, in which it
   * needed a retry (this run included). */
  retriedRuns: number;
  runs: number;
  share: number;
}

/** An attempt that failed before any answer could be judged. */
export const isInfraError = (message: string | undefined): boolean =>
  /live setup rejected|rate-limited|spending cap|quota|RESOURCE_EXHAUSTED|\b429\b|ECONNRESET|ETIMEDOUT|socket hang up/i.test(
    message ?? '',
  );

/** Folds the attempts at one case, in the order they ran, into its line. */
export function foldAttempts(attempts: CaseAttempt[]): CaseResult {
  if (!attempts.length) throw new Error('no attempts to fold');
  const first = attempts[0];
  const last = attempts[attempts.length - 1];
  const retries = attempts.length - 1;
  const { id: _id, tags: _tags, ...firstOnly } = first;
  return {
    ...last,
    firstAttemptOk: first.ok,
    retries,
    ...(retries > 0 ? { firstAttempt: firstOnly } : {}),
    ...(retries > 0 && !first.ok && isInfraError(first.error)
      ? { firstAttemptInfra: true }
      : {}),
  };
}

/** A retry that says something about the agent. */
export const countsAsRetry = (r: CaseResult): boolean =>
  r.retries > 0 && !r.firstAttemptInfra;

/** This run as one history line. */
export function toRunRecord(at: string, results: CaseResult[]): RunRecord {
  return {
    at,
    cases: Object.fromEntries(
      results.map((r) => [r.id, { ok: r.ok, retried: countsAsRetry(r) }]),
    ),
  };
}

/**
 * The cases that needed a retry in THIS run and have needed one in more
 * than `limit` of their last `window` runs (this run included). A case
 * with fewer than `minRuns` runs on record is never flagged: one retry in
 * two runs is not a rate.
 *
 * Only a case that needed a retry today can be flagged. Once a fault is
 * fixed the case passes first time, and its history stops failing runs.
 */
export function flakyCases(
  history: RunRecord[],
  current: RunRecord,
  opts: { window: number; limit: number; minRuns: number },
): FlakyCase[] {
  const out: FlakyCase[] = [];
  for (const [id, now] of Object.entries(current.cases)) {
    if (!now.retried) continue;
    const past = history
      .filter((run) => id in run.cases)
      .slice(-(opts.window - 1))
      .map((run) => run.cases[id]);
    const runs = past.length + 1;
    const retriedRuns = past.filter((c) => c.retried).length + 1;
    const share = retriedRuns / runs;
    if (runs >= opts.minRuns && share > opts.limit) {
      out.push({ id, retriedRuns, runs, share });
    }
  }
  return out;
}

/** History lines, oldest first; a line that does not parse is skipped. */
export function parseHistory(text: string): RunRecord[] {
  const out: RunRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const run = JSON.parse(line) as RunRecord;
      if (run && typeof run.at === 'string' && run.cases) out.push(run);
    } catch {
      // A torn line from an interrupted run: ignore it.
    }
  }
  return out;
}

// ─── The recorder the corpus runner uses ────────────────────────────────

const attemptsById = new Map<string, CaseAttempt[]>();

/** Report one attempt at a case. Called once per attempt; with the
 * runner's retry, a case that failed first is reported twice. */
export function recordCaseResult(r: CaseAttempt): void {
  const list = attemptsById.get(r.id) ?? [];
  list.push(r);
  attemptsById.set(r.id, list);
}

const numberFromEnv = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(n) ? n : fallback;
};

/** The scoreboard is written straight to stdout: vitest shows what a hook
 * logs through console only when a test fails, and the line that names the
 * cases that needed a retry matters most in a run where everything passed. */
const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

/** More than this share of a case's recent runs needing a retry fails the
 * run (EVAL_RETRY_SHARE_LIMIT), over this many runs (EVAL_RETRY_WINDOW). */
export const RETRY_SHARE_LIMIT = 0.2;
export const RETRY_WINDOW = 10;
export const RETRY_MIN_RUNS = 3;

/**
 * Write evals/results/last-run.json, append this run to
 * evals/results/history.jsonl, and print the scoreboard. Returns the
 * cases that have needed a retry too often; the runner fails the run when
 * there are any.
 */
export function writeScoreboard(dir = pathJoin(__dirname, 'results')): FlakyCase[] {
  if (!attemptsById.size) return [];
  mkdirSync(dir, { recursive: true });
  const results = [...attemptsById.values()].map(foldAttempts);
  const at = new Date().toISOString();
  const passed = results.filter((r) => r.ok).length;
  const retried = results.filter(countsAsRetry);
  const infraRetried = results.filter((r) => r.retries > 0 && r.firstAttemptInfra);
  const attempts = results.reduce((n, r) => n + 1 + r.retries, 0);

  const historyPath = pathJoin(dir, 'history.jsonl');
  const history = existsSync(historyPath)
    ? parseHistory(readFileSync(historyPath, 'utf8'))
    : [];
  const current = toRunRecord(at, results);
  const flaky = flakyCases(history, current, {
    window: numberFromEnv('EVAL_RETRY_WINDOW', RETRY_WINDOW),
    limit: numberFromEnv('EVAL_RETRY_SHARE_LIMIT', RETRY_SHARE_LIMIT),
    minRuns: RETRY_MIN_RUNS,
  });

  writeFileSync(
    pathJoin(dir, 'last-run.json'),
    JSON.stringify(
      {
        at,
        passed,
        failed: results.length - passed,
        passedFirstAttempt: results.filter((r) => r.firstAttemptOk).length,
        attempts,
        retried: retried.map((r) => r.id),
        retriedTooOften: flaky,
        cases: results,
      },
      null,
      2,
    ),
  );
  appendFileSync(historyPath, `${JSON.stringify(current)}\n`);

  const byTag = new Map<string, { p: number; f: number }>();
  for (const r of results) {
    for (const t of r.tags) {
      const e = byTag.get(t) ?? { p: 0, f: 0 };
      if (r.ok) e.p++;
      else e.f++;
      byTag.set(t, e);
    }
  }
  say(
    `\n── eval scoreboard: ${passed}/${results.length} ` +
      `(${results.filter((r) => r.firstAttemptOk).length} on the first attempt; ` +
      `${attempts} conversations) ──`,
  );
  for (const [t, e] of [...byTag].sort()) {
    say(`  ${t.padEnd(12)} ${e.p}/${e.p + e.f}`);
  }
  for (const r of results.filter((x) => !x.ok)) {
    say(`  ✗ ${r.id}: ${r.error?.slice(0, 120)}`);
  }
  if (retried.length) {
    say(
      `  needed a retry (${retried.length}): ${retried.map((r) => r.id).join(', ')}`,
    );
    for (const r of retried) {
      say(`    ${r.id} first attempt: ${r.firstAttempt?.error?.slice(0, 160) ?? ''}`);
    }
  } else {
    say('  needed a retry: none');
  }
  if (infraRetried.length) {
    say(
      `  retried after a refused or dropped session, not counted: ` +
        infraRetried.map((r) => r.id).join(', '),
    );
  }
  for (const f of flaky) {
    say(
      `  ✗ ${f.id} needed a retry in ${f.retriedRuns} of its last ${f.runs} runs ` +
        `(${Math.round(f.share * 100)}%): that is a fault, not a flake`,
    );
  }
  return flaky;
}

/** For tests: forget every recorded attempt. */
export function resetScoreboard(): void {
  attemptsById.clear();
}
