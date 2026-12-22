// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0

import { describe, expect, it } from 'vitest';
import {
  resolveToolName as libraryResolveToolName,
  unknownToolResult,
} from '@andyfooblah/voice-common/testing';
import { resolveToolName } from './toolNames';

const KNOWN = ['latest_observation', 'summarize_period', 'resolve_time', 'describe_time'];

describe('resolveToolName', () => {
  it('keeps a declared name', () => {
    expect(resolveToolName('resolve_time', KNOWN)).toBe('resolve_time');
  });

  it('reads through a prefix the model added (issue 91)', () => {
    expect(resolveToolName('thinker:resolve_time', KNOWN)).toBe('resolve_time');
    expect(resolveToolName('a:b:summarize_period', KNOWN)).toBe('summarize_period');
  });

  it('leaves a name alone when nothing declared matches', () => {
    expect(resolveToolName('thinker:lookup_sensor', KNOWN)).toBe('thinker:lookup_sensor');
    expect(resolveToolName('lookup_sensor', KNOWN)).toBe('lookup_sensor');
    expect(resolveToolName('', KNOWN)).toBe('');
  });

  it('does not match a declared name that is only a suffix of the last part', () => {
    expect(resolveToolName('thinker:my_resolve_time', KNOWN)).toBe('thinker:my_resolve_time');
  });
});

// The reply name and the unknown-tool answer are VoiceCommon's from 0.17.3
// (its hook in production, its helpers in the eval driver). This keeps the
// dispatcher's copy of the resolution from drifting away from the library's.
describe('the dispatcher and the library resolve a name alike', () => {
  it('agrees with VoiceCommon on declared, prefixed and unknown names', () => {
    for (const name of [
      'resolve_time',
      'thinker:resolve_time',
      'a:b:summarize_period',
      'thinker:lookup_sensor',
      'thinker:my_resolve_time',
      'lookup_sensor',
      'thinker:call_tool_use_thinker_agent',
      ':',
      '',
    ]) {
      expect(resolveToolName(name, KNOWN)).toBe(libraryResolveToolName(name, KNOWN));
    }
  });

  it('the library answers an undeclared call by naming the tools that exist', () => {
    const answer = unknownToolResult('thinker:lookup_sensor', KNOWN);
    expect(answer).toContain('lookup_sensor');
    for (const tool of KNOWN) expect(answer).toContain(tool);
  });
});
