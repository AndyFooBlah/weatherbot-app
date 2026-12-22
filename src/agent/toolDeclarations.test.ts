// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0

import { describe, expect, it } from 'vitest';
import { buildDeclarations } from './toolDeclarations';
import type { McpTool } from './types';

const SERIES_TOOL: McpTool = {
  name: 'observations_in_range',
  description: 'The points of a series.',
  inputSchema: {
    type: 'object',
    properties: {
      from_ts: { type: 'string', description: 'UTC start' },
      to_ts: { type: 'string', description: 'UTC end' },
      location: { type: 'string' },
      measurement_type: { type: 'string' },
      row_limit: { type: 'integer' },
      max_points: { type: 'integer', description: 'buckets for a long window' },
    },
    required: ['from_ts', 'to_ts'],
  },
};

function paramsOf(name: string, tools: McpTool[]): string[] {
  const decl = buildDeclarations(tools).declarations.find((d) => d.name === name);
  return Object.keys(decl?.parameters?.properties ?? {});
}

describe('buildDeclarations', () => {
  it('does not show the model max_points: the app sets it for a chart', () => {
    const params = paramsOf('observations_in_range', [SERIES_TOOL]);
    expect(params).not.toContain('max_points');
    expect(params).toEqual(
      expect.arrayContaining(['from_ts', 'to_ts', 'location', 'measurement_type', 'show_chart']),
    );
  });

  it('keeps a parameter of that name on any other tool', () => {
    const other: McpTool = { ...SERIES_TOOL, name: 'some_other_tool' };
    expect(paramsOf('some_other_tool', [other])).toContain('max_points');
  });

  it('never requires a parameter it does not show', () => {
    const strict: McpTool = {
      ...SERIES_TOOL,
      inputSchema: { ...SERIES_TOOL.inputSchema, required: ['from_ts', 'to_ts', 'max_points'] },
    };
    const decl = buildDeclarations([strict]).declarations.find(
      (d) => d.name === 'observations_in_range',
    );
    expect(decl?.parameters?.required).toEqual(['from_ts', 'to_ts']);
  });
});
