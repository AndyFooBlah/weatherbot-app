// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0

import { describe, expect, it } from 'vitest';
import { resolveToolName, wireSafeToolName } from './toolNames';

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

describe('wireSafeToolName', () => {
  it('keeps well-formed names, declared or not', () => {
    for (const name of ['resolve_time', 'not_a_declared_tool', 'thinker.resolve_time', 'a-b_c.d']) {
      expect(wireSafeToolName(name)).toBe(name);
    }
  });

  it('never returns a colon, which closes the Live session', () => {
    expect(wireSafeToolName('thinker:lookup_sensor')).toBe('thinker_lookup_sensor');
    expect(wireSafeToolName('a:b:c')).not.toContain(':');
  });

  it('always returns something the API accepts', () => {
    const wellFormed = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
    for (const name of ['', '(unnamed)', '9lives', 'tool with spaces', 'x'.repeat(200), 'ünïcode']) {
      expect(wireSafeToolName(name)).toMatch(wellFormed);
    }
  });
});
