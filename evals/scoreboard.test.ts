// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  flakyCases,
  foldAttempts,
  isInfraError,
  parseHistory,
  recordCaseResult,
  resetScoreboard,
  toRunRecord,
  writeScoreboard,
  type CaseAttempt,
  type RunRecord,
} from './scoreboard';

const attempt = (id: string, ok: boolean, extra: Partial<CaseAttempt> = {}): CaseAttempt => ({
  id,
  tags: ['time'],
  ok,
  ms: 1000,
  ...(ok ? {} : { error: 'states a clock time that is not local' }),
  ...extra,
});

const run = (at: string, cases: Record<string, boolean>): RunRecord => ({
  at,
  cases: Object.fromEntries(
    Object.entries(cases).map(([id, retried]) => [id, { ok: true, retried }]),
  ),
});

const OPTS = { window: 10, limit: 0.2, minRuns: 3 };

describe('foldAttempts', () => {
  it('records a first-time pass as no retries', () => {
    const r = foldAttempts([attempt('C01', true)]);
    expect(r).toMatchObject({ id: 'C01', ok: true, firstAttemptOk: true, retries: 0 });
    expect(r.firstAttempt).toBeUndefined();
  });

  it('keeps the failed first attempt of a case that passed on retry', () => {
    const r = foldAttempts([
      attempt('C38', false, { answers: ['from ten thirty-eight to eleven oh seven PM'] }),
      attempt('C38', true, { answers: ['last Sunday from two thirty-eight to three oh seven'] }),
    ]);
    // The attempt that counted is the last one, as before…
    expect(r.ok).toBe(true);
    expect(r.answers).toEqual(['last Sunday from two thirty-eight to three oh seven']);
    // …and the first is no longer lost.
    expect(r.firstAttemptOk).toBe(false);
    expect(r.retries).toBe(1);
    expect(r.firstAttempt?.error).toMatch(/not local/);
    expect(r.firstAttempt?.answers).toEqual(['from ten thirty-eight to eleven oh seven PM']);
    expect(r.firstAttemptInfra).toBeUndefined();
  });

  it('reports a case that failed twice as failed, with one retry', () => {
    const r = foldAttempts([attempt('C09', false), attempt('C09', false)]);
    expect(r).toMatchObject({ ok: false, firstAttemptOk: false, retries: 1 });
  });

  it('marks a retry after a refused session as not the agent\'s', () => {
    const r = foldAttempts([
      attempt('C52', false, {
        error: 'live setup rejected by the server: code=1011 reason=Your project is temporarily rate-limited',
      }),
      attempt('C52', true),
    ]);
    expect(r.firstAttemptInfra).toBe(true);
    expect(toRunRecord('t', [r]).cases.C52.retried).toBe(false);
  });
});

describe('isInfraError', () => {
  it('tells a refused session from a wrong answer', () => {
    expect(isInfraError('live setup rejected by the server: code=1011')).toBe(true);
    expect(isInfraError('RESOURCE_EXHAUSTED: quota')).toBe(true);
    expect(isInfraError('states a clock time that is not local ("nine in the morning")')).toBe(false);
    expect(isInfraError(undefined)).toBe(false);
  });
});

describe('flakyCases', () => {
  it('lets one retry pass when the case has been steady', () => {
    const history = Array.from({ length: 9 }, (_, i) => run(`r${i}`, { C38: false }));
    expect(flakyCases(history, run('now', { C38: true }), OPTS)).toEqual([]);
  });

  it('flags a case that needed a retry in three of its last ten runs', () => {
    const history = [
      ...Array.from({ length: 7 }, (_, i) => run(`r${i}`, { C38: false })),
      run('r7', { C38: true }),
      run('r8', { C38: true }),
    ];
    expect(flakyCases(history, run('now', { C38: true }), OPTS)).toEqual([
      { id: 'C38', retriedRuns: 3, runs: 10, share: 0.3 },
    ]);
  });

  it('does not flag a case that passed first time today, whatever its past', () => {
    const history = Array.from({ length: 9 }, (_, i) => run(`r${i}`, { C38: true }));
    expect(flakyCases(history, run('now', { C38: false }), OPTS)).toEqual([]);
  });

  it('needs three runs on record before it calls anything a rate', () => {
    expect(flakyCases([run('r0', { C38: true })], run('now', { C38: true }), OPTS)).toEqual([]);
    expect(
      flakyCases([run('r0', { C38: true }), run('r1', { C38: false })], run('now', { C38: true }), OPTS),
    ).toHaveLength(1);
  });

  it('looks only at runs that included the case, and only the last ten', () => {
    const history = [
      // Old trouble, outside the window of ten.
      ...Array.from({ length: 5 }, (_, i) => run(`old${i}`, { C38: true })),
      // Subset runs that did not include the case.
      ...Array.from({ length: 20 }, (_, i) => run(`sub${i}`, { C03: false })),
      ...Array.from({ length: 9 }, (_, i) => run(`r${i}`, { C38: false })),
    ];
    expect(flakyCases(history, run('now', { C38: true }), OPTS)).toEqual([]);
  });
});

describe('parseHistory', () => {
  it('skips a torn line', () => {
    const text = `${JSON.stringify(run('a', { C01: false }))}\n{"at":"b","cas\n\n`;
    expect(parseHistory(text).map((r) => r.at)).toEqual(['a']);
  });
});

describe('writeScoreboard', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'scoreboard-'));
    resetScoreboard();
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    resetScoreboard();
    vi.restoreAllMocks();
  });

  it('writes first attempts and retry counts, and appends to the history', () => {
    recordCaseResult(attempt('C03', true));
    recordCaseResult(attempt('C38', false));
    recordCaseResult(attempt('C38', true));
    expect(writeScoreboard(dir)).toEqual([]);

    const last = JSON.parse(readFileSync(join(dir, 'last-run.json'), 'utf8'));
    expect(last).toMatchObject({
      passed: 2,
      failed: 0,
      passedFirstAttempt: 1,
      attempts: 3,
      retried: ['C38'],
      retriedTooOften: [],
    });
    expect(last.cases.find((c: { id: string }) => c.id === 'C38')).toMatchObject({
      ok: true,
      firstAttemptOk: false,
      retries: 1,
    });
    const history = parseHistory(readFileSync(join(dir, 'history.jsonl'), 'utf8'));
    expect(history).toHaveLength(1);
    expect(history[0].cases).toEqual({
      C03: { ok: true, retried: false },
      C38: { ok: true, retried: true },
    });

    const printed = (process.stdout.write as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => String(c[0]))
      .join('');
    expect(printed).toContain('needed a retry (1): C38');
    expect(printed).toContain('1 on the first attempt');
  });

  it('returns the case that has needed a retry too often', () => {
    writeFileSync(
      join(dir, 'history.jsonl'),
      [run('r0', { C38: true }), run('r1', { C38: false }), run('r2', { C38: true })]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    recordCaseResult(attempt('C38', false));
    recordCaseResult(attempt('C38', true));
    const flaky = writeScoreboard(dir);
    expect(flaky).toEqual([{ id: 'C38', retriedRuns: 3, runs: 4, share: 0.75 }]);
  });

  it('says so when no case needed a retry', () => {
    recordCaseResult(attempt('C03', true));
    writeScoreboard(dir);
    const printed = (process.stdout.write as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => String(c[0]))
      .join('');
    expect(printed).toContain('needed a retry: none');
  });
});
