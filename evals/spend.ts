// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// What the evals spend, and a budget they cannot run past.
//
// Why. Every eval conversation is a paid Live session, and a day of
// repeated batteries once ran the key into its project's monthly spending
// cap, which then refused every session, the app's included. Nothing was
// adding the conversations up. So:
//
//   - every conversation the driver runs, and every judge call, is written
//     to a ledger with its token counts and an estimate of its cost;
//   - the driver refuses to open a session unless a budget has been set and
//     the next conversation fits inside it;
//   - `npm run eval:spend` prints the totals for the day, the month and the
//     budget, and `npm run eval:budget -- <dollars> "<note>"` sets a budget.
//
// The ledger lives outside the repository (EVAL_SPEND_DIR, by default a
// folder in the home directory) because the total that matters is the
// key's, across every checkout and worktree that runs evals with it.
//
// Limits. The figures are estimates from token counts and list prices, not
// a bill, and the provider's own spend page lags by minutes. A run in
// another place with the same key (another machine, the live contract
// suite, the app itself) is not in the ledger. Check the estimate against a
// bill from time to time; `tokens` and `usdTokens` are kept for that.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join as pathJoin } from 'node:path';
import {
  WEATHERBOT_LIVE_MODEL,
  WEATHERBOT_LIVE_MODEL_PRICE,
  WEATHERBOT_LIVE_MODEL_PRICE_CHECKED_ON,
} from '../src/agent/liveModel';

// ─── Prices ─────────────────────────────────────────────────────────────

/** Dollars per million tokens. A missing cached price means the model has
 * no cache discount: its cached tokens are billed as ordinary input. */
export interface ModelPrice {
  textIn: number;
  audioIn: number;
  textOut: number;
  audioOut: number;
  cachedTextIn?: number;
  cachedAudioIn?: number;
}

/** The judge's price, read from a bill of December 2026. Its key must stay
 * equal to JUDGE_MODEL in harness.ts (spend.test.ts checks). */
const JUDGE_PRICE: ModelPrice = { textIn: 0.5, audioIn: 1.0, textOut: 3.0, audioOut: 3.0 };

/** The day the Live model's prices were last read from the provider's
 * pricing page. Printed with every run's estimate. */
export const PRICES_CHECKED_ON = WEATHERBOT_LIVE_MODEL_PRICE_CHECKED_ON;

/** The Live model's prices sit beside its id (src/agent/liveModel.ts), the
 * one file that may name it. */
export const PRICES: Record<string, ModelPrice> = {
  [WEATHERBOT_LIVE_MODEL]: WEATHERBOT_LIVE_MODEL_PRICE,
  'gemini-3-flash-preview': JUDGE_PRICE,
};

/** Any other model is priced at the Live list prices with no cache
 * discount: right for the Live models that list no cached price, and never
 * low for an id this table does not know. */
export const UNKNOWN_MODEL_PRICE: ModelPrice = {
  textIn: 0.75,
  audioIn: 3.0,
  textOut: 4.5,
  audioOut: 12.0,
};

export function priceOf(model: string): ModelPrice {
  return PRICES[model] ?? UNKNOWN_MODEL_PRICE;
}

// ─── Token counts ───────────────────────────────────────────────────────

/** Tokens of one conversation, by how they are billed. The input counts
 * are uncached; the cached ones are counted apart. */
export interface TokenTotals {
  textIn: number;
  audioIn: number;
  cachedTextIn: number;
  cachedAudioIn: number;
  textOut: number;
  audioOut: number;
  /** How many usage reports were added up. */
  reports: number;
}

export function emptyTokens(): TokenTotals {
  return { textIn: 0, audioIn: 0, cachedTextIn: 0, cachedAudioIn: 0, textOut: 0, audioOut: 0, reports: 0 };
}

interface ModalityCount {
  modality?: string;
  tokenCount?: number;
}

/** The fields of a Live session's usage report that are read here. */
export interface UsageReport {
  promptTokenCount?: number;
  promptTokensDetails?: ModalityCount[];
  cachedContentTokenCount?: number;
  cacheTokensDetails?: ModalityCount[];
  responseTokenCount?: number;
  responseTokensDetails?: ModalityCount[];
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
}

