// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// The Gemini Live model weatherbot runs on. THE ONE PLACE a Live model id is
// written in this repository: the SPA (src/hooks/useWeatherbotSession.ts), the
// headless eval driver (evals/driver.ts) and the live conformance suite
// (tests/live/) all read it from here, through src/agent/liveConfig.ts.
// tests/liveModelGuard.test.ts fails the build if a Live model id appears
// anywhere else under src/, functions/src/ or evals/.
//
// Lives under src/agent/ with the rest of the environment-independent agent
// definition: no browser, React, or Firebase imports, so Node can import it.

/**
 * Production Gemini Live model.
 *
 * `gemini-live-1` (Gemini Live 1, released 2026-12-16) is Google's production
 * Live model and VoiceCommon's default from 0.17.0. Google now describes the
 * 3.8 Live model, which weatherbot used until 2026-12-21, as
 * previous-generation. It is served on v1alpha and v1beta only (v1 returns
 * 404), so every connect passes an explicit `httpOptions.apiVersion`
 * (VoiceCommon's `LIVE_API_VERSION`). Output is audio only, and tool calls
 * are asynchronous: the turn that issues a call completes at once and the
 * answer follows as a further turn.
 *
 * Before changing it: check the provider's model and deprecation pages, then
 * run `npm run test:live` and `npm run eval:corpus` (see TESTING.md, "Changing
 * the Live model"). A model swap is never just this string.
 */
export const WEATHERBOT_LIVE_MODEL = 'gemini-live-1';

/**
 * VoiceCommon `thinkingLevel` for {@link WEATHERBOT_LIVE_MODEL}.
 *
 * `'auto'` lets VoiceCommon's model registry choose what the model accepts.
 * For `gemini-live-1` thinking is optional and `'auto'` sends
 * `thinkingConfig: { thinkingLevel: 'MINIMAL' }`, which is also the server's
 * default, so the fastest setting is stated rather than implied. LOW, MEDIUM
 * and HIGH are accepted too; XHIGH closes the socket with 1007 during setup,
 * which reads like a connection fault. Keep `'auto'`: weatherbot answers short
 * factual questions from tools and is meant to feel snappy.
 */
export const WEATHERBOT_LIVE_THINKING_LEVEL = 'auto' as const;
