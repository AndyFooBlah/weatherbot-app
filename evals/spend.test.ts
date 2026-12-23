// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// The spend ledger and the budget guard (spend.ts). No model, no network:
// token arithmetic, the ledger's totals, and the refusals.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WEATHERBOT_LIVE_MODEL as LIVE } from '../src/agent/liveModel';
import { JUDGE_MODEL } from './harness';
import {
  BudgetError,
  BILL_MODEL,
  LIVE_AVERAGE_USD,
  billModelUsd,
  PRICES,
  PRICES_CHECKED_ON,
  RESERVE_USD,
  addUsage,
  assertBatchFits,
  assertRoom,
  countedUsd,
  emptyTokens,
  estimateBatch,
  formatBatch,
  formatRun,
  formatSummary,
  ledgerSpend,
  pacificDay,
  parseLedger,
  readBudget,
  runTotals,
  summarize,
  usdOfTokens,
  writeBudget,
  type Budget,
  type LedgerEntry,
} from './spend';

const entry = (at: string, usd: number, kind: LedgerEntry['kind'] = 'live'): LedgerEntry => ({
  at,
  kind,
  model: LIVE,
  run: 'r',
  ok: true,
  tokens: emptyTokens(),
  usdTokens: usd,
  usd,
});

describe('token counts', () => {
  it('splits a report into uncached and cached input, by modality', () => {
    const t = addUsage(emptyTokens(), {
      promptTokenCount: 16_000,
      promptTokensDetails: [
        { modality: 'TEXT', tokenCount: 15_500 },
        { modality: 'AUDIO', tokenCount: 500 },
      ],
      cachedContentTokenCount: 15_100,
      cacheTokensDetails: [
        { modality: 'TEXT', tokenCount: 15_000 },
        { modality: 'AUDIO', tokenCount: 100 },
      ],
      responseTokenCount: 90,
      responseTokensDetails: [
        { modality: 'AUDIO', tokenCount: 70 },
        { modality: 'TEXT', tokenCount: 20 },
      ],
      thoughtsTokenCount: 30,
      toolUsePromptTokenCount: 400,
    });
    expect(t).toEqual({
      textIn: 500 + 400, // uncached prompt text, plus the tool results
      audioIn: 400,
      cachedTextIn: 15_000,
      cachedAudioIn: 100,
      textOut: 20 + 30, // spoken text, plus thoughts
      audioOut: 70,
      reports: 1,
    });
  });

  it('with no breakdown, counts the prompt as text and the response as audio (the dearer side)', () => {
    const t = addUsage(emptyTokens(), { promptTokenCount: 1_000, responseTokenCount: 50 });
    expect(t).toMatchObject({ textIn: 1_000, audioIn: 0, textOut: 0, audioOut: 50 });
  });

  it('adds reports up, and ignores a missing one', () => {
    let t = addUsage(emptyTokens(), { promptTokenCount: 100 });
    t = addUsage(t, undefined);
    t = addUsage(t, { promptTokenCount: 200, cachedContentTokenCount: 150 });
    expect(t).toMatchObject({ textIn: 150, cachedTextIn: 150, reports: 2 });
  });

  it('never counts more cached tokens than the prompt held', () => {
    const t = addUsage(emptyTokens(), { promptTokenCount: 100, cachedContentTokenCount: 500 });
    expect(t).toMatchObject({ textIn: 0, cachedTextIn: 100 });
  });
});