const isAudio = (m: ModalityCount) => String(m.modality ?? '').toUpperCase() === 'AUDIO';
const sumOf = (list: ModalityCount[] | undefined, pick: (m: ModalityCount) => boolean) =>
  (list ?? []).filter(pick).reduce((n, m) => n + (m.tokenCount ?? 0), 0);

/**
 * Add one usage report to a conversation's totals. Where a report gives no
 * breakdown by modality, the doubt goes to the dearer side: output counts
 * as audio.
 *
 * Reports are ADDED UP. A Live session bills each generation for the whole
 * prompt it read, so a report per generation is what the bill counts. If a
 * model ever sent running totals instead, this would estimate high, which
 * is the safe direction for a budget.
 */
export function addUsage(totals: TokenTotals, u: UsageReport | undefined | null): TokenTotals {
  if (!u) return totals;
  const prompt = u.promptTokenCount ?? 0;
  const cached = Math.min(u.cachedContentTokenCount ?? 0, prompt);
  const promptAudio = Math.min(sumOf(u.promptTokensDetails, isAudio), prompt);
  const cachedAudio = Math.min(sumOf(u.cacheTokensDetails, isAudio), cached, promptAudio);
  const cachedText = cached - cachedAudio;
  const audioIn = promptAudio - cachedAudio;
  const textIn = Math.max(0, prompt - promptAudio - cachedText);

  const response = u.responseTokenCount ?? 0;
  const hasBreakdown = (u.responseTokensDetails ?? []).length > 0;
  const responseText = hasBreakdown
    ? Math.min(sumOf(u.responseTokensDetails, (m) => !isAudio(m)), response)
    : 0;

  return {
    // Tool results come back to the model as text input, counted apart
    // from the prompt.
    textIn: totals.textIn + textIn + (u.toolUsePromptTokenCount ?? 0),
    audioIn: totals.audioIn + audioIn,
    cachedTextIn: totals.cachedTextIn + cachedText,
    cachedAudioIn: totals.cachedAudioIn + cachedAudio,
    // Thoughts are billed as text output.
    textOut: totals.textOut + responseText + (u.thoughtsTokenCount ?? 0),
    audioOut: totals.audioOut + (response - responseText),
    reports: totals.reports + 1,
  };
}

/** Dollars for a conversation's tokens at a model's list price. */
export function usdOfTokens(t: TokenTotals, model: string): number {
  const p = priceOf(model);
  const perMillion =
    t.textIn * p.textIn +
    t.audioIn * p.audioIn +
    t.cachedTextIn * (p.cachedTextIn ?? p.textIn) +
    t.cachedAudioIn * (p.cachedAudioIn ?? p.audioIn) +
    t.textOut * p.textOut +
    t.audioOut * p.audioOut;
  return perMillion / 1_000_000;
}

// ─── Ledger ─────────────────────────────────────────────────────────────

export type SpendKind = 'live' | 'judge';

/** What a conversation counts for when its token estimate is lower: the
 * average measured from a bill (2026-12-22, about 400 corpus
 * conversations on the model of that day). The token estimate has not yet been
 * checked against a bill; until it has, the ledger never counts a
 * conversation for less than this. */
export const LIVE_FLOOR_USD = 0.025;
export const JUDGE_FLOOR_USD = 0.001;

/** Room the budget must still have for the next call to start: a
 * conversation that draws a chart costs about twice the average. */
export const RESERVE_USD: Record<SpendKind, number> = { live: 0.06, judge: 0.005 };

export interface LedgerEntry {
  /** UTC, ISO 8601. */
  at: string;
  kind: SpendKind;
  model: string;
  /** The case id, or whatever the caller named the conversation. */
  label?: string;
  /** One id per process, so a run's conversations can be added up. */
  run: string;
  turns?: number;
  toolCalls?: number;
  ms?: number;
  /** False when the conversation threw; it was billed all the same. */
  ok: boolean;
  tokens: TokenTotals;
  /** The estimate from tokens and list prices alone. */
  usdTokens: number;
  /** What the ledger counts: the token estimate, or the floor if higher. */
  usd: number;
}

export interface Budget {
  approvedUsd: number;
  /** UTC, ISO 8601: spending from this moment counts against the budget. */
  since: string;
  /** Who approved it and when, in the approver's words where possible. */
  note: string;
}

export function countedUsd(kind: SpendKind, usdTokens: number): number {
  const floor = kind === 'live' ? LIVE_FLOOR_USD : JUDGE_FLOOR_USD;
  return Math.max(usdTokens, floor);
}

