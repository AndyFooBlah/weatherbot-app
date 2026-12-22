// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// The spend ledger from the command line (spend.ts). Neither command calls
// a model.
//
//   npm run eval:spend
//       today's and the month's totals, the budget, and the last runs
//   npm run eval:budget -- <dollars> "<who approved it and when>"
//       start a budget: spending from now on counts against it
//
// A budget is the owner's to approve. The note is required so that the
// ledger's folder says who approved the money and when.

import {
  formatRun,
  formatSummary,
  pacificDay,
  readBudget,
  readLedger,
  runTotals,
  spendDir,
  summarize,
  writeBudget,
  type LedgerEntry,
} from './spend';

const [command, ...args] = process.argv.slice(2);
const dir = spendDir();

function report(): void {
  const entries = readLedger(dir);
  console.log(`ledger: ${dir}`);
  console.log(formatSummary(summarize(entries, readBudget(dir), new Date())));

  // Today by token kind, in the bill's terms: lay it beside the day's
  // billing export to check the estimate.
  const today = pacificDay(new Date());
  const todays = entries.filter((e) => pacificDay(e.at) === today);
  if (todays.length) console.log(formatRun(runTotals(todays), `today (${today}, Pacific)`));

  const runs = new Map<string, LedgerEntry[]>();
  for (const e of entries) runs.set(e.run, [...(runs.get(e.run) ?? []), e]);
  const last = [...runs.values()].slice(-8);
  if (last.length) console.log('last runs:');
  for (const run of last) {
    const live = run.filter((e) => e.kind === 'live');
    const usd = run.reduce((n, e) => n + e.usd, 0);
    const tokens = live.reduce((n, e) => n + e.tokens.textIn + e.tokens.cachedTextIn, 0);
    const labels = [...new Set(live.map((e) => e.label).filter(Boolean))];
    console.log(
      `  ${run[0].at.slice(0, 16)}Z  ${String(live.length).padStart(3)} conversations  ` +
        `$${usd.toFixed(2)}  ${Math.round(tokens / Math.max(live.length, 1)).toLocaleString('en-US')} ` +
        `text tokens in each  ${labels.slice(0, 4).join(', ')}${labels.length > 4 ? ', …' : ''}`,
    );
  }
}

function budget(): void {
  const approvedUsd = Number(args[0]);
  const note = args.slice(1).join(' ').trim();
  if (!Number.isFinite(approvedUsd) || approvedUsd < 0 || !note) {
    console.error('usage: npm run eval:budget -- <dollars> "<who approved it and when>"');
    process.exit(2);
  }
  writeBudget(dir, { approvedUsd, since: new Date().toISOString(), note });
  console.log(`budget set in ${dir}: $${approvedUsd.toFixed(2)} from now (${note})`);
  report();
}

if (command === 'budget') budget();
else if (command === 'report' || command === undefined) report();
else {
  console.error(`unknown command "${command}": use "report" or "budget"`);
  process.exit(2);
}
