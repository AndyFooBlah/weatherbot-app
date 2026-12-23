// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0

import { describe, expect, it } from 'vitest';
import { createDispatcher, withChartCaps } from './dispatcher';
import type { CallToolResult, ToolTransport } from './types';

/** A transport that records what the toolbox was asked. */
function recorder(result: CallToolResult = { content: [] }) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const transport: ToolTransport = {
    listTools: async () => [],
    callTool: async (name, args) => {
      calls.push({ name, args });
      return result;
    },
  };
  const dispatch = createDispatcher(transport, {
    getKnownToolNames: () => ['observations_in_range', 'summarize_period'],
  });
  return { calls, dispatch };
}

const WEEK = {
  location: 'Outdoor',
  measurement_type: 'temperature',
  from_ts: '2026-03-01T08:00:00Z',
  to_ts: '2026-03-08T08:00:00Z',
};

describe('withChartCaps', () => {
  it('asks for buckets, with the row backstop behind them', () => {
    expect(withChartCaps(WEEK)).toEqual({ ...WEEK, max_points: 500, row_limit: 550 });
  });

  it('keeps a smaller figure the model passed, and lowers a larger one', () => {
    expect(withChartCaps({ ...WEEK, max_points: 200, row_limit: 100 })).toMatchObject({
      max_points: 200,
      row_limit: 100,
    });
    expect(withChartCaps({ ...WEEK, max_points: 4000, row_limit: 5000 })).toMatchObject({
      max_points: 500,
      row_limit: 550,
    });
  });

  it('ignores a figure that is not a number', () => {
    expect(withChartCaps({ ...WEEK, max_points: '900', row_limit: null })).toMatchObject({
      max_points: 500,
      row_limit: 550,
    });
  });
});

describe('a chart call', () => {
  it('goes to the toolbox with max_points and without show_chart', async () => {
    const { calls, dispatch } = recorder();
    await dispatch('observations_in_range', { ...WEEK, show_chart: true });
    expect(calls).toEqual([
      { name: 'observations_in_range', args: { ...WEEK, max_points: 500, row_limit: 550 } },
    ]);
  });

  it('leaves a call that draws no chart as the model made it', async () => {
    const { calls, dispatch } = recorder();
    await dispatch('observations_in_range', { ...WEEK });
    await dispatch('observations_in_range', { ...WEEK, show_chart: false });
    expect(calls.map((c) => c.args)).toEqual([WEEK, WEEK]);
  });

  it('does not touch another tool that can draw a chart', async () => {
    const { calls, dispatch } = recorder();
    await dispatch('summarize_period', { ...WEEK, show_chart: true });
    expect(calls[0].args).toEqual(WEEK);
  });

  it('hands a bucket row to the model as the tool gave it', async () => {
    const bucketRow = {
      observed_at: '2026-03-01T08:00:00Z',
      value: 51.2,
      basis: 'measured',
      bucket: { hours: 1, low: 50.4, high: 52.1 },
      series: null,
    };
    const { dispatch } = recorder({
      content: [{ type: 'text', text: JSON.stringify(bucketRow) }],
    });
    const text = await dispatch('observations_in_range', { ...WEEK, show_chart: true });
    expect(JSON.parse(text)).toEqual(bucketRow);
  });
});