export function parseLedger(text: string): LedgerEntry[] {
  const entries: LedgerEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as LedgerEntry;
      if (typeof e.at === 'string' && typeof e.usd === 'number') entries.push(e);
    } catch {
      // A torn line (two processes, a crash) loses one entry, not the ledger.
    }
  }
  return entries;
}

/** The Pacific calendar day of an instant, as YYYY-MM-DD: the provider's
 * billing day, and the owner's. */
export function pacificDay(at: Date | string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(typeof at === 'string' ? new Date(at) : at);
}

export interface SpendSummary {
  today: { usd: number; conversations: number };
  month: { usd: number; conversations: number };
  /** Spending since the budget began; null when there is no budget. */
  budget: { approvedUsd: number; spentUsd: number; leftUsd: number; since: string; note: string } | null;
  /** Average counted cost of the last conversations (up to 100), or the
   * floor when the ledger has none. */
  averageLiveUsd: number;
}

const sumUsd = (entries: LedgerEntry[]) => entries.reduce((n, e) => n + e.usd, 0);
const liveOnly = (entries: LedgerEntry[]) => entries.filter((e) => e.kind === 'live');

export function summarize(entries: LedgerEntry[], budget: Budget | null, now: Date): SpendSummary {
  const day = pacificDay(now);
  const today = entries.filter((e) => pacificDay(e.at) === day);
  const month = entries.filter((e) => pacificDay(e.at).slice(0, 7) === day.slice(0, 7));
  const recent = liveOnly(entries).slice(-100);
  const spent = budget ? sumUsd(entries.filter((e) => e.at >= budget.since)) : 0;
  return {
    today: { usd: sumUsd(today), conversations: liveOnly(today).length },
    month: { usd: sumUsd(month), conversations: liveOnly(month).length },
    budget: budget
      ? {
          approvedUsd: budget.approvedUsd,
          spentUsd: spent,
          leftUsd: budget.approvedUsd - spent,
          since: budget.since,
          note: budget.note,
        }
      : null,
    averageLiveUsd: recent.length ? sumUsd(recent) / recent.length : LIVE_FLOOR_USD,
  };
}

const dollars = (n: number) => `$${n.toFixed(2)}`;
const HOW_TO_SET = 'npm run eval:budget -- <dollars> "<who approved it and when>"';

export function formatSummary(s: SpendSummary): string {
  const lines = [
    `eval spend (estimates): today ${dollars(s.today.usd)} over ${s.today.conversations} conversations; ` +
      `this month ${dollars(s.month.usd)} over ${s.month.conversations}; ` +
      `about $${s.averageLiveUsd.toFixed(3)} a conversation lately`,
  ];
  if (s.budget) {
    const fits = Math.max(0, Math.floor(s.budget.leftUsd / Math.max(s.averageLiveUsd, 1e-9)));
    lines.push(
      `budget: ${dollars(s.budget.spentUsd)} spent of ${dollars(s.budget.approvedUsd)} ` +
        `(${s.budget.note}); ${dollars(Math.max(0, s.budget.leftUsd))} left, ` +
        `room for about ${fits} more conversations`,
    );
  } else {
    lines.push('budget: none set, so no eval conversation will start');
  }
  return lines.join('\n');
}

// ─── A run, and a batch before it starts ────────────────────────────────

export function addTokens(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    textIn: a.textIn + b.textIn,
    audioIn: a.audioIn + b.audioIn,
    cachedTextIn: a.cachedTextIn + b.cachedTextIn,
    cachedAudioIn: a.cachedAudioIn + b.cachedAudioIn,
    textOut: a.textOut + b.textOut,
    audioOut: a.audioOut + b.audioOut,
    reports: a.reports + b.reports,
  };
}

const count = (n: number) => Math.round(n).toLocaleString('en-US');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Tokens by how they are billed, in the bill's own terms, so a day of the
 * ledger can be laid beside a day of the billing export. */
export function formatTokens(t: TokenTotals): string {
  return (
    `${count(t.textIn)} text in, ${count(t.cachedTextIn)} cached text in, ` +
    `${count(t.textOut)} text out, ${count(t.audioOut)} audio out, ` +
    `${count(t.audioIn + t.cachedAudioIn)} audio in`
  );
}

