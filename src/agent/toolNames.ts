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
//
// From VoiceCommon 0.17.3 the library's hook does both parts in production:
// it resolves the name before it calls the app, replies under a well-formed
// name, and answers a call that matches no declared tool itself, without
// passing it to the app. The eval driver uses the library's own helpers. What
// stays here is the dispatcher's resolution, a second line for any caller
// that hands it the model's name unresolved.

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