describe('dollars', () => {
  const million = { ...emptyTokens(), textIn: 1_000_000, cachedTextIn: 1_000_000, audioOut: 1_000_000 };

  it('prices cached input at the cached rate where the model has one', () => {
    expect(usdOfTokens(million, LIVE)).toBeCloseTo(0.75 + 0.0375 + 12, 6);
  });

  it('prices any other model at the Live list prices with no cache discount', () => {
    expect(usdOfTokens(million, 'some-other-model')).toBeCloseTo(0.75 + 0.75 + 12, 6);
  });

  it('has a price for the model the evals run and for the judge', () => {
    expect(PRICES[LIVE]).toBeDefined();
    expect(PRICES[JUDGE_MODEL]).toBeDefined();
  });

  it('a typical conversation comes to about what the bill showed', () => {
    // 23,000 uncached and 20,000 cached text tokens in, about 300 audio and
    // 1,100 text tokens out: the averages of a one-turn conversation.
    const t = { ...emptyTokens(), textIn: 23_000, cachedTextIn: 20_000, audioOut: 300, textOut: 1_100 };
    expect(usdOfTokens(t, LIVE)).toBeGreaterThan(0.02);
    expect(usdOfTokens(t, LIVE)).toBeLessThan(0.03);
  });

  it('never counts a conversation for less than the bill model gives for its shape', () => {
    // One turn and two tool calls are three model steps: the session's
    // opening and two more.
    const usual = BILL_MODEL.openUsd + 2 * BILL_MODEL.stepUsd;
    expect(billModelUsd({ turns: 1, toolCalls: 2 })).toBeCloseTo(usual, 9);
    expect(countedUsd('live', 0.001, { turns: 1, toolCalls: 2 })).toBeCloseTo(usual, 9);
    expect(countedUsd('live', 0.2, { turns: 1, toolCalls: 2 })).toBe(0.2);
    expect(countedUsd('judge', 0)).toBeGreaterThan(0);
    // An entry that does not say its shape is counted as the usual one.
    expect(billModelUsd()).toBeCloseTo(usual, 9);
    expect(countedUsd('live', 0)).toBeCloseTo(usual, 9);
  });

  it('counts more for more steps and for rows of tool results', () => {
    const oneTurn = billModelUsd({ turns: 1, toolCalls: 2 });
    // A question and two follow-ups, a tool call in each: six steps.
    const threeTurns = billModelUsd({ turns: 3, toolCalls: 3 });
    expect(threeTurns - oneTurn).toBeCloseTo(3 * BILL_MODEL.stepUsd, 9);
    // A day of five-minute readings for a chart is about 90,000 characters.
    const chart = billModelUsd({ turns: 1, toolCalls: 2, toolResultChars: 90_000 });
    expect(chart - oneTurn).toBeCloseTo(0.0225, 6);
    // A session that opened and did nothing more still read the prompt.
    expect(billModelUsd({ turns: 0, toolCalls: 0 })).toBe(BILL_MODEL.openUsd);
  });

  it('gives what the bill showed for the usual shapes', () => {
    // A one-turn question: about two and a half cents.
    expect(billModelUsd({ turns: 1, toolCalls: 2 })).toBeGreaterThan(0.023);
    expect(billModelUsd({ turns: 1, toolCalls: 2 })).toBeLessThan(0.027);
    // A question with two follow-ups: about four cents.
    expect(billModelUsd({ turns: 3, toolCalls: 3 })).toBeGreaterThan(0.039);
    expect(billModelUsd({ turns: 3, toolCalls: 3 })).toBeLessThan(0.045);
    // A day chart and a follow-up question about it: more than the reserve
    // the guard used to keep, less than the one it keeps now.
    const chartFollowUp = billModelUsd({ turns: 2, toolCalls: 3, toolResultChars: 90_000 });
    expect(chartFollowUp).toBeGreaterThan(0.055);
    expect(chartFollowUp).toBeLessThan(RESERVE_USD.live);
  });
});

describe('the ledger', () => {
  it('reads what it can and skips a torn line', () => {
    const text = `${JSON.stringify(entry('2026-12-22T20:00:00.000Z', 0.03))}\n{"at":"2026-12-22T20:0\n\n${JSON.stringify(entry('2026-12-22T20:01:00.000Z', 0.04))}\n`;
    expect(parseLedger(text).map((e) => e.usd)).toEqual([0.03, 0.04]);
  });

  it('counts days and months on the Pacific calendar', () => {
    // 07:30 UTC on the 23rd is 11:30 PM Pacific on the 22nd.
    expect(pacificDay('2026-12-23T07:30:00.000Z')).toBe('2026-12-22');
    expect(pacificDay('2026-12-23T08:30:00.000Z')).toBe('2026-12-23');
  });

  it('totals today, the month and the budget', () => {
    const entries = [
      entry('2026-11-30T20:00:00.000Z', 1.0), // last month
      entry('2026-12-01T20:00:00.000Z', 2.0), // this month, before the budget
      entry('2026-12-22T18:00:00.000Z', 0.5), // today, before the budget
      entry('2026-12-22T20:00:00.000Z', 0.25), // today, inside the budget
      entry('2026-12-22T20:05:00.000Z', 0.002, 'judge'),
    ];
    const budget: Budget = { approvedUsd: 12, since: '2026-12-22T19:00:00.000Z', note: 'owner, 22 December' };
    const s = summarize(entries, budget, new Date('2026-12-22T21:00:00.000Z'));
    expect(s.today.usd).toBeCloseTo(0.752, 6);
    expect(s.today.conversations).toBe(2);
    expect(s.month.usd).toBeCloseTo(2.752, 6);
    expect(s.month.conversations).toBe(3);
    expect(s.budget).toMatchObject({ approvedUsd: 12, since: budget.since });
    expect(s.budget!.spentUsd).toBeCloseTo(0.252, 6);
    expect(s.budget!.leftUsd).toBeCloseTo(11.748, 6);
    expect(formatSummary(s)).toContain('$0.25 spent of $12.00 (owner, 22 December)');
  });

  it('says so when there is no budget', () => {
    const s = summarize([], null, new Date('2026-12-22T21:00:00.000Z'));
    expect(s.budget).toBeNull();
    expect(s.averageLiveUsd).toBe(LIVE_AVERAGE_USD);
    expect(formatSummary(s)).toContain('none set');
  });
});

