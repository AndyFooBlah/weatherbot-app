// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// Corpus runner (weatherbot-app#22). One vitest test per EvalCase:
// scripted conversation through the headless driver → trajectory checks
// (agentevals superset + forbidden list) → the case's ground-truth check.
//
// On demand only (no schedule):
//   GEMINI_API_KEY=$(gcloud secrets versions access latest \
//       --secret=GEMINI_API_KEY --project=weatherbot-app) \
//   TOOLBOX_URL=https://weatherbot-toolbox-eval-....run.app \
//   npm run eval:corpus              # full corpus (~10 min)
//   npm run eval:corpus -- -t "[smoke]"   # fast gate
//
// retry:1 per case — live-model variance is real, and one wobble should
// not fail a run. But a case that needs its retry often is a fault, so the
// scoreboard (evals/results/last-run.json) keeps each case's FIRST attempt
// and its retry count, the run prints the cases that needed a retry, and
// the run fails when a case that needed one today has needed one in more
// than a fifth of its last ten runs (evals/results/history.jsonl; see
// scoreboard.ts).
//
// Every conversation is paid. The driver will not open one without a
// budget (npm run eval:budget), writes each to a ledger, and stops when the
// budget is reached; the run prints the day's and the month's totals before
// and after (spend.ts, and TESTING.md, "What the evals cost").

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CASES } from './cases';
import { runConversation, type ConversationResult } from './driver';
import {
  expectToolsUsed,
  newestObservation,
  recordCaseResult,
  writeScoreboard,
} from './harness';
import {
  BudgetError,
  assertBatchFits,
  defaultSpend,
  estimateBatch,
  formatBatch,
  formatRun,
  formatSummary,
} from './spend';
import { createToolboxTransport } from './toolboxTransport';

const apiKey = process.env.GEMINI_API_KEY;
const toolboxUrl = process.env.TOOLBOX_URL;
const enabled = Boolean(apiKey && toolboxUrl);

describe.skipIf(!enabled)('eval corpus', () => {
  // vitest insists the first argument be an object pattern; the suite, with
  // its tasks and their run modes, is the second.
  // eslint-disable-next-line no-empty-pattern
  beforeAll(async ({}, suite) => {
    // Freshness guard: the eval DB is a static snapshot. Aggregate cases
    // over "today"/"last night" degrade into no-data-disclosure checks as
    // it ages — still valid, but less coverage. Re-seed for a full run:
    //   (cd ../weatherbot && bash infra/07-seed-eval-db.sh)
    const newest = await newestObservation(createToolboxTransport(toolboxUrl!));
    const ageH = (Date.now() - newest.getTime()) / 3_600_000;
    if (ageH > 3) {
      console.warn(
        `\n⚠ eval DB is stale: newest reading ${ageH.toFixed(1)}h old — ` +
          `time-relative cases will exercise no-data paths. Re-seed with ` +
          `infra/07-seed-eval-db.sh for full coverage.\n`,
      );
    }
    // What this run is expected to cost, before its first conversation. A
    // run that cannot finish inside the budget does not start.
    const planned = suite.tasks.filter((t) => t.mode === 'run' || t.mode === 'queued').length;
    const state = defaultSpend().summary();
    const estimate = estimateBatch(planned, state);
    process.stderr.write(`\n${formatSummary(state)}\n${formatBatch(estimate)}\n`);
    assertBatchFits(estimate);
  }, 60_000);

  afterAll(() => {
    const spend = defaultSpend();
    process.stderr.write(`\n${formatRun(spend.run())}\n${formatSummary(spend.summary())}\n`);
    if (stoppedByBudget.length) {
      const cases = [...new Set(stoppedByBudget)];
      process.stderr.write(
        `stopped by the budget, not run: ${cases.join(', ')}\n`,
      );
    }
    const tooOften = writeScoreboard();
    if (tooOften.length) {
      throw new Error(
        'retried too often: ' +
          tooOften
            .map((f) => `${f.id} (${f.retriedRuns} of its last ${f.runs} runs)`)
            .join(', '),
      );
    }
  });

  // Cases the budget stopped. They are not failures of the agent, so they
  // stay out of the scoreboard and its retry history; the run still fails.
  const stoppedByBudget: string[] = [];

  for (const c of CASES) {
    const title = `${c.id} ${c.tags.map((t) => `[${t}]`).join('')}`;
    it(title, { timeout: 240_000, retry: 1 }, async () => {
      const transport = createToolboxTransport(toolboxUrl!);
      const t0 = Date.now();
      let result: ConversationResult | undefined;
      try {
        const turns =
          typeof c.turns === 'function' ? await c.turns(transport) : c.turns;
        result = await runConversation(turns, { transport, apiKey, label: c.id });

        if (c.requiredTools?.length) {
          const traj = await expectToolsUsed(result.events, c.requiredTools);
          expect(
            traj.score,
            `required tools ${c.requiredTools.join(',')} — ${traj.comment ?? ''}` +
              ` (actual: ${result.toolCalls.map((x) => x.name).join(' → ')})`,
          ).toBeTruthy();
        }
        for (const banned of c.forbiddenTools ?? []) {
          expect(
            result.toolCalls.map((x) => x.name),
            `forbidden tool ${banned}`,
          ).not.toContain(banned);
        }
        await c.check?.({ result, answers: result.answers, transport });

        recordCaseResult({
          id: c.id,
          tags: c.tags,
          ok: true,
          ms: Date.now() - t0,
          answer: result.answers.at(-1)?.slice(0, 200),
          answers: result.answers.map((a) => a.slice(0, 400)),
          trajectory: result.toolCalls.map((x) => x.name),
        });
      } catch (err) {
        if (err instanceof BudgetError) {
          stoppedByBudget.push(c.id);
          throw err;
        }
        recordCaseResult({
          id: c.id,
          tags: c.tags,
          ok: false,
          ms: Date.now() - t0,
          error: (err as Error).message?.slice(0, 300),
          answer: result?.answers.at(-1)?.slice(0, 200),
          answers: result?.answers.map((a) => a.slice(0, 400)),
          trajectory: result?.toolCalls.map((x) => x.name),
        });
        throw err;
      }
    });
  }
});