/** What a set of ledger entries (one run's, one day's) comes to. */
export interface RunTotals {
  conversations: number;
  /** Conversations that threw. They were billed all the same. */
  failed: number;
  judgeCalls: number;
  tokens: TokenTotals;
  usd: number;
}

export function runTotals(entries: LedgerEntry[]): RunTotals {
  const live = liveOnly(entries);
  return {
    conversations: live.length,
    failed: live.filter((e) => !e.ok).length,
    judgeCalls: entries.length - live.length,
    tokens: entries.reduce((t, e) => addTokens(t, e.tokens), emptyTokens()),
    usd: sumUsd(entries),
  };
}

export function formatRun(t: RunTotals, what = 'this run'): string {
  const failed = t.failed ? ` (${t.failed} failed)` : '';
  return (
    `${what}: ${plural(t.conversations, 'conversation')}${failed}, ${plural(t.judgeCalls, 'judge call')}, ` +
    `estimated ${dollars(t.usd)}\n` +
    `  tokens: ${formatTokens(t.tokens)} (list prices checked ${PRICES_CHECKED_ON})`
  );
}

/** What a batch is expected to cost, worked out before its first
 * conversation. A guide, not a bill: retries and charts cost more. */
export interface BatchEstimate {
  conversations: number;
  perConversationUsd: number;
  usd: number;
  /** Null when no budget is set. */
  leftUsd: number | null;
  fits: boolean;
}

export function estimateBatch(conversations: number, s: SpendSummary): BatchEstimate {
  const usd = conversations * s.averageLiveUsd;
  const leftUsd = s.budget ? s.budget.leftUsd : null;
  return {
    conversations,
    perConversationUsd: s.averageLiveUsd,
    usd,
    leftUsd,
    fits: leftUsd !== null && usd <= leftUsd,
  };
}

export function formatBatch(e: BatchEstimate): string {
  const left = e.leftUsd === null ? 'no budget is set' : `${dollars(Math.max(0, e.leftUsd))} is left in the budget`;
  return (
    `this run: ${plural(e.conversations, 'conversation')} planned, estimated ${dollars(e.usd)} ` +
    `at $${e.perConversationUsd.toFixed(3)} each before retries; ${left}`
  );
}

/** Throws when a batch should not start: a batch that cannot finish
 * inside the budget is money spent on half an answer. */
export function assertBatchFits(e: BatchEstimate): void {
  if (e.leftUsd === null) {
    throw new BudgetError(
      'No eval budget is set. Each eval conversation is a paid Live session, so the driver ' +
        `will not open one until a budget exists. Set one with: ${HOW_TO_SET}`,
    );
  }
  if (!e.fits) {
    throw new BudgetError(
      `Not started: ${formatBatch(e)}. Run fewer cases, or stop here: ` +
        `a further budget is the owner's to approve (${HOW_TO_SET}).`,
    );
  }
}

// ─── The guard ──────────────────────────────────────────────────────────

/** The driver stopped before spending. Not a failure of the case. */
export class BudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetError';
  }
}

/** Throws when the next call of this kind does not fit in the budget. */
export function assertRoom(entries: LedgerEntry[], budget: Budget | null, kind: SpendKind): void {
  if (!budget) {
    throw new BudgetError(
      'No eval budget is set. Each eval conversation is a paid Live session, so the driver ' +
        `will not open one until a budget exists. Set one with: ${HOW_TO_SET}`,
    );
  }
  const spent = sumUsd(entries.filter((e) => e.at >= budget.since));
  if (spent + RESERVE_USD[kind] > budget.approvedUsd) {
    throw new BudgetError(
      `Eval budget reached: ${dollars(spent)} spent of ${dollars(budget.approvedUsd)} ` +
        `(${budget.note}), and the next ${kind === 'live' ? 'conversation' : 'judge call'} may cost ` +
        `up to ${dollars(RESERVE_USD[kind])}. Stop here. A further budget is the owner's to approve: ${HOW_TO_SET}`,
    );
  }
}

export interface SpendGuard {
  /** Throws BudgetError when the next call does not fit in the budget. */
  check(kind: SpendKind): void;
  /** Write down a call that was made. Never throws. */
  record(entry: Omit<LedgerEntry, 'at' | 'run' | 'usdTokens' | 'usd'>): LedgerEntry;
  /** The totals as of now. */
  summary(): SpendSummary;
  /** What this process has spent so far. */
  run(): RunTotals;
}