describe('the budget', () => {
  const budget: Budget = { approvedUsd: 1, since: '2026-12-22T19:00:00.000Z', note: 'test' };

  it('refuses when no budget is set, and says how to set one', () => {
    expect(() => assertRoom([], null, 'live')).toThrow(BudgetError);
    expect(() => assertRoom([], null, 'live')).toThrow(/npm run eval:budget/);
  });

  it('lets a conversation start while one more fits', () => {
    const spent = [entry('2026-12-22T20:00:00.000Z', 1 - RESERVE_USD.live)];
    expect(() => assertRoom(spent, budget, 'live')).not.toThrow();
  });

  it('refuses once one more conversation might cross the line', () => {
    const spent = [entry('2026-12-22T20:00:00.000Z', 1 - RESERVE_USD.live + 0.001)];
    expect(() => assertRoom(spent, budget, 'live')).toThrow(/Eval budget reached: \$0\.90 spent of \$1\.00/);
    // A judge call is small enough to still fit.
    expect(() => assertRoom(spent, budget, 'judge')).not.toThrow();
  });

  it('counts only what was spent since the budget began', () => {
    const before = [entry('2026-12-22T18:00:00.000Z', 50)];
    expect(() => assertRoom(before, budget, 'live')).not.toThrow();
  });
});

