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

/** The day {@link WEATHERBOT_LIVE_MODEL_PRICE} was last read from the
 * provider's pricing page. Change it whenever the prices are checked again;
 * every eval run prints it beside its estimate. */
export const WEATHERBOT_LIVE_MODEL_PRICE_CHECKED_ON = '2026-12-22';

/**
 * List prices of {@link WEATHERBOT_LIVE_MODEL} in dollars per million tokens
 * (paid tier).
 *
 * The app does not use them. The evals' spend ledger prices every
 * conversation with them (evals/spend.ts), and they sit here so that a model
 * swap changes them with the id. The cached prices are the part that differs
 * by model: this one caches a session's prefix by itself and bills those
 * tokens at a twentieth, while the 3.8 Live model listed no cached price and
 * billed the whole prompt again on every turn. Leave a cached price out for a
 * model that has none.
 */
export const WEATHERBOT_LIVE_MODEL_PRICE: {
  textIn: number;
  audioIn: number;
  textOut: number;
  audioOut: number;
  cachedTextIn?: number;
  cachedAudioIn?: number;
} = {
  textIn: 0.75,
  audioIn: 3.0,
  textOut: 4.5,
  audioOut: 12.0,
  cachedTextIn: 0.0375,
  cachedAudioIn: 0.15,
};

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
