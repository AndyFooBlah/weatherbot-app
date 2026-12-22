// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// Tool names as the Live model writes them, which is not always as they
// were declared.
//
// The Live model now and then calls a declared tool under a prefixed name:
// `thinker:resolve_time` for `resolve_time`. Two things went wrong with that
// (issue 91): the call was treated as an unknown tool, and the reply echoed
// the model's name back. The Live API closes the session with code 1007 when
// a function response carries a name with a colon in it. Measured on the real
// API on 2026-12-21: the same call id answered under the declared name, under
// another declared name, or under an undeclared name made of letters, digits,
// underscores, dots and dashes all keep the session open. The id matches the
// reply to the call; the name only has to be well formed.

/** The declared tool a called name refers to: the name itself when it is
 * declared, otherwise the part after its last colon when THAT is declared.
 * Anything else comes back unchanged, for the "tool does not exist" answer. */
export function resolveToolName(called: string, known: readonly string[]): string {
  if (known.includes(called)) return called;
  const colon = called.lastIndexOf(':');
  if (colon >= 0) {
    const tail = called.slice(colon + 1);
    if (known.includes(tail)) return tail;
  }
  return called;
}

const WELL_FORMED = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

/** A name that is safe to put in a function response. A well-formed name is
 * kept; anything else has its offending characters replaced, so that a tool
 * the model invented under a malformed name still gets its "does not exist"
 * answer instead of ending the session. */
export function wireSafeToolName(name: string): string {
  if (WELL_FORMED.test(name)) return name;
  const cleaned = name
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .replace(/^[^A-Za-z_]/, '_')
    .slice(0, 64);
  return cleaned || 'unknown_tool';
}