describe('a run', () => {
  const live = (textIn: number, ok = true): LedgerEntry => ({
    ...entry('2026-12-22T20:00:00.000Z', 0.03),
    ok,
    tokens: { ...emptyTokens(), textIn, cachedTextIn: 15_000, textOut: 40, audioOut: 300, reports: 2 },
  });

  it('adds up its conversations, its judge calls and its tokens by kind', () => {
    const judge: LedgerEntry = {
      ...entry('2026-12-22T20:01:00.000Z', 0.001, 'judge'),
      tokens: { ...emptyTokens(), textIn: 200, textOut: 400, reports: 1 },
    };
    const chart: LedgerEntry = { ...live(23_000), turns: 2, toolCalls: 3, toolResultChars: 90_000, usdShape: 0.0583 };
    const t = runTotals([chart, live(16_000, false), judge]);
    expect(t).toMatchObject({ conversations: 2, failed: 1, judgeCalls: 1, steps: 5, toolResultChars: 90_000 });
    expect(t.usd).toBeCloseTo(0.061, 6);
    // The two estimates of the conversations, side by side. An entry
    // written before the ledger kept its shape is counted as the usual one.
    expect(t.usdTokens).toBeCloseTo(0.06, 6);
    expect(t.usdShape).toBeCloseTo(0.0583 + billModelUsd(), 6);
    expect(t.tokens).toEqual({
      textIn: 39_200,
      audioIn: 0,
      cachedTextIn: 30_000,
      cachedAudioIn: 0,
      textOut: 480,
      audioOut: 600,
      reports: 5,
    });
    const text = formatRun(t);
    expect(text).toContain('this run: 2 conversations (1 failed), 1 judge call, estimated $0.06');
    expect(text).toContain('39,200 text in, 30,000 cached text in, 480 text out, 600 audio out, 0 audio in');
    expect(text).toContain(`list prices checked ${PRICES_CHECKED_ON}`);
    expect(text).toContain(
      `conversations two ways: $0.06 by tokens, $0.08 by shape (5 model steps, 90,000 characters of tool results; ` +
        `fitted to the bill of ${BILL_MODEL.fittedOn})`,
    );
  });

  it('carries the day its prices were checked', () => {
    expect(PRICES_CHECKED_ON).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('a batch, before it starts', () => {
  const now = new Date('2026-12-22T21:00:00.000Z');
  const budget: Budget = { approvedUsd: 2, since: '2026-12-22T19:00:00.000Z', note: 'test' };

  it('is estimated from the number of conversations and what one has cost lately', () => {
    const spent = [entry('2026-12-22T20:00:00.000Z', 0.04), entry('2026-12-22T20:01:00.000Z', 0.02)];
    const e = estimateBatch(57, summarize(spent, budget, now));
    expect(e.perConversationUsd).toBeCloseTo(0.03, 6);
    expect(e.usd).toBeCloseTo(1.71, 6);
    expect(e.leftUsd).toBeCloseTo(1.94, 6);
    expect(e.fits).toBe(true);
    expect(formatBatch(e)).toBe(
      'this run: 57 conversations planned, estimated $1.71 at $0.030 each before retries; $1.94 is left in the budget',
    );
    expect(() => assertBatchFits(e)).not.toThrow();
  });

  it('does not start when the whole batch would not fit', () => {
    // With an empty ledger a conversation is costed at the bill's average.
    const e = estimateBatch(100, summarize([], budget, now));
    expect(e.usd).toBeCloseTo(100 * LIVE_AVERAGE_USD, 6);
    expect(e.fits).toBe(false);
    expect(() => assertBatchFits(e)).toThrow(BudgetError);
    expect(() => assertBatchFits(e)).toThrow(/Not started: this run: 100 conversations planned, estimated \$3\.50/);
  });

  it('does not start without a budget, and says how to set one', () => {
    const e = estimateBatch(1, summarize([], null, now));
    expect(e.fits).toBe(false);
    expect(formatBatch(e)).toContain('no budget is set');
    expect(() => assertBatchFits(e)).toThrow(/npm run eval:budget/);
  });
});

describe('the ledger on disk', () => {
  it('totals only its own process as "this run"', () => {
    const shared = mkdtempSync(join(tmpdir(), 'eval-spend-run-'));
    try {
      const tokens = { ...emptyTokens(), textIn: 100_000 };
      const first = ledgerSpend({ dir: shared, env: {}, run: 'first' });
      const second = ledgerSpend({ dir: shared, env: {}, run: 'second' });
      first.record({ kind: 'live', model: LIVE, ok: true, tokens });
      first.record({ kind: 'live', model: LIVE, ok: true, tokens });
      second.record({ kind: 'live', model: LIVE, ok: true, tokens });
      expect(first.run()).toMatchObject({ conversations: 2, tokens: { textIn: 200_000 } });
      expect(second.run()).toMatchObject({ conversations: 1 });
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eval-spend-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const tokens = { ...emptyTokens(), textIn: 100_000 };
  const at = new Date('2026-12-22T20:00:00.000Z');

  it('refuses without a budget file, then counts each conversation against one', () => {
    const spend = ledgerSpend({ dir, env: {}, now: () => at, run: 'run-1' });
    expect(() => spend.check('live')).toThrow(BudgetError);

    writeBudget(dir, { approvedUsd: 0.2, since: '2026-12-22T19:00:00.000Z', note: 'test' });
    expect(() => spend.check('live')).not.toThrow();

    const written = spend.record({ kind: 'live', model: LIVE, label: 'C01', ok: true, tokens, turns: 1, toolCalls: 2 });
    // The larger of the two estimates is what counts.
    expect(written).toMatchObject({ at: at.toISOString(), run: 'run-1', usdTokens: 0.075, usdShape: 0.0246, usd: 0.075 });
    expect(JSON.parse(readFileSync(join(dir, 'ledger.jsonl'), 'utf8').trim())).toEqual(written);

    spend.record({ kind: 'live', model: LIVE, ok: false, tokens });
    // 0.15 spent of 0.20: one more conversation (up to 0.10) no longer fits.
    expect(() => spend.check('live')).toThrow(/Eval budget reached: \$0\.15 spent of \$0\.20/);
    expect(spend.summary().budget).toMatchObject({ approvedUsd: 0.2 });
  });

  it('a second process sees what the first one spent', () => {
    writeBudget(dir, { approvedUsd: 0.1, since: '2026-12-22T19:00:00.000Z', note: 'test' });
    ledgerSpend({ dir, env: {}, now: () => at }).record({ kind: 'live', model: LIVE, ok: true, tokens });
    expect(() => ledgerSpend({ dir, env: {}, now: () => at }).check('live')).toThrow(BudgetError);
  });

  it('EVAL_BUDGET_USD caps a machine that has no budget file, and never overrides a file', () => {
    expect(readBudget(dir, { EVAL_BUDGET_USD: '0.5' })).toMatchObject({ approvedUsd: 0.5 });
    expect(readBudget(dir, { EVAL_BUDGET_USD: 'lots' })).toBeNull();
    writeBudget(dir, { approvedUsd: 2, since: '2026-12-22T19:00:00.000Z', note: 'file' });
    expect(readBudget(dir, { EVAL_BUDGET_USD: '500' })).toMatchObject({ approvedUsd: 2, note: 'file' });
  });

  it('treats a damaged budget file as no budget', () => {
    writeFileSync(join(dir, 'budget.json'), '{not json');
    expect(readBudget(dir, {})).toBeNull();
  });
});