export interface LedgerSpendOptions {
  /** Where ledger.jsonl and budget.json live. */
  dir?: string;
  now?: () => Date;
  env?: Record<string, string | undefined>;
  run?: string;
}

export function spendDir(env: Record<string, string | undefined> = process.env): string {
  return env.EVAL_SPEND_DIR || pathJoin(homedir(), '.weatherbot-evals');
}

export function readBudget(dir: string, env: Record<string, string | undefined> = process.env): Budget | null {
  const path = pathJoin(dir, 'budget.json');
  let fromFile: Budget | null = null;
  if (existsSync(path)) {
    try {
      const b = JSON.parse(readFileSync(path, 'utf8')) as Budget;
      if (Number.isFinite(b.approvedUsd) && typeof b.since === 'string') fromFile = b;
    } catch {
      fromFile = null;
    }
  }
  // EVAL_BUDGET_USD is for a machine with no budget file (CI): a cap on
  // everything in that machine's ledger.
  const fromEnv = Number(env.EVAL_BUDGET_USD);
  if (env.EVAL_BUDGET_USD && Number.isFinite(fromEnv) && !fromFile) {
    return { approvedUsd: fromEnv, since: '1970-01-01T00:00:00.000Z', note: 'EVAL_BUDGET_USD' };
  }
  return fromFile;
}

export function writeBudget(dir: string, budget: Budget): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(pathJoin(dir, 'budget.json'), `${JSON.stringify(budget, null, 2)}\n`);
}

export function readLedger(dir: string): LedgerEntry[] {
  const path = pathJoin(dir, 'ledger.jsonl');
  return existsSync(path) ? parseLedger(readFileSync(path, 'utf8')) : [];
}

/** The guard the driver uses unless a test hands it another: the ledger
 * and budget files in EVAL_SPEND_DIR. */
export function ledgerSpend(opts: LedgerSpendOptions = {}): SpendGuard {
  const env = opts.env ?? process.env;
  const dir = opts.dir ?? spendDir(env);
  const now = opts.now ?? (() => new Date());
  const runId = opts.run ?? env.EVAL_RUN_ID ?? `${now().toISOString()}-${process.pid}`;
  return {
    check(kind) {
      assertRoom(readLedger(dir), readBudget(dir, env), kind);
    },
    record(partial) {
      const usdTokens = usdOfTokens(partial.tokens, partial.model);
      const entry: LedgerEntry = {
        at: now().toISOString(),
        run: runId,
        ...partial,
        usdTokens: Number(usdTokens.toFixed(6)),
        usd: Number(countedUsd(partial.kind, usdTokens).toFixed(6)),
      };
      try {
        mkdirSync(dir, { recursive: true });
        appendFileSync(pathJoin(dir, 'ledger.jsonl'), `${JSON.stringify(entry)}\n`);
      } catch (err) {
        console.error(`[spend] could not write the ledger: ${(err as Error).message}`);
      }
      return entry;
    },
    summary() {
      return summarize(readLedger(dir), readBudget(dir, env), now());
    },
    run() {
      return runTotals(readLedger(dir).filter((e) => e.run === runId));
    },
  };
}

/** A guard that keeps its ledger in memory, for tests. */
export function memorySpend(
  budgetUsd: number | null = 1_000,
  now: () => Date = () => new Date(),
): SpendGuard & { entries: LedgerEntry[] } {
  const entries: LedgerEntry[] = [];
  const budget: Budget | null =
    budgetUsd === null ? null : { approvedUsd: budgetUsd, since: '1970-01-01T00:00:00.000Z', note: 'test' };
  return {
    entries,
    check(kind) {
      assertRoom(entries, budget, kind);
    },
    record(partial) {
      const usdTokens = usdOfTokens(partial.tokens, partial.model);
      const entry: LedgerEntry = {
        at: now().toISOString(),
        run: 'test',
        ...partial,
        usdTokens,
        usd: countedUsd(partial.kind, usdTokens),
      };
      entries.push(entry);
      return entry;
    },
    summary() {
      return summarize(entries, budget, now());
    },
    run() {
      return runTotals(entries);
    },
  };
}

let shared: SpendGuard | null = null;

/** One guard per process, so every conversation of a run carries the same
 * run id. */
export function defaultSpend(): SpendGuard {
  shared ??= ledgerSpend();
  return shared;
}
