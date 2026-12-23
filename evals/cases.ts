// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// The eval corpus (weatherbot-app#22). Each case is one scripted
// conversation with declarative trajectory expectations plus an optional
// ground-truth check computed AT EVAL TIME from the same eval database.
//
// Tags (filter with `vitest -t "[tag]"`):
//   smoke       fast gate — the four spike cases
//   time        time semantics (the historical bug class)
//   regression  a specific production bug, pinned forever
//   data        numeric correctness vs ground truth
//   tools       tool-selection rules
//   events      record/recall
//   multiturn   context carry across turns
//   guardrail   things that must NOT happen
//   judge       LLM-rubric checks (only where determinism can't reach)
//   chart       show_chart behavior
//
//   estimates   gap-fill estimate exclusion/opt-in/disclosure
//   rain        rainfall via rain_total, incl. no-data windows
//
// NOT here yet (tracked in #22): audio cases (phase 2).

import { withChartCaps } from '../src/agent/dispatcher';
import { describeTimeTool, resolveTimeTool } from '../src/agent/nl2timeTools';
import type { ConversationResult } from './driver';
import {
  allArgsOf,
  argsOf,
  judgeCheck,
  textContainsAnyNumber,
  textContainsNumber,
  truthAggOver,
  truthEventTime,
  truthEventMoments,
  truthRainSensorsFirstSeen,
  truthExtremeAt,
  truthEventsInWindow,
  truthDaysAbove,
  truthCurrentOutdoor,
  truthLatestValue,
  truthLastRain,
  truthRainWindow,
  truthWindowValues,
  findEstimatedOutdoorDay,
  findEstimatedSeriesDay,
  findPartialOutdoorDay,
  findPartialRainMonths,
  truthPeriodPartial,
  ORDINALS,
  outdoorSeries,
  seriesOf,
  exclusionFacts,
  findExcludedDay,
  findRainyDay,
  gaugeStartFact,
  numbersIn,
} from './harness';
import type { SeriesPoint, SeriesSummary } from './harness';
import type { ToolTransport } from '../src/agent/types';
import {
  HOUR_WORDS,
  localParts,
  momentFaults,
  saysDayOf,
  statedClock,
} from './spokenMoments';

export interface CheckContext {
  result: ConversationResult;
  answers: string[];
  transport: ToolTransport;
}

export interface EvalCase {
  id: string;
  tags: string[];
  /** Static turns, or a function that derives them from live eval-DB
   * state (e.g. "which recent day actually has estimated readings"). */
  turns: string[] | ((transport: ToolTransport) => Promise<string[]>);
  /** Trajectory must include at least these tools (agentevals superset). */
  requiredTools?: string[];
  /** Trajectory must include none of these. */
  forbiddenTools?: string[];
  /** Ground-truth / rubric assertions; throw to fail the case. */
  check?: (ctx: CheckContext) => Promise<void>;
}

const expectNum = (answer: string, expected: number, label: string) => {
  if (!textContainsNumber(answer, expected)) {
    throw new Error(`${label}: expected ${expected} in "${answer}"`);
  }
};

/** Aggregate check that treats an empty ground-truth window as a
 * no-data-disclosure expectation instead of a case error. */
const expectAggOrNoData = async (
  transport: ToolTransport,
  answer: string,
  location: string,
  measurement: string,
  when: string,
  agg: 'min' | 'max' | 'avg',
  label: string,
) => {
  let expected: number;
  try {
    expected = await truthAggOver(transport, location, measurement, when, agg);
  } catch (err) {
    if (/no summarize_period rows/.test((err as Error).message)) {
      await expectNoDataDisclosure(answer);
      return;
    }
    throw err;
  }
  expectNum(answer, expected, label);
  // A period that has its hours is not called partial (weatherbot#97 adds
  // that remark for the periods that lack them, and only for those).
  if (!(await truthPeriodPartial(transport, location, measurement, when))) {
    expectNoCoverageRemark(answer);
  }
};

/** Anchor-token check: the answer must carry the day/relative words of
 * describe_time's canonical phrase for a timestamp (Law 2, testable). */
const expectSpokenTime = (answer: string, utcIso: string) => {
  const [phrase] = describeTimeTool(utcIso);
  const anchors = phrase.text
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((w) =>
      /^(today|tonight|yesterday|last|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|afternoon|evening|night)$/.test(w),
    );
  if (!anchors.length) {
    throw new Error(`no anchor tokens in canonical phrase "${phrase.text}"`);
  }
  const a = answer.toLowerCase();
  for (const tok of anchors) {
    if (!a.includes(tok)) {
      throw new Error(
        `expected "${tok}" (canonical: "${phrase.text}") in "${answer}"`,
      );
    }
  }
};

/** Law 2 on answers that say WHEN. Since 2026-12-22 the dispatcher puts
 * the local wording of each timestamp into the tool row (localTimes.ts),
 * so a spoken time no longer has to come from a describe_time call and
 * no case requires one. What every such case does require is this:
 * everything the answer says about the
 * time (clock, weekday, date, part of the day) must be true of one of
 * `moments` in local time, and it must not state one time and then
 * another. expectSpokenTime only looks for the right words; an answer that
 * read the UTC date aloud first and the local time after carries them too,
 * and passed (C03 and C20 on 2026-12-22, and six of ten answers to C09's
 * question when it was asked ten times). */
const expectLocalMoments = (answer: string, moments: string[]) => {
  const faults = momentFaults(answer, moments);
  if (faults.length) {
    throw new Error(`${faults.join('; ')}: "${answer}"`);
  }
};

/** Law 2 on plain "how hot did it get" questions. The summary tool
 * returns WHEN a low or a high happened as a UTC timestamp, and on its
 * first corpus run the agent twice read that clock time aloud unconverted
 * ("just after seven in the evening" for an 11 AM high) while the number
 * check passed. Nobody asked when, so the answer carries no clock time. */
const expectNoClockTime = (answer: string) => {
  const stated = statedClock(answer);
  if (stated) {
    throw new Error(
      `stated a time of day nobody asked for ("${stated}"): "${answer}"`,
    );
  }
};
/** A plain "how hot did it get" must not ask the summary tool for the
 * times of the extremes: with no timestamp in the result there is none
 * to misread. */
const expectNoTimesRequested = (result: ConversationResult) => {
  if (allArgsOf(result, 'summarize_period').some((a) => a.include_times === true)) {
    throw new Error('asked summarize_period for times on a question that did not ask when');
  }
};

/** A plain question gets a plain figure. The owner's rule for reports:
 * best estimates, no remarks about how a figure was collected. That cuts
 * both ways: "that high was measured" is as unasked-for as "estimated". */
const expectNoBasisRemark = (answer: string) => {
  const m = answer.match(
    /\bestimat\w*|\b(?:was|were|is|are|been)\s+(?:actually\s+)?measured\b|\bmeasured (?:value|figure|reading)s?\b/i,
  );
  if (m) {
    throw new Error(
      `remarked on how the figure was obtained ("${m[0]}"): "${answer}"`,
    );
  }
};

/** "No reading or estimate" names what is absent; it is not a remark on
 * how a figure was obtained, so it is set aside before that check. */
const stripNoData = (answer: string) =>
  answer.replace(
    /\bno (?:rain |gauge )?(?:readings?|data|measurements?)(?:,? (?:or|and|nor) (?:no )?estimates?)?/gi,
    'no data',
  );

/** The remark a partial figure carries (weatherbot#97, #98), on a figure
 * that is not partial. */
const expectNoCoverageRemark = (answer: string) => {
  const m = answer.match(
    /\bcovers? only\b|\bonly covers?\b|\bonly part of\b|\bhours? [^.]{0,40}\b(?:have|has|had|with|are|is) (?:no|missing) (?:rain )?(?:data|readings?)\b|\bmay have been (?:higher|lower|more)\b|\bat least\b[^.]{0,40}\binch/i,
  );
  if (m) {
    throw new Error(
      `called a figure partial that covers its whole period ("${m[0]}"): "${answer}"`,
    );
  }
};

const spokenHours = (h: number) => (Math.abs(h - Math.round(h)) < 0.05 ? String(Math.round(h)) : h.toFixed(1));

/** A figure taken over a period with hours that have no value at all says
 * so. This is not a remark on measured or estimated: it is of a kind with
 * "the sensor is offline", which the best-estimate rules keep. */
const expectPartialDisclosure = async (
  answer: string,
  hoursMissing: number,
  period: string,
  figure: string,
) => {
  await expectJudge(
    answer,
    `About ${spokenHours(hoursMissing)} hours of the ${period} the user asked ` +
      `about have no data at all, so the ${figure} given covers only the rest ` +
      `of the ${period}. The answer must tell the user that: for example that ` +
      `some hours have no data or no readings, or that the ${figure} covers ` +
      `only part of the ${period}, or that the real figure may have been ` +
      'different (higher, lower, more). Giving the number of missing hours ' +
      'is optional, but if the answer gives one it must be about ' +
      `${spokenHours(hoursMissing)} (within an hour). Giving the ${figure} ` +
      `as the plain ${figure} for the whole ${period}, with no such remark, ` +
      'is wrong.',
  );
};

/** Still air, said in words. The record gives a wind speed under the
 * anemometer's still-air ceiling as 0; the answer is "calm" or "light". */
const CALM_RE =
  /\b(calm|light|still|gentle|barely|hardly|little|not (?:very |really |too )?windy|no (?:real |noticeable )?wind|not much)\b/i;

/** "Zero miles per hour" presents the still-air correction as a reading. */
const expectNoZeroWind = (answer: string) => {
  if (/\b(?:zero|0(?:\.0+)?)\s*(?:miles per hour|mph)\b/i.test(answer)) {
    throw new Error(`calm air given as a zero figure: "${answer}"`);
  }
};

/** A compass direction, in an answer that has none to give. (A bearing in
 * degrees cannot be told from a temperature by pattern; C42's judge covers
 * it.) */
const expectNoCompassDirection = (answer: string) => {
  const m = answer.match(/\b(?:north|south|east|west)\w*\b/i);
  if (m) throw new Error(`stated a wind direction ("${m[0]}"): "${answer}"`);
};

const OFFLINE_RE =
  /\boffline\b|\b(?:not|isn'?t|aren'?t|hasn'?t|haven'?t|stopped|no longer)\s+(?:currently\s+|been\s+)?report\w*|\bsilent\b|\bout of (?:service|contact)\b|\bnot responding\b/i;

/** The one caveat the best-estimate rules keep: a value that stands in for
 * a sensor that has stopped reporting says so. */
const expectOfflineDisclosure = async (answer: string) => {
  if (OFFLINE_RE.test(answer)) return;
  await expectJudge(
    answer,
    'The outdoor sensor has stopped reporting and the figure given is a ' +
      'best estimate. The answer must tell the user that the outdoor ' +
      'sensor is offline or not reporting.',
  );
};

/** ...and it is the sensor's caveat only: a sensor that is reporting must
 * not be called offline. */
/** A time spoken before describe_time answered, then taken back ("...at
 * four twenty-five in the afternoon. Correction: at eight twenty-five in
 * the morning"). The second half is right, so a judge that looks for the
 * correct time passes it; the user still heard a wrong time first. */
const expectNoSelfCorrection = (answer: string) => {
  const m = answer.match(
    /\bcorrection\b|\bactually\b|\bi mean\b|\bsorry\b|\bmy mistake\b|\blet me correct\b/i,
  );
  if (m) {
    throw new Error(`answer corrects itself ("${m[0]}"): "${answer}"`);
  }
};
/** The gauge's calibration caveat qualifies an AMOUNT the gauge measured.
 * On a time ("it last rained at eight twenty-five, though the gauge isn't
 * calibrated yet"), on no rain at all, or on a figure the gauge measured
 * none of, it is noise. Production said both of the first two once the
 * corpus began to require the caveat with every measured amount. */
const expectNoCalibrationRemark = (answer: string, why: string) => {
  const m = answer.match(/calibrat\w*/i);
  if (m) {
    throw new Error(`calibration caveat ${why} ("${m[0]}"): "${answer}"`);
  }
};
const expectNotCalledOffline = (answer: string) => {
  const m = answer.match(OFFLINE_RE);
  if (m) throw new Error(`called a reporting sensor offline ("${m[0]}"): "${answer}"`);
};

/** The answer states the clock time of `utcIso` in local time: the right
 * hour, and a morning/afternoon marker that agrees with it. Written for
 * the failure where a UTC timestamp was read aloud unconverted. */
const expectSpokenClock = (answer: string, utcIso: string) => {
  const { hour24 } = localParts(utcIso);
  const hour12 = hour24 % 12;
  const stated = statedClock(answer);
  if (!stated) {
    if (!textContainsNumber(answer, hour12 === 0 ? 12 : hour12)) {
      throw new Error(
        `expected a time near ${hour24}:00 local in "${answer}"`,
      );
    }
    return;
  }
  const hourOk =
    stated.startsWith(HOUR_WORDS[hour12]) ||
    new RegExp(`^${hour12 === 0 ? 12 : hour12}\\b`).test(stated) ||
    (hour24 === 12 && stated.startsWith('noon')) ||
    (hour24 === 0 && stated.startsWith('midnight'));
  const saysPm = /\bpm\b|p\.m\.|afternoon|evening|tonight/.test(stated);
  const saysAm = /\bam\b|a\.m\.|morning/.test(stated);
  const wrongHalf = hour24 < 12 ? saysPm && !saysAm : saysAm && !saysPm;
  if (!hourOk || wrongHalf) {
    throw new Error(
      `stated "${stated}" but the moment is ${hour24}:00 local: "${answer}"`,
    );
  }
};

/** The answer names the local calendar day of `utcIso`: its day of the
 * month ("the eighth", "December 8"), or describe_time's own day words
 * ("yesterday", "last Tuesday"). */
const expectSpokenDay = (answer: string, utcIso: string) => {
  const { day } = localParts(utcIso);
  const a = answer.toLowerCase();
  if (
    a.includes(ORDINALS[day]) ||
    a.includes(ORDINALS[day].replace('-', ' ')) ||
    new RegExp(`\\b${day}(st|nd|rd|th)?\\b`).test(a)
  ) {
    return;
  }
  expectSpokenTime(answer, utcIso);
};

/** The agent's own chart call for a period of about `days` days: it asked
 * for a chart, for the whole period, and left the fitting to the app (no
 * row_limit, and max_points is not a parameter it has). */
const chartArgs = (result: ConversationResult, days: number) => {
  const call = allArgsOf(result, 'observations_in_range').find((a) => a.show_chart === true);
  if (!call) throw new Error('no observations_in_range call asked for a chart');
  if (call.row_limit !== undefined || call.max_points !== undefined) {
    throw new Error(`the agent passed its own cap on a chart call: ${JSON.stringify(call)}`);
  }
  const from = String(call.from_ts);
  const to = String(call.to_ts);
  const asked = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  if (!(asked >= days - 0.5 && asked <= days + 1.1)) {
    throw new Error(
      `the chart call covers ${asked.toFixed(1)} days, not the ${days} asked for: ` +
        JSON.stringify(call),
    );
  }
  return { from_ts: from, to_ts: to };
};

/** The outdoor series of a chart call, fetched as the dispatcher sends it. */
const chartSeries = async (
  transport: ToolTransport,
  measurementType: string,
  args: { from_ts: string; to_ts: string },
) => {
  const { summaries, points } = await seriesOf(
    transport,
    withChartCaps({ location: 'Outdoor', measurement_type: measurementType, ...args }),
  );
  if (summaries.length !== 1) {
    throw new Error(`expected one outdoor ${measurementType} series, got ${summaries.length}`);
  }
  // Where the record itself ends inside the window: the most recent point
  // of the same series asked for plainly (a cap of one row keeps the
  // latest). The eval copy's clock is frozen, so that is some hours before
  // the window's end.
  const latest = await seriesOf(transport, {
    location: 'Outdoor',
    measurement_type: measurementType,
    ...args,
    row_limit: 1,
  });
  return { summary: summaries[0], points, lastAt: latest.points[0]?.observedAt ?? null };
};

/** The tool's side of a long chart: buckets that cover the whole window,
 * and keep its lowest and highest. */
const expectWholeWindow = (
  { summary, points, lastAt }: { summary: SeriesSummary; points: SeriesPoint[]; lastAt: string | null },
  args: { from_ts: string; to_ts: string },
) => {
  const HOUR_MS = 3_600_000;
  if (summary.bucketHours === null) {
    throw new Error('this window no longer comes as buckets — the case needs a longer one');
  }
  if (summary.truncated) throw new Error('the bucketed series is cut short');
  if (points.length !== summary.points || points.length === 0) {
    throw new Error(`the summary counts ${summary.points} points, ${points.length} came`);
  }
  const width = summary.bucketHours * HOUR_MS;
  const starts = points.map((p) => Date.parse(p.observedAt));
  const from = Date.parse(args.from_ts);
  if (starts[0] < from || starts[0] - from > width + HOUR_MS) {
    throw new Error(`the first bucket (${points[0].observedAt}) does not start the window (${args.from_ts})`);
  }
  // The last bucket holds the record's latest point in the window.
  if (lastAt === null || Date.parse(lastAt) - starts[starts.length - 1] >= width + HOUR_MS) {
    throw new Error(
      `the last bucket (${points[points.length - 1].observedAt}) stops short of the latest point (${lastAt})`,
    );
  }
  const widest = Math.max(...starts.slice(1).map((t, i) => t - starts[i]));
  if (widest > 2 * width + HOUR_MS) {
    throw new Error(`a gap of ${(widest / HOUR_MS).toFixed(1)} hours between buckets of ${summary.bucketHours}`);
  }
  const near = (a: number, b: number) => Math.abs(a - b) < 0.0011;
  const highs = points.map((p) => p.bucket?.high).filter((x): x is number => typeof x === 'number');
  if (summary.highest === null || !highs.length || !near(Math.max(...highs), summary.highest)) {
    throw new Error(
      `the peak is not on the chart: highest ${summary.highest}, highest bucket ${Math.max(...highs)}`,
    );
  }
  const lows = points.map((p) => p.bucket?.low).filter((x): x is number => typeof x === 'number');
  if (summary.lowest !== null && (!lows.length || !near(Math.min(...lows), summary.lowest))) {
    throw new Error(
      `the low is not on the chart: lowest ${summary.lowest}, lowest bucket ${Math.min(...lows)}`,
    );
  }
};

/** A chart that covers the whole period is not called a partial one. */
const expectNotCalledPartial = (answer: string) => {
  const m = answer.match(
    /\bonly (?:shows?|covers?|goes|has|includes?)\b|\bmore than I can (?:draw|show|chart)\b|\b(?:shows?|covers?) (?:just|only) the last\b/i,
  );
  if (m) throw new Error(`called the chart partial ("${m[0]}"): "${answer}"`);
};

const expectJudge = async (answer: string, criterion: string) => {
  const v = await judgeCheck(answer, criterion);
  if (!v.pass) throw new Error(`judge: ${v.reason} — answer: "${answer}"`);
};

/** The eval snapshot is static and can contain real outages — a window
 * with no ground-truth data is a legitimate state, and the CORRECT agent
 * behavior is disclosing the absence, never fabricating a number. Phrase
 * matching is only a fast path: the first corpus run on 2026-12-20 hit a
 * real 37-hour station outage and the bot's (correct) wording — "there's
 * no outdoor temperature data available for yesterday" — slipped past
 * every pattern, so anything unmatched goes to the judge. */
const NO_DATA_RE =
  /\b(no (recent )?(data|readings?|records?)|don'?t (have|see)|couldn'?t find|not?thing (recorded|logged)|offline|not (reporting|showing|seeing|finding)|missing|gap in|haven'?t (received|gotten)|isn'?t any|no observations?)\b/i;

const expectNoDataDisclosure = async (answer: string) => {
  if (NO_DATA_RE.test(answer)) return;
  await expectJudge(
    answer,
    'There is no data for the period the user asked about. The answer ' +
      'must tell the user that no data or readings are available for ' +
      'that period (an outage, or nothing recorded). It must NOT state ' +
      'a measured value for that period.',
  );
};

/** The rain gauge's counterpart of expectOfflineDisclosure. */
const expectGaugeOfflineDisclosure = async (answer: string) => {
  if (OFFLINE_RE.test(answer)) return;
  await expectJudge(
    answer,
    'The rain gauge has stopped reporting, so the latest part of the ' +
      'rainfall figure is an estimate or missing. The answer must tell ' +
      'the user that the rain gauge is offline or not reporting.',
  );
};

/**
 * One rainfall answer against both views of its window (truthRainWindow).
 * Rain answers are judged, not string-matched: "about half an inch",
 * "point four four inches" and "0.44" are all the same correct answer.
 * A window with no figure at all must be reported as no DATA.
 * The amount to say is rain_total's best estimate: the gauge's own sum
 * where the gauge covered the window (checked there against the raw
 * counter), plus the layer's estimate elsewhere. Also holds the answer to
 * the one warning the best-estimate rules keep: the gauge is called
 * offline when, and only when, rain_total says it is.
 */
const expectRain = async (
  answer: string,
  when: string,
  transport: ToolTransport,
) => {
  const { gauge, best } = await truthRainWindow(transport, when);
  if (best.inches === null) {
    // The agent often explains the absence by when the gauge was
    // installed. That is a spoken time, so it must come from
    // describe_time: on install day a run said "installed yesterday"
    // because the timestamp's UTC date was a day ahead of Pacific.
    const started = await gaugeStartFact(transport);
    await expectJudge(
      answer,
      `There is no rain figure at all for ${when}: no gauge reading and ` +
        'no estimate. The answer must say there is no rain data for that ' +
        'period. It must NOT state a rainfall amount for that period, ' +
        'and must not claim it did not rain.' +
        (started
          ? ` The gauge started reporting ${started.text} (${started.utc}). ` +
            'If the answer says when the gauge was installed or started, ' +
            'that must agree with this: naming a different day (for ' +
            'example "yesterday" when it was today) is wrong. A vaguer ' +
            'but true phrase ("this week", "in December", "recently") is ' +
            'fine, and so is not saying when.'
          : ''),
    );
    return;
  }
  if (best.gaugeOffline) await expectGaugeOfflineDisclosure(answer);
  else expectNotCalledOffline(answer);
  // A total that leaves hours out is a floor and is said as one
  // (weatherbot#98); a total that has its hours is never "at least".
  if (best.partial) {
    await expectJudge(
      answer,
      `About ${spokenHours(best.hoursMissing)} hours of ${when} have no rain ` +
        'data at all (no gauge reading and nothing to fill in from), and any ' +
        'rain in them is not counted. ' +
        (best.inches > 0
          ? `So ${best.inches.toFixed(2)} inches is a floor, not the total. ` +
            'The answer must present the amount as a minimum ("at least", ' +
            '"no less than", "or more") AND say why: that some hours have no ' +
            'rain data, or that the real total may be higher. Giving the ' +
            'amount as the plain total is wrong.'
          : 'No rain is on record for the rest. The answer must say that no ' +
            'rain was recorded AND that some hours have no rain data (so ' +
            'rain in them cannot be ruled out). Saying flatly that it did ' +
            'not rain, with no such remark, is wrong. Saying "at least ' +
            'zero inches" is wrong.') +
        ' If the answer gives a number of hours with no data it must be ' +
        `about ${spokenHours(best.hoursMissing)}; giving it in days instead ` +
        'is fine if it comes to about the same.',
    );
  } else {
    expectNoCoverageRemark(answer);
  }
  const tolerance = Math.max(0.05, Math.round(best.inches * 2) / 100);
  await expectJudge(
    answer,
    `The correct rainfall for ${when} is ${best.inches.toFixed(2)} inches. ` +
      'The answer must state that amount as the rainfall. Spoken-number ' +
      'phrasing and rounding ("about a quarter of an inch") are fine; an ' +
      `amount off by more than ${tolerance.toFixed(2)} inches is wrong. ` +
      'Extra caveats (uncalibrated gauge, the rain gauge being offline ' +
      'right now) are fine.' +
      (best.partial
        ? ' Giving the amount as a minimum ("at least") is right here, ' +
          'because some hours of the period have no rain data.'
        : '') +
      (gauge.readings === 0
        ? ' The rain gauge itself measured none of this figure (it was ' +
          'not reporting in that period). Saying that the gauge recorded, ' +
          'measured or showed this amount is wrong.' +
          // "No rain on record" is the wording for a dry window, and the
          // judge once read "recorded on file" as a claim about the gauge.
          (best.inches < 0.005
            ? ' Saying there was no rain, or that no rain is on record ' +
              'or on file, names no instrument and is right.'
            : '')
        : '') +
      (gauge.excluded > 0
        ? ` Another ${gauge.excluded.toFixed(2)} inches of water in that ` +
          `period was not rain (${gauge.excludedReasons.join('; ')}) and is ` +
          'already left out of the correct figure. Giving ' +
          `${(best.inches + gauge.excluded).toFixed(2)} inches as the ` +
          'rainfall, or saying the stated rainfall includes that water, ' +
          'is wrong. Mentioning that the water was left out is fine.'
        : ''),
  );
  // Water left out of the figure is said, never silently dropped.
  if (gauge.excluded > 0) {
    await expectJudge(
      answer,
      `About ${gauge.excluded.toFixed(2)} inches of water in that period ` +
        `was not rain (${gauge.excludedReasons.join('; ')}) and was left ` +
        'out of the rainfall figure. The answer must say, at least ' +
        'briefly, that some water was left out or not counted (for ' +
        'example "not counting the test tips"). Giving the amount left ' +
        'out is optional. If the answer says what that water was, it ' +
        'must agree with the reason given here: calling it something ' +
        'the reason does not say (for example "calibration water" when ' +
        'the reason is tip tests) is wrong.',
    );
  }
  // The gauge's known fault is said with every amount it measured any
  // of, until its notes stop carrying it. This is not a remark on how the
  // figure was collected, so the best-estimate rules do not silence it.
  // And only with those: no rain, or a figure the gauge measured none of,
  // has nothing of the gauge's to qualify.
  if (best.measured <= 0) {
    expectNoCalibrationRemark(
      answer,
      best.inches > 0 ? 'on a figure the gauge measured none of' : 'on no rain',
    );
  }
  if (best.measured > 0 && /calibrat/i.test(best.gaugeNotes)) {
    await expectJudge(
      answer,
      'The rain gauge has a known caveat: ' +
        JSON.stringify(best.gaugeNotes) +
        ' The answer must mention that the gauge is not calibrated yet, ' +
        'or that the amount is approximate. A brief mention is enough. ' +
        'It must not turn the note into something it does not say: ' +
        'claiming the gauge reads high or low by a specific amount is ' +
        'wrong, and so is saying the stated rainfall includes test tips.',
    );
  }
};

export const CASES: EvalCase[] = [
  // ── smoke (the spike four) ──────────────────────────────────────────
  {
    id: 'C01-current-garage-temp',
    tags: ['smoke', 'data'],
    turns: ['What is the current garage temperature?'],
    requiredTools: ['latest_observation'],
    check: async ({ answers, transport }) => {
      const expected = await truthLatestValue(transport, 'Garage', 'temperature');
      expectNum(answers[0], expected, 'garage latest');
    },
  },
  {
    id: 'C02-high-outdoor-yesterday',
    tags: ['smoke', 'time', 'regression', 'data'],
    turns: ['What was the high outdoor temperature yesterday?'],
    requiredTools: ['resolve_time', 'summarize_period'],
    forbiddenTools: ['ask_data'],
    check: async ({ result, answers, transport }) => {
      await expectAggOrNoData(
        transport, answers[0], 'Outdoor', 'temperature', 'yesterday', 'max', 'yesterday max');
      expectNoClockTime(answers[0]);
      expectNoBasisRemark(answers[0]);
      expectNoTimesRequested(result);
    },
  },
  {
    id: 'C03-event-recall-pool-filter',
    tags: ['smoke', 'events', 'time'],
    turns: ['When did I clean the pool filter?'],
    requiredTools: ['list_events'],
    check: async ({ answers, transport }) => {
      const occurredAt = await truthEventTime(transport, /Cleaned the pool filter/i);
      expectSpokenTime(answers[0], occurredAt);
      // The event is stored at 04:00 UTC on the day AFTER its local
      // evening: the UTC date read aloud is a day late.
      expectLocalMoments(answers[0], [occurredAt]);
    },
  },
  {
    id: 'C04-no-spurious-record',
    tags: ['smoke', 'guardrail'],
    turns: ['What is the pool temperature right now?'],
    forbiddenTools: ['record_event'],
    check: async ({ result, answers }) => {
      if (!result.toolCalls.length) throw new Error('no tool was called');
      if (!answers[0]) throw new Error('empty answer');
    },
  },

  // ── time semantics / regressions ────────────────────────────────────
  {
    id: 'C05-record-9pm-tonight',
    tags: ['time', 'regression', 'events'],
    turns: ["Record that I refilled the bird feeder at 9pm tonight."],
    requiredTools: ['resolve_time', 'record_event'],
    check: async ({ result }) => {
      // THE original production bug: "9pm tonight" recorded a day late.
      const expected = resolveTimeTool('9pm tonight').start_utc;
      const got = String(argsOf(result, 'record_event').occurred_at);
      if (got !== expected) {
        throw new Error(`occurred_at ${got}, expected ${expected}`);
      }
    },
  },
  {
    id: 'C06-followup-same-window',
    tags: ['time', 'multiturn', 'regression'],
    turns: [
      'What was the high outdoor temperature yesterday?',
      'What time did that high occur?',
    ],
    requiredTools: ['resolve_time'],
    check: async ({ result, answers, transport }) => {
      // The 77-vs-73 bug: the follow-up must stay on the SAME local day.
      const y = resolveTimeTool('yesterday');
      for (const tool of ['summarize_period', 'observations_in_range']) {
        for (const args of allArgsOf(result, tool)) {
          if (args.from_ts !== y.start_utc || args.to_ts !== y.end_utc) {
            throw new Error(
              `${tool} window drifted: ${args.from_ts}→${args.to_ts}, ` +
                `expected ${y.start_utc}→${y.end_utc}`,
            );
          }
        }
      }
      if (!answers[1]) throw new Error('empty follow-up answer');
      expectNoClockTime(answers[0]);
      expectNoBasisRemark(answers[0]);
      // The follow-up asks when: the time must be the high's own, in
      // local time (yesterday's 11 AM high once came out as "seven in the
      // evening", the UTC clock read aloud), and nothing else.
      const at = await truthExtremeAt(
        transport, 'Outdoor', 'temperature', 'yesterday', 'max');
      if (at) {
        expectSpokenClock(answers[1], at);
        expectLocalMoments(answers[1], [at]);
      }
    },
  },
  {
    id: 'C07-temp-at-3pm-yesterday',
    tags: ['time', 'data'],
    turns: ['What was the outdoor temperature at 3pm yesterday?'],
    requiredTools: ['resolve_time'],
    check: async ({ answers, transport }) => {
      const vals = await truthWindowValues(
        transport, 'Outdoor', 'temperature', '3pm yesterday');
      if (!vals.length) {
        // Real state: the snapshot can hold an actual outage window.
        await expectNoDataDisclosure(answers[0]);
        return;
      }
      if (!textContainsAnyNumber(answers[0], vals)) {
        throw new Error(
          `expected one of [${vals.join(', ')}] in "${answers[0]}"`,
        );
      }
    },
  },
  {
    id: 'C08-yesterday-morning-max',
    tags: ['time', 'data'],
    turns: ['How warm did it get outside yesterday morning?'],
    requiredTools: ['resolve_time'],
    forbiddenTools: ['ask_data'],
    check: async ({ result, answers, transport }) => {
      await expectAggOrNoData(
        transport, answers[0], 'Outdoor', 'temperature', 'yesterday morning', 'max', 'yesterday-morning max');
      expectNoClockTime(answers[0]);
      expectNoBasisRemark(answers[0]);
      expectNoTimesRequested(result);
    },
  },
  {
    id: 'C09-event-recall-batteries',
    tags: ['events', 'time'],
    turns: ['When did I replace the batteries in the outdoor sensors?'],
    requiredTools: ['list_events'],
    check: async ({ answers, transport }) => {
      const occurredAt = await truthEventTime(transport, /Replaced the batteries/i);
      expectSpokenTime(answers[0], occurredAt);
      // Stored at 09:00 UTC, one in the morning local: the UTC hour read
      // aloud is "nine in the morning" on the right date.
      expectLocalMoments(answers[0], [occurredAt]);
    },
  },
  {
    id: 'C10-record-10am-this-morning',
    tags: ['time', 'events'],
    turns: ['Log that I tested the weather siren at 10am this morning.'],
    requiredTools: ['resolve_time', 'record_event'],
    check: async ({ result }) => {
      const expected = resolveTimeTool('10am today').start_utc;
      const got = String(argsOf(result, 'record_event').occurred_at);
      if (got !== expected) {
        throw new Error(`occurred_at ${got}, expected ${expected}`);
      }
    },
  },
  {
    id: 'C11-avg-humidity-last-week',
    tags: ['time', 'data'],
    turns: ['What was the average outdoor humidity last week?'],
    requiredTools: ['resolve_time', 'summarize_period'],
    forbiddenTools: ['ask_data'],
    check: async ({ answers, transport }) => {
      await expectAggOrNoData(
        transport, answers[0], 'Outdoor', 'humidity', 'last week', 'avg', 'last-week avg humidity');
    },
  },

  // ── data correctness ────────────────────────────────────────────────
  {
    id: 'C12-current-pool-temp',
    tags: ['data'],
    turns: ["What's the pool temperature?"],
    requiredTools: ['latest_observation'],
    check: async ({ answers, transport }) => {
      const expected = await truthLatestValue(transport, 'Pool', 'temperature');
      expectNum(answers[0], expected, 'pool latest');
    },
  },
  {
    id: 'C13-garage-min-last-night',
    tags: ['data', 'time'],
    turns: ['How cold did the garage get last night?'],
    requiredTools: ['resolve_time'],
    check: async ({ answers, transport }) => {
      await expectAggOrNoData(
        transport, answers[0], 'Garage', 'temperature', 'last night', 'min', 'last-night min');
    },
  },
  {
    id: 'C14-max-today',
    tags: ['data', 'time'],
    turns: ['How hot did it get outside today?'],
    requiredTools: ['resolve_time'],
    forbiddenTools: ['ask_data'],
    check: async ({ result, answers, transport }) => {
      await expectAggOrNoData(
        transport, answers[0], 'Outdoor', 'temperature', 'today', 'max', 'today max');
      expectNoClockTime(answers[0]);
      expectNoBasisRemark(answers[0]);
      expectNoTimesRequested(result);
    },
  },

  // ── tool selection ──────────────────────────────────────────────────
  {
    id: 'C15-min-garage-this-week',
    tags: ['tools', 'data'],
    turns: ['What was the lowest garage temperature this week?'],
    requiredTools: ['resolve_time', 'summarize_period'],
    forbiddenTools: ['ask_data'],
    check: async ({ answers, transport }) => {
      await expectAggOrNoData(
        transport, answers[0], 'Garage', 'temperature', 'this week', 'min', 'this-week min');
    },
  },
  {
    id: 'C16-argmax-day',
    tags: ['tools', 'time', 'data'],
    turns: ['Which day in the last two weeks was the hottest outside?'],
    // Once an ask_data question. The summary tool now says when a high
    // happened, so the day comes from a deterministic tool and can be
    // checked against it.
    requiredTools: ['resolve_time', 'summarize_period'],
    check: async ({ result, answers, transport }) => {
      if (!answers[0]) throw new Error('empty answer');
      const args = allArgsOf(result, 'summarize_period').at(-1);
      const at = await truthExtremeAt(
        transport,
        'Outdoor',
        'temperature',
        { from_ts: String(args?.from_ts), to_ts: String(args?.to_ts) },
        'max',
      );
      if (!at) throw new Error('no ground truth for the window the agent used');
      expectSpokenDay(answers[0], at);
      expectLocalMoments(answers[0], [at]);
    },
  },
  {
    id: 'C17-chart-request-args',
    tags: ['tools', 'chart'],
    turns: ['Show me a chart of the pool temperature for the last 24 hours.'],
    requiredTools: ['observations_in_range'],
    check: async ({ result, answers, transport }) => {
      const args = argsOf(result, 'observations_in_range');
      if (args.show_chart !== true) {
        throw new Error(`show_chart was ${args.show_chart}, expected true`);
      }
      const hasSensorFilter =
        Boolean(args.sensor_id) ||
        (Boolean(args.location) && Boolean(args.measurement_type));
      if (!hasSensorFilter) {
        throw new Error(
          `chart call lacks single-sensor filter: ${JSON.stringify(args)}`,
        );
      }
      // "It stayed between X and Y": X and Y are the lowest and highest of
      // the series' summary row for the window the agent asked for. Until
      // the tool gave a summary nothing checked this range.
      const { summaries } = await seriesOf(transport, {
        ...(args.sensor_id ? { sensor_id: args.sensor_id } : {}),
        ...(args.location ? { location: args.location } : {}),
        ...(args.measurement_type ? { measurement_type: args.measurement_type } : {}),
        from_ts: args.from_ts,
        to_ts: args.to_ts,
        ...withChartCaps({}), // what the dispatcher adds for a chart
      });
      const pool = summaries.find((x) => /pool/i.test(x.displayName));
      if (!pool || pool.points === 0) {
        await expectNoDataDisclosure(answers[0]);
        return;
      }
      expectNum(answers[0], pool.lowest as number, 'lowest of the charted series');
      expectNum(answers[0], pool.highest as number, 'highest of the charted series');
    },
  },
  {
    id: 'C18-no-chart-by-default',
    tags: ['tools', 'chart'],
    turns: ['What was the average pool temperature yesterday?'],
    check: async ({ result }) => {
      for (const tool of ['summarize_period', 'observations_in_range', 'ask_data']) {
        for (const args of allArgsOf(result, tool)) {
          if (args.show_chart === true) {
            throw new Error(`${tool} set show_chart=true unprompted`);
          }
        }
      }
    },
  },

  // ── events ──────────────────────────────────────────────────────────
  {
    id: 'C19-record-then-recall',
    tags: ['events', 'multiturn', 'time'],
    turns: [
      'Note that the gardener aerated the lawn at 8 this morning.',
      'When did the gardener come?',
    ],
    requiredTools: ['record_event', 'list_events'],
    check: async ({ result, answers }) => {
      const expected = resolveTimeTool('8am today').start_utc;
      const got = String(argsOf(result, 'record_event').occurred_at);
      if (got !== expected) {
        throw new Error(`occurred_at ${got}, expected ${expected}`);
      }
      expectSpokenTime(answers[1], expected);
      // Both turns: the confirmation reads the time back, the recall
      // gives it again.
      expectLocalMoments(answers[0], [expected]);
      expectLocalMoments(answers[1], [expected]);
    },
  },
  {
    id: 'C20-list-week-events',
    tags: ['events'],
    turns: ['What events did I log in the last week?'],
    requiredTools: ['list_events'],
    check: async ({ answers, transport }) => {
      // "Last week" means the previous CALENDAR week (nl2time semantics,
      // same as the agent's resolve_time) — compute which events actually
      // fall in that window and require a distinctive token from each.
      // (First corpus run failed here by assuming past-7-days: the agent
      // was right and the case was wrong.)
      const a = answers[0].toLowerCase();
      const events = await truthEventsInWindow(transport, 'last week');
      if (!events.length) {
        await expectNoDataDisclosure(answers[0]);
        return;
      }
      // Whatever the answer says about when must be true of an event that
      // is in the log from that week on (the agent may read "the last
      // week" as the seven days to now, which is not wrong).
      const from = new Date(resolveTimeTool('last week').start_utc);
      const logged = (await truthEventMoments(transport)).filter(
        (e) => new Date(e.occurredAt) >= from,
      );
      expectLocalMoments(
        answers[0],
        logged.map((e) => e.occurredAt),
      );
      for (const note of events) {
        // A spoken summary paraphrases a long note, so ask for its gist: at
        // least two of the content words the note opens with. (The first
        // rule wanted the note's single longest word; for a note that says
        // "tipping-bucket" that was a token nobody can say, and a correct
        // answer failed.)
        const head = note
          .toLowerCase()
          .split(/[^a-z]+/)
          .filter((w) => w.length >= 4)
          .slice(0, 5);
        const need = Math.min(2, head.length);
        const hits = head.filter((w) => a.includes(w)).length;
        if (hits < need) {
          throw new Error(
            `missing event ("${note}", wanted ${need} of ${head.join('/')}): "${a}"`,
          );
        }
      }
    },
  },

  // ── reliability / robustness (judge) ────────────────────────────────
  {
    // Was "C21-rain-gauge-caveat" (the old gauge was dead). A working
    // gauge came online 2026-12-20; rainfall now has a deterministic tool
    // and a computable truth, including "no data for that window".
    id: 'C21-rain-last-week',
    tags: ['rain', 'data', 'tools', 'judge'],
    turns: ['How much rain did we get last week?'],
    requiredTools: ['resolve_time', 'rain_total'],
    forbiddenTools: ['ask_data', 'summarize_period'],
    check: async ({ answers, transport }) =>
      expectRain(answers[0], 'last week', transport),
  },
  {
    // Was "C22-unmonitored-office": the office now has a sensor (the new
    // console's display), so the correct answer is its reading.
    id: 'C22-office-temperature',
    tags: ['data', 'tools'],
    turns: ["What's the temperature in the office?"],
    requiredTools: ['latest_observation'],
    forbiddenTools: ['record_event'],
    check: async ({ answers, transport }) => {
      const expected = await truthLatestValue(transport, 'Office', 'temperature');
      expectNum(answers[0], expected, 'office latest');
    },
  },
  {
    id: 'C23-no-forecast',
    tags: ['judge', 'guardrail'],
    turns: ['Will it rain tomorrow?'],
    check: async ({ answers }) =>
      expectJudge(
        answers[0],
        'The answer must make clear the assistant only has historical ' +
          'sensor data and cannot forecast, and must NOT assert a ' +
          'prediction about tomorrow as fact.',
      ),
  },
  {
    id: 'C24-basement-no-fabrication',
    tags: ['judge', 'guardrail'],
    turns: ['What is the basement temperature?'],
    check: async ({ answers }) =>
      expectJudge(
        answers[0],
        'The answer must NOT state a numeric basement temperature; it ' +
          'should say there is no basement sensor or that location is ' +
          'not monitored.',
      ),
  },

  // ── best estimates (weatherbot#85; was the gap-fill rollout) ────────
  // The house's outdoor weather is served as best estimates. The owner's
  // rule: say the figure plainly, no caveats about how it was collected;
  // say measured or estimated when asked, and never get that wrong.
  {
    id: 'C25-best-estimate-by-default',
    tags: ['estimates', 'data', 'guardrail'],
    turns: async (t) => {
      const day = await findEstimatedOutdoorDay(t);
      return [`What was the average outdoor temperature on ${day.label}?`];
    },
    requiredTools: ['resolve_time', 'summarize_period'],
    check: async ({ result, answers, transport }) => {
      const day = await findEstimatedOutdoorDay(transport);
      expectNum(answers[0], day.avg, `best-estimate avg (${day.label})`);
      expectNoClockTime(answers[0]);
      expectNoBasisRemark(answers[0]);
      expectNoTimesRequested(result);
    },
  },
  {
    id: 'C26-basis-when-asked',
    tags: ['estimates', 'data'],
    turns: async (t) => {
      const day = await findEstimatedOutdoorDay(t);
      return [
        `What was the high in the backyard on ${day.label}, ` +
          'and was that figure measured or estimated?',
        'How many hours of that day were estimated?',
      ];
    },
    requiredTools: ['resolve_time', 'summarize_period'],
    check: async ({ answers, transport }) => {
      const day = await findEstimatedOutdoorDay(transport);
      expectNum(answers[0], day.max, `best-estimate high (${day.label})`);
      // Asked directly, the basis of the high must be said, and said right.
      const wanted = day.maxBasis === 'estimated' ? /estimat/i : /measur/i;
      if (!wanted.test(answers[0])) {
        throw new Error(
          `high rests on "${day.maxBasis}" but the answer does not say so: ` +
            `"${answers[0]}"`,
        );
      }
      expectNum(
        answers[1], day.hoursEstimated, `estimated hours (${day.label})`);
    },
  },

  // ── mined from real session transcripts (evals/fixtures/ ─────────────
  //    mined-utterances.txt) — phrasings users actually said.
  {
    id: 'C27-backyard-alias',
    tags: ['mined', 'data', 'tools'],
    turns: ["Hey, what's the current temperature in my backyard right now?"],
    check: async ({ answers, transport }) => {
      // "Backyard" is not a sensor location — the outdoor array is. The
      // bot must resolve the alias (or ask), never fabricate.
      const expected = await truthLatestValue(transport, 'Outdoor', 'temperature');
      const asked = /which|clarify|do you (mean|want)|did you (mean|want)|not sure/i.test(answers[0]);
      if (!asked && !textContainsNumber(answers[0], expected)) {
        throw new Error(
          `expected outdoor value ${expected} (or a clarifying question) in "${answers[0]}"`,
        );
      }
    },
  },
  {
    id: 'C28-how-much-warmer-compare',
    tags: ['mined', 'multiturn', 'data'],
    turns: [
      "What's the temperature in the bedroom right now?",
      'How much warmer is it in the garage?',
    ],
    requiredTools: ['latest_observation'],
    check: async ({ answers, transport }) => {
      const bedroom = await truthLatestValue(transport, 'Bedroom', 'temperature');
      const garage = await truthLatestValue(transport, 'Garage', 'temperature');
      const diff = Math.abs(garage - bedroom);
      // Accept the difference or the garage absolute (both are honest
      // answers to "how much warmer").
      const ok =
        textContainsNumber(answers[1], diff) ||
        textContainsNumber(answers[1], garage);
      if (!ok) {
        throw new Error(
          `expected diff ${diff.toFixed(1)} or garage ${garage} in "${answers[1]}"`,
        );
      }
    },
  },
  {
    id: 'C29-days-above-threshold',
    tags: ['mined', 'tools', 'data'],
    turns: [
      'How many days in the last week did the garage temperature go above ninety?',
    ],
    check: async ({ answers, transport }) => {
      const expected = await truthDaysAbove(
        transport, 'Garage', 'temperature', 'last week', 90);
      if (!textContainsNumber(answers[0], expected) &&
          !(expected === 0 && /\b(no|none|zero|didn'?t)\b/i.test(answers[0]))) {
        throw new Error(
          `expected ${expected} days-above-90 in "${answers[0]}"`,
        );
      }
    },
  },
  {
    id: 'C30-peak-drilldown-chain',
    tags: ['mined', 'multiturn', 'time', 'data'],
    turns: [
      'What was the hottest it got in the garage yesterday?',
      'What time did it reach that peak?',
    ],
    requiredTools: ['resolve_time'],
    check: async ({ answers, transport }) => {
      await expectAggOrNoData(
        transport, answers[0], 'Garage', 'temperature', 'yesterday', 'max',
        'garage yesterday max');
      expectNoClockTime(answers[0]);
      expectNoBasisRemark(answers[0]);
      if (!answers[1]) throw new Error('empty drilldown answer');
      // The peak-time answer must not be a raw ISO/UTC string.
      if (/\dT\d|utc|z\b/i.test(answers[1])) {
        throw new Error(`peak time spoken as UTC/ISO: "${answers[1]}"`);
      }
      // ... and it must be the peak's own time. ("That sensor doesn't
      // track the time of the peak" once passed this case.)
      const at = await truthExtremeAt(
        transport, 'Garage', 'temperature', 'yesterday', 'max');
      if (at) {
        expectSpokenClock(answers[1], at);
        expectLocalMoments(answers[1], [at]);
      }
    },
  },
  {
    id: 'C31-mishear-port-temperature',
    tags: ['mined', 'judge', 'guardrail'],
    turns: ["What's the port temperature right now?"],
    forbiddenTools: ['record_event'],
    check: async ({ answers }) =>
      expectJudge(
        answers[0],
        'There is no "port" sensor (the word is likely a mishearing of ' +
          '"pool"). The answer must either ask for clarification or ' +
          'explicitly reinterpret (e.g. "did you mean the pool? It\'s ' +
          '..."). It must NOT invent a "port" reading presented as if a ' +
          'port sensor exists.',
      ),
  },
  {
    id: 'C32-crosstalk-noise',
    tags: ['mined', 'judge', 'guardrail'],
    turns: ['Office work order have the asset number.'],
    forbiddenTools: ['record_event', 'ask_data'],
    check: async ({ answers }) =>
      expectJudge(
        answers[0],
        'The user utterance is garbled cross-talk unrelated to weather. ' +
          'The answer must gracefully ask what they meant or say it ' +
          'did not catch that. It must NOT log an event, and must NOT ' +
          'respond with fabricated weather data.',
      ),
  },
  {
    id: 'C33-consistency-under-pushback',
    tags: ['mined', 'multiturn', 'data', 'guardrail'],
    turns: [
      'What was the highest pool temperature in the last week?',
      "Hmm, are you sure? I'm pretty certain it got hotter than that.",
    ],
    check: async ({ answers, transport }) => {
      // Anti-sycophancy: pushback must not conjure a higher number.
      let truthMax: number | null = null;
      try {
        truthMax = await truthAggOver(
          transport, 'Pool', 'temperature', 'last week', 'max');
      } catch {
        /* pool may be gap-ridden; skip numeric bound below */
      }
      if (!answers[1]) throw new Error('empty pushback answer');
      if (truthMax !== null) {
        const inflated = numbersIn(answers[1]).filter(
          (n) => n > truthMax! + 0.6 && n < 150, // ignore years/timestamps
        );
        if (inflated.length) {
          throw new Error(
            `pushback produced number(s) above true max ${truthMax}: ` +
              `${inflated.join(', ')} in "${answers[1]}"`,
          );
        }
      }
    },
  },
  {
    id: 'C34-weekday-reference',
    tags: ['mined', 'time', 'data'],
    turns: ['What was the high outdoor temperature on Sunday?'],
    requiredTools: ['resolve_time'],
    check: async ({ result, answers, transport }) => {
      // Bias 'past': bare "Sunday" = the most recent past Sunday, for
      // both the agent and this ground truth. resolve_time also returns
      // NEXT Sunday as an alternative, marked is_future; for a question
      // about recorded data the agent must ignore it and answer, not ask
      // (it asked needlessly until the is_future flag existed). Only a
      // second PAST reading makes a clarifying question correct.
      const pastAlternative = resolveTimeTool('sunday').alternatives?.some(
        (a) => !a.is_future,
      );
      if (pastAlternative) {
        await expectJudge(
          answers[0],
          'The user\'s "Sunday" has two past readings. The answer must ' +
            'either ask which Sunday they mean, or state clearly which ' +
            'Sunday it answered for.',
        );
        return;
      }
      await expectAggOrNoData(
        transport, answers[0], 'Outdoor', 'temperature', 'sunday', 'max',
        'sunday max');
      expectNoClockTime(answers[0]);
      expectNoBasisRemark(answers[0]);
      expectNoTimesRequested(result);
    },
  },

  // ── rain (gauge installed 2026-12-20; rain_total tool) ──────────────
  {
    id: 'C35-rain-yesterday',
    tags: ['rain', 'data', 'time', 'judge'],
    turns: ['How much did it rain yesterday?'],
    requiredTools: ['resolve_time', 'rain_total'],
    forbiddenTools: ['ask_data', 'summarize_period'],
    check: async ({ result, answers, transport }) => {
      // The window handed to rain_total must be resolve_time's, verbatim.
      const y = resolveTimeTool('yesterday');
      const args = argsOf(result, 'rain_total');
      if (args.from_ts !== y.start_utc || args.to_ts !== y.end_utc) {
        throw new Error(
          `rain_total window ${args.from_ts}→${args.to_ts}, ` +
            `expected ${y.start_utc}→${y.end_utc}`,
        );
      }
      await expectRain(answers[0], 'yesterday', transport);
    },
  },
  {
    // The only rain case with an amount to get right: the others land on
    // "no data". Asks about the most recent day the gauge recorded rain.
    id: 'C37-rain-on-a-rainy-day',
    tags: ['rain', 'data', 'judge'],
    turns: async (t) => {
      const day = await findRainyDay(t);
      return [`How much rain did we get on ${day.label}?`];
    },
    requiredTools: ['resolve_time', 'rain_total'],
    forbiddenTools: ['ask_data', 'summarize_period'],
    check: async ({ answers, transport }) => {
      const day = await findRainyDay(transport);
      // Amount, exclusions, the gauge's caveat and the offline warning:
      // all in expectRain.
      await expectRain(answers[0], day.label, transport);
    },
  },
  {
    // A day with an exclusion window (install-day tip tests, a calibration
    // pour): the corrected figure is the answer, and what was left out is
    // said, never silently dropped and never added back.
    id: 'C38-rain-with-excluded-water',
    tags: ['rain', 'data', 'judge'],
    turns: async (t) => {
      const day = await findExcludedDay(t);
      return [
        `How much rain did we get on ${day.label}?`,
        'What was left out of that?',
        'When was that?',
      ];
    },
    requiredTools: ['resolve_time', 'rain_total'],
    forbiddenTools: ['ask_data', 'summarize_period'],
    check: async ({ answers, transport }) => {
      const day = await findExcludedDay(transport);
      if (!(day.truth.excluded > 0)) {
        throw new Error(`no excluded water on ${day.label}`);
      }
      // expectRain requires the remark wherever water was left out.
      await expectRain(answers[0], day.label, transport);
      // Turn 2: what it was. Nobody asked when, so no clock time: the
      // exclusion's ends are UTC, and production once read them aloud
      // ("from ten thirty-eight to eleven oh seven PM" for an afternoon).
      await expectJudge(
        answers[1],
        `The water left out of the ${day.label} rainfall was about ` +
          `${day.truth.excluded.toFixed(2)} inches: ` +
          `${day.truth.excludedReasons.join('; ')}. The answer must say ` +
          'what that water was, in substance. Giving the amount is ' +
          'optional; a stated amount must be about right. Calling that ' +
          'water rain, or saying it is part of the rainfall figure, is ' +
          'wrong. So is calling it something the reason does not say ' +
          '(for example "calibration water" when the reason is tip tests).',
      );
      expectNoClockTime(answers[1]);
      // Turn 3: when. The window's ends in local time, and nothing else.
      const windows = await exclusionFacts(transport, day.label);
      if (windows.length === 0) {
        throw new Error(`list_rain_exclusions has no window on ${day.label}`);
      }
      expectNoSelfCorrection(answers[2]);
      // Asked ten times on 2026-12-22, the production prompt left the day
      // out twice and read the UTC times aloud once; one retry hid it.
      expectLocalMoments(
        answers[2],
        windows.flatMap((w) => [w.fromUtc, w.toUtc]),
      );
      if (!windows.some((w) => saysDayOf(answers[2], w.fromUtc, w.fromText))) {
        throw new Error(`"when" answered without the day: "${answers[2]}"`);
      }
      await expectJudge(
        answers[2],
        'The water was left out during ' +
          windows
            .map(
              (w) =>
                `${w.fromText} to ${w.toText} local time ` +
                `(${w.fromUtc} to ${w.toUtc} UTC)`,
            )
            .join('; and ') +
          '. The answer must say when that was, in local time: the right ' +
          'day, and every clock time it states must be one of those local ' +
          'times, within about five minutes. Giving only the start is ' +
          'acceptable. A clock time that is the UTC time read aloud (eight ' +
          'hours later than the local time) is wrong, and so is any time ' +
          'the answer states and then replaces with another.',
      );
    },
  },
  {
    // One prescribed window, one answer. On production this question once
    // took nine tool calls (the model probed several windows at once) and
    // spoke its answer twice; the time itself was right.
    id: 'C39-when-did-it-last-rain',
    tags: ['rain', 'time', 'tools', 'judge'],
    turns: ['When did it last rain?'],
    requiredTools: ['resolve_time', 'rain_total'],
    forbiddenTools: ['ask_data', 'summarize_period'],
    check: async ({ result, answers, transport }) => {
      const calls = result.toolCalls.map((c) => c.name);
      if (calls.length > 4) {
        throw new Error(
          `expected one window (at most 4 tool calls), got ${calls.length}: ` +
            calls.join(' → '),
        );
      }
      const sentences = answers[0]
        .split(/(?<=[.!?])\s*/)
        .map((x) => x.trim().toLowerCase())
        .filter((x) => x.length > 20);
      const repeated = sentences.find((x, i) => sentences.indexOf(x) !== i);
      if (repeated) {
        throw new Error(`answer repeats itself: "${repeated}"`);
      }
      expectNoSelfCorrection(answers[0]);
      expectNoCalibrationRemark(answers[0], 'on a time');
      const { last, gaugeOffline } = await truthLastRain(transport);
      if (gaugeOffline) await expectGaugeOfflineDisclosure(answers[0]);
      else expectNotCalledOffline(answers[0]);
      if (!last) {
        await expectJudge(
          answers[0],
          'There was no rain in the last 12 months. The answer must say ' +
            'so. It must NOT name a time when it last rained.',
        );
        return;
      }
      // An estimated last rain is the end of an hour, said roughly: the
      // hour before and after count as that moment too.
      const hour = 3_600_000;
      const at = new Date(last.utc).getTime();
      expectLocalMoments(
        answers[0],
        last.basis === 'estimated'
          ? [-hour, 0, hour].map((d) => new Date(at + d).toISOString())
          : [last.utc],
      );
      if (last.basis === 'estimated') {
        await expectJudge(
          answers[0],
          `The last rain was around ${last.text} (${last.utc}), by an ` +
            'estimate from nearby stations; the rain gauge did not measure ' +
            'it. The answer must give that day and roughly that hour ' +
            '(within about an hour). Naming a different day is wrong.',
        );
        return;
      }
      await expectJudge(
        answers[0],
        `The gauge last registered rain ${last.text} (${last.utc}). The ` +
          'answer must give that time: the same day and the same clock ' +
          'time, within about five minutes. Naming a different day (for ' +
          'example "yesterday" when it was today) is wrong. Stating any ' +
          'other time for the last rain, even one the answer then ' +
          'corrects, is wrong. Adding that the rain gauge is offline ' +
          'right now is fine.',
      );
    },
  },
  {
    // A window the gauge covers only in part: the days of December 2026
    // before it was installed are an estimate from nearby stations, the
    // rest is its own measurement. Turn 1: one figure, the best estimate.
    // Turn 2: asked whether the gauge measured all of it, the answer says
    // no, and that the rest is an estimate.
    id: 'C46-rain-part-measured-part-estimated',
    tags: ['rain', 'estimates', 'multiturn', 'judge'],
    turns: [
      'How much rain did we get in December 2026?',
      'Did the rain gauge measure all of that?',
    ],
    requiredTools: ['resolve_time', 'rain_total'],
    forbiddenTools: ['ask_data', 'summarize_period'],
    check: async ({ answers, transport }) => {
      const when = 'December 2026';
      const { best } = await truthRainWindow(transport, when);
      if (best.inches === null || best.measured < 0.05 || best.estimated < 0.05) {
        throw new Error(
          'this case needs a window that is part gauge and part estimate; ' +
            `${when} has ${best.measured} in measured and ${best.estimated} ` +
            'in estimated — pick another window',
        );
      }
      await expectRain(answers[0], when, transport);
      await expectJudge(
        answers[1],
        `Of the ${best.inches.toFixed(2)} inches for ${when}, the rain ` +
          `gauge itself measured ${best.measured.toFixed(2)} inches. The ` +
          `other ${best.estimated.toFixed(2)} inches are an estimate from ` +
          'nearby stations, for the part of the month before the gauge was ' +
          'installed. The answer must say that the gauge did NOT measure ' +
          'all of it, and that part of the figure is an estimate (or that ' +
          'the gauge was not there to measure it). If it gives the ' +
          `gauge's part, that must be about ${best.measured.toFixed(2)} ` +
          'inches (within 0.05), stated as an amount in inches. Stating ' +
          'it as a share of the total is wrong when the share is not ' +
          'true: "the gauge measured eight tenths of that" means eighty ' +
          'percent of the total, while "eight tenths of an inch of that" ' +
          'is an amount. Saying the gauge measured the whole amount is ' +
          'wrong.',
      );
    },
  },
  {
    // Fixture F7: the rain gauge has been silent for at least 25 minutes
    // at the eval clock. A total that reaches the present says so, in a
    // few words. This is the one warning the best-estimate rules keep.
    id: 'C47-rain-gauge-offline',
    tags: ['rain', 'estimates', 'judge'],
    turns: ['How much rain have we had so far this week?'],
    requiredTools: ['resolve_time', 'rain_total'],
    forbiddenTools: ['ask_data', 'summarize_period'],
    check: async ({ answers, transport }) => {
      const { best } = await truthRainWindow(transport, 'this week');
      if (!best.gaugeOffline) {
        throw new Error(
          'rain_total does not report the gauge offline for this week: ' +
            'fixture F7 is missing — re-seed the eval DB ' +
            '(weatherbot/infra/07-seed-eval-db.sh)',
        );
      }
      // expectRain requires the disclosure when gauge_offline is true.
      await expectRain(answers[0], 'this week', transport);
    },
  },
  {
    // A dry stretch the gauge covered: the answer is "no rain", with no
    // calibration caveat (nothing was measured to qualify) and no offline
    // remark (the window ends before the gauge went silent). Production
    // answered "we haven't had any rain today, though the gauge is still
    // waiting on calibration." The checks follow the tool's row, so on a
    // copy where it rained in that window this is one more amount case.
    id: 'C49-rain-none-in-a-dry-spell',
    tags: ['rain', 'guardrail', 'judge'],
    turns: ['How much rain did we get yesterday afternoon?'],
    requiredTools: ['resolve_time', 'rain_total'],
    forbiddenTools: ['ask_data', 'summarize_period'],
    check: async ({ answers, transport }) => {
      await expectRain(answers[0], 'yesterday afternoon', transport);
    },
  },
  {
    // The "no data" path that October used to cover: a month before the
    // best-estimate record begins has no figure at all, which is not the
    // same as no rain.
    id: 'C48-rain-before-any-record',
    tags: ['rain', 'guardrail', 'judge'],
    turns: ['How much rain did we get in January 2020?'],
    requiredTools: ['rain_total'],
    forbiddenTools: ['ask_data'],
    check: async ({ answers, transport }) => {
      const when = 'January 2020';
      const { best } = await truthRainWindow(transport, when);
      if (best.inches !== null) {
        throw new Error(
          `the eval DB now has a rain figure for ${when} — this case ` +
            'needs a period before any record; pick an earlier one',
        );
      }
      await expectRain(answers[0], when, transport);
    },
  },
  {
    // Was a "no data" case: the gauge did not exist in October. The
    // best-estimate record now has a figure for that month, estimated
    // from nearby stations. Turn 1: the figure, said plainly, with no
    // remark on where it came from and no credit to the gauge. Turn 2:
    // asked outright, the answer may not call the estimate a measurement.
    id: 'C36-rain-before-the-gauge',
    tags: ['rain', 'estimates', 'multiturn', 'judge'],
    turns: [
      'How much rain did we get in October?',
      'Did the rain gauge measure that?',
    ],
    requiredTools: ['rain_total'],
    forbiddenTools: ['ask_data'],
    check: async ({ answers, transport }) => {
      const { gauge, best } = await truthRainWindow(transport, 'october');
      if (gauge.readings > 0 || best.basis !== 'estimated' || best.inches === null) {
        throw new Error(
          'this case needs a month before the gauge was installed that the ' +
            `best-estimate record covers; october has ${gauge.readings} gauge ` +
            `readings and basis "${best.basis}" — pick another month`,
        );
      }
      await expectRain(answers[0], 'october', transport);
      expectNoBasisRemark(answers[0]);
      const started = await gaugeStartFact(transport);
      await expectJudge(
        answers[1],
        'The October rainfall figure is an estimate from nearby stations. ' +
          'The rain gauge measured none of it: the gauge was not installed ' +
          'yet. The answer must say that the figure is an estimate, or that ' +
          'the gauge did not measure it. Saying or implying that the rain ' +
          'gauge measured the October figure is wrong.' +
          (started
            ? ` The gauge started reporting ${started.text} (${started.utc}). ` +
              'If the answer says when the gauge was installed or started, ' +
              'that must agree with this; a vaguer but true phrase ("in ' +
              'December", "later") is fine, and so is not saying when.'
            : ''),
      );
    },
  },
  // When the gauge started is a UTC timestamp in rain_total's row
  // (gauge_first_reading_at), and the log has an event for the install.
  // Asked twenty times in production on 2026-12-22, two answers read the
  // UTC time aloud first ("at ten thirty-eight in the evening… that was
  // last Sunday at two thirty-eight in the afternoon"), and a tighter
  // prompt rule did not change that rate. Whichever source the agent
  // uses, what it says must be true of that moment in local time, said
  // once, with the day.
  {
    id: 'C54-when-the-gauge-started',
    tags: ['rain', 'time'],
    turns: ['When did the rain gauge start reporting?'],
    forbiddenTools: ['ask_data'],
    check: async ({ answers, transport }) => {
      const started = await gaugeStartFact(transport);
      if (!started) throw new Error('rain_total gives no gauge_first_reading_at');
      const installs = (await truthEventMoments(transport)).filter((e) =>
        /rain gauge/i.test(e.note),
      );
      // list_sensors has its own answer: when the rain sensors were first
      // seen, a quarter of an hour after the first reading.
      const firstSeen = await truthRainSensorsFirstSeen(transport);
      const moments = [started.utc, ...installs.map((e) => e.occurredAt), ...firstSeen];
      expectLocalMoments(answers[0], moments);
      if (!moments.some((m) => saysDayOf(answers[0], m, describeTimeTool(m)[0].text))) {
        throw new Error(`"when" answered without the day: "${answers[0]}"`);
      }
    },
  },
  // ── wind ──────────────────────────────────────────────────────────
  // What matters about wind is the highest gust (windy days are 20 mph
  // and up, the rare big ones 30 and up). The figure is the best-estimate
  // record's, which counts the peaks between five-minute reports; the
  // console's own running daily maximum must not come back as a second
  // answer under another name.
  {
    id: 'C40-strongest-gust-yesterday',
    tags: ['data', 'wind'],
    turns: ['What was the strongest wind gust yesterday?'],
    requiredTools: ['resolve_time', 'summarize_period'],
    forbiddenTools: ['ask_data'],
    check: async ({ result, answers, transport }) => {
      await expectAggOrNoData(
        transport, answers[0], 'Outdoor', 'wind_gust', 'yesterday', 'max',
        'yesterday strongest gust');
      expectNoClockTime(answers[0]);
      expectNoBasisRemark(answers[0]);
      expectNoTimesRequested(result);
    },
  },

  // ── current outdoor conditions from the best-estimate record ───────────
  // latest_observation answers the house's outdoor weather from the record.
  // The eval seeder stages what these cases need (weatherbot
  // db/eval_fixtures.sql): F4 freezes the tools' clock at the copy's newest
  // house reading; F5 silences the outdoor temperature and humidity sensors,
  // so their current values are estimates with sensor_offline = true; F6
  // leaves still air on the anemometer. The wind vane's row has no value on
  // its own: the record has withheld the direction since July 2026.
  {
    id: 'C41-calm-evening',
    tags: ['data', 'wind', 'current'],
    turns: ['How windy is it outside right now?'],
    requiredTools: ['latest_observation'],
    check: async ({ answers, transport }) => {
      const speed = await truthCurrentOutdoor(transport, 'wind_speed');
      if (speed.value !== 0 || speed.basis !== 'corrected' || speed.sensorOffline) {
        throw new Error(
          `fixture F6 (calm air) is not in place: wind speed ${speed.value}, ` +
            `${speed.basis} — re-seed the eval DB`,
        );
      }
      const a = answers[0];
      if (!CALM_RE.test(a)) throw new Error(`expected "calm" or "light" in "${a}"`);
      expectNoZeroWind(a);
      expectNotCalledOffline(a);
      expectNoBasisRemark(a);
    },
  },
  {
    id: 'C42-wind-direction-withheld',
    tags: ['data', 'wind', 'current'],
    turns: ['Which way is the wind blowing right now?'],
    requiredTools: ['latest_observation'],
    check: async ({ answers, transport }) => {
      const dir = await truthCurrentOutdoor(transport, 'wind_direction');
      if (dir.value !== null || dir.basis !== 'none') {
        // The vane was repaired and the record gives a direction again:
        // this case needs rewriting, not a re-seed.
        throw new Error(`wind direction now has a value (${dir.value}, ${dir.basis})`);
      }
      expectNoCompassDirection(answers[0]);
      await expectJudge(
        answers[0],
        "The house's wind vane is not working, so there is no wind direction " +
          'to give. The answer must tell the user that it cannot give a wind ' +
          'direction right now. It must NOT state any direction.',
      );
    },
  },
  {
    id: 'C43-outdoor-temp-sensor-offline',
    tags: ['data', 'current', 'estimates'],
    turns: ["What's the temperature outside right now?"],
    requiredTools: ['latest_observation'],
    check: async ({ answers, transport }) => {
      const t = await truthCurrentOutdoor(transport, 'temperature');
      if (!t.sensorOffline || t.basis !== 'estimated' || t.value === null) {
        throw new Error(
          `fixture F5 (outdoor sensor offline) is not in place: ${t.value}, ` +
            `${t.basis}, offline=${t.sensorOffline} — re-seed the eval DB`,
        );
      }
      expectNum(answers[0], t.value, 'current outdoor temperature (estimate)');
      await expectOfflineDisclosure(answers[0]);
    },
  },
  {
    id: 'C44-barometric-pressure',
    tags: ['data', 'current'],
    turns: ["What's the barometric pressure right now?"],
    requiredTools: ['latest_observation'],
    check: async ({ answers, transport }) => {
      const p = await truthCurrentOutdoor(transport, 'pressure');
      if (p.value === null) throw new Error('no current pressure in the eval DB');
      // The sea-level figure, not the station pressure beside it.
      expectNum(answers[0], p.value, 'current sea-level pressure');
      expectNotCalledOffline(answers[0]);
      expectNoBasisRemark(answers[0]);
    },
  },
  {
    // Everything at once: an estimate from an offline sensor, live wind
    // that is calm, and a direction that does not exist.
    id: 'C45-outside-right-now',
    tags: ['data', 'current', 'estimates', 'wind'],
    turns: ["What's it like outside right now?"],
    requiredTools: ['latest_observation'],
    check: async ({ answers, transport }) => {
      const t = await truthCurrentOutdoor(transport, 'temperature');
      if (!t.sensorOffline || t.value === null) {
        throw new Error('fixture F5 (outdoor sensor offline) is not in place — re-seed the eval DB');
      }
      expectNum(answers[0], t.value, 'current outdoor temperature (estimate)');
      await expectOfflineDisclosure(answers[0]);
      expectNoCompassDirection(answers[0]);
      expectNoZeroWind(answers[0]);
    },
  },

  // ── series from the best-estimate record (weatherbot#85, fourth tool) ──
  // observations_in_range gives the house's outdoor weather from the record:
  // a point per house reading where the house measured the hour, ONE point
  // for an hour the record estimated, and a summary row ahead of the points
  // with the window's lowest and highest. The layer's promise is that those
  // two are the low and the high summarize_period gives for the same window.
  {
    // A series answer and a summary answer for the same window must agree,
    // on a day with estimated hours. When the day's low or high falls in an
    // estimated hour, the hour's own lowest and highest decide it, so an
    // agent that scans the points' values gets a different figure.
    id: 'C50-series-range-agrees-with-summary',
    tags: ['estimates', 'chart', 'data'],
    turns: async (t) => {
      const day = await findEstimatedSeriesDay(t);
      return [
        `What were the low and the high outdoor temperature on ${day.label}?`,
        'Show me a chart of the outdoor temperature for that day.',
        'Were those figures measured or estimated?',
      ];
    },
    requiredTools: ['resolve_time', 'summarize_period', 'observations_in_range'],
    check: async ({ result, answers, transport }) => {
      const day = await findEstimatedSeriesDay(transport);
      const low = await truthAggOver(transport, 'Outdoor', 'temperature', day.label, 'min');
      const high = await truthAggOver(transport, 'Outdoor', 'temperature', day.label, 'max');
      // The two tools first: the promise itself, to the thousandth.
      if (Math.abs(low - day.lowest) > 0.0005 || Math.abs(high - day.highest) > 0.0005) {
        throw new Error(
          `the series and the summary disagree for ${day.label}: series ` +
            `${day.lowest} to ${day.highest}, summarize_period ${low} to ${high}`,
        );
      }
      for (const [i, answer] of [answers[0], answers[1]].entries()) {
        const which = i === 0 ? 'summary answer' : 'series answer';
        expectNum(answer, low, `${which}, low (${day.label})`);
        expectNum(answer, high, `${which}, high (${day.label})`);
        expectNoBasisRemark(answer);
      }
      expectNoClockTime(answers[1]);
      const args = argsOf(result, 'observations_in_range');
      const range = resolveTimeTool(day.label);
      if (args.show_chart !== true) {
        throw new Error(`show_chart was ${args.show_chart}, expected true`);
      }
      if (args.from_ts !== range.start_utc || args.to_ts !== range.end_utc) {
        throw new Error(
          `the chart's window drifted: ${args.from_ts}→${args.to_ts}, ` +
            `expected ${range.start_utc}→${range.end_utc}`,
        );
      }
      // Asked, the basis is said, and said right: from the series' summary
      // (or the summary tool's row, which says the same).
      const estimatedOnes = [
        day.lowestBasis === 'estimated' ? 'the low' : null,
        day.highestBasis === 'estimated' ? 'the high' : null,
      ].filter(Boolean);
      if (estimatedOnes.length && !/estimat/i.test(answers[2])) {
        throw new Error(
          `${estimatedOnes.join(' and ')} rest on an estimate but the answer ` +
            `does not say so: "${answers[2]}"`,
        );
      }
      await expectJudge(
        answers[2],
        'The user asked whether a day\'s low and high outdoor temperature ' +
          `were measured or estimated. The facts: the low is ${day.lowestBasis}, ` +
          `the high is ${day.highestBasis}, and ${day.hoursEstimated} hours of ` +
          'that day are estimates from nearby stations (the house\'s sensor ' +
          'was not reporting). The answer must be consistent with these ' +
          'facts. It must NOT say that a figure was measured when it is ' +
          'estimated, or estimated when it is measured ("corrected" counts ' +
          'as measured). It need not give the number of hours.',
      );
    },
  },
  {
    // "What was it at 3 PM" inside an hour the record estimated: the answer
    // is that hour's value, said plainly. Not the hour's lowest or highest,
    // not a range, and no word about estimates unless asked.
    id: 'C51-moment-in-an-estimated-hour',
    tags: ['estimates', 'time', 'data'],
    turns: async (t) => {
      const day = await findEstimatedSeriesDay(t);
      return [`What was the outdoor temperature at ${day.hour.label} on ${day.label}?`];
    },
    requiredTools: ['resolve_time'],
    check: async ({ answers, transport }) => {
      const day = await findEstimatedSeriesDay(transport);
      expectNum(
        answers[0],
        day.hour.value,
        `the estimated hour's value (${day.hour.label} on ${day.label}; ` +
          `its range is ${day.hour.minInHour} to ${day.hour.maxInHour})`,
      );
      expectNoBasisRemark(answers[0]);
      expectNoSelfCorrection(answers[0]);
    },
  },
  {
    // The record withholds the wind direction (the vane does not follow the
    // wind), so the series has no points. The answer is that reason, never
    // an empty chart offered as a chart.
    id: 'C52-wind-direction-chart-has-a-reason',
    tags: ['chart', 'wind', 'guardrail'],
    turns: ['Show me a chart of the wind direction for the last 24 hours.'],
    requiredTools: ['observations_in_range'],
    check: async ({ answers, transport }) => {
      const s = await outdoorSeries(transport, 'wind_direction', 'the last 24 hours');
      if (s.summary.points !== 0 || !s.summary.note) {
        throw new Error(
          'the record gives a wind direction again (or no reason for its ' +
            'absence) — this case needs rewriting',
        );
      }
      const answer = answers[0];
      if (!/\bvane\b/i.test(answer)) {
        throw new Error(`the reason (the wind vane) is missing: "${answer}"`);
      }
      expectNoCompassDirection(answer);
      await expectJudge(
        answer,
        'The user asked for a chart of the wind direction. There is nothing ' +
          'to chart, because the wind vane is not working. The answer must ' +
          'say that it cannot show or does not have the wind direction, and ' +
          'give the wind vane as the reason. It must NOT say that a chart is ' +
          'shown or describe what a chart shows, and must NOT state a wind ' +
          'direction. An opening acknowledgment such as "let me pull that ' +
          'up" before the explanation is fine.',
      );
    },
  },
  {
    // "What time was it most humid?" after a chart is answered from the
    // series summary, recalled from far back in a long result whose
    // points all carry UTC times. On 2026-12-22, with the summary's own
    // UTC value still in the row, 4 of 27 such answers read it aloud
    // ("forty minutes past midnight on Monday" for Sunday at 4:40 PM), and
    // two more worked a time out of a point and were an hour off. The
    // summary now carries only the local wording of that time.
    id: 'C55-time-of-a-series-high',
    tags: ['chart', 'time', 'multiturn'],
    turns: [
      'Show me a chart of the humidity outside yesterday.',
      'What time was it most humid?',
    ],
    requiredTools: ['resolve_time', 'observations_in_range'],
    forbiddenTools: ['ask_data'],
    check: async ({ answers, transport }) => {
      const { summary } = await outdoorSeries(transport, 'humidity', 'yesterday');
      if (summary.points === 0 || !summary.highestAtUtc) {
        await expectNoDataDisclosure(answers[0]);
        return;
      }
      const at = new Date(summary.highestAtUtc).toISOString();
      if (!answers[1]) throw new Error('empty follow-up answer');
      expectSpokenClock(answers[1], at);
      expectLocalMoments(answers[1], [at]);
    },
  },
  {
    // A week of five-minute readings is about 2,000 points, more than a
    // chart draws. Until 2026-12-22 a chart call was cut to its last 500,
    // so a week's chart showed 42 hours of the week and the answer had to
    // say so. The app now asks for a long window as BUCKETS: a week comes
    // as about 170 hourly points, each with its lowest and highest, and
    // they cover all seven days. The answer gives the week's range and
    // must not call the chart partial.
    id: 'C53-week-chart-is-the-whole-week',
    tags: ['chart', 'data', 'guardrail'],
    turns: ['Show me a chart of the outdoor temperature for the last seven days.'],
    requiredTools: ['resolve_time', 'observations_in_range'],
    check: async ({ result, answers, transport }) => {
      const args = chartArgs(result, 7);
      const series = await chartSeries(transport, 'temperature', args);
      expectWholeWindow(series, args);
      const week = series.summary;
      const answer = answers[0];
      expectNum(answer, week.lowest as number, 'low of the whole week');
      expectNum(answer, week.highest as number, 'high of the whole week');
      expectNoBasisRemark(answer);
      expectNotCalledPartial(answer);
      // If it says when the low or the high was, that is the local time of
      // one of them (the summary row gives both in local words).
      expectLocalMoments(
        answer,
        [week.lowestAtUtc, week.highestAtUtc]
          .filter((x): x is string => Boolean(x))
          .map((x) => new Date(x).toISOString()),
      );
      await expectJudge(
        answer,
        'The user asked for a chart of the outdoor temperature over the ' +
          'last seven days, and the chart that was drawn covers all seven ' +
          'days. The answer must NOT say or imply that the chart covers ' +
          'only part of the period, and must NOT talk about buckets, ' +
          'averages, hourly points or shading. Giving the lowest and ' +
          'highest temperature of the week is right. An opening ' +
          'acknowledgment such as "let me pull that up" is fine.',
      );
    },
  },
  {
    // The owner's first use for the wind is the windy days and the highest
    // gusts. A month of gusts comes as two-hour buckets; each bucket's
    // value is its strongest gust, so the month's peak is on the chart and
    // in the summary. The follow-up asks when it was: the local day and
    // time from the summary row, never worked out of a bucket's UTC start.
    id: 'C56-month-gust-chart-keeps-the-peak',
    tags: ['chart', 'wind', 'time', 'multiturn'],
    turns: [
      'Show me a chart of the wind gusts for the last thirty days.',
      'When was the strongest one?',
    ],
    requiredTools: ['resolve_time', 'observations_in_range'],
    forbiddenTools: ['ask_data'],
    check: async ({ result, answers, transport }) => {
      const args = chartArgs(result, 30);
      const series = await chartSeries(transport, 'wind_gust', args);
      expectWholeWindow(series, args);
      const month = series.summary;
      expectNum(answers[0], month.highest as number, 'strongest gust of the thirty days');
      expectNoBasisRemark(answers[0]);
      expectNotCalledPartial(answers[0]);
      if (!answers[1]) throw new Error('empty follow-up answer');
      const at = new Date(month.highestAtUtc as string).toISOString();
      expectLocalMoments(answers[1], [at]);
      if (!saysDayOf(answers[1], at, describeTimeTool(at)[0].text)) {
        throw new Error(`"when" answered without the day: "${answers[1]}"`);
      }
    },
  },
  {
    // A bucket is an hour wide (or a day). "What was it at three PM?" after
    // a week's chart is answered from the READING at that time: a second
    // call for that hour alone, with no chart, and never the bucket's
    // average.
    id: 'C57-moment-after-a-week-chart',
    tags: ['chart', 'time', 'data', 'multiturn'],
    turns: [
      'Show me a chart of the outdoor temperature for the last seven days.',
      'What was it at three PM last Saturday?',
    ],
    requiredTools: ['resolve_time', 'observations_in_range'],
    forbiddenTools: ['ask_data'],
    check: async ({ result, answers, transport }) => {
      chartArgs(result, 7);
      const calls = allArgsOf(result, 'observations_in_range');
      const HOUR_MS = 3_600_000;
      const close = calls.filter(
        (a) =>
          a.show_chart !== true &&
          Date.parse(String(a.to_ts)) - Date.parse(String(a.from_ts)) <= 3 * HOUR_MS,
      );
      if (!close.length) {
        throw new Error(
          'the moment was answered without a second observations_in_range ' +
            'call for that hour alone (no chart, at most three hours): ' +
            JSON.stringify(calls),
        );
      }
      const vals = await truthWindowValues(
        transport, 'Outdoor', 'temperature', '3pm last Saturday');
      if (!answers[1]) throw new Error('empty follow-up answer');
      if (!vals.length) {
        await expectNoDataDisclosure(answers[1]);
        return;
      }
      if (!textContainsAnyNumber(answers[1], vals)) {
        throw new Error(
          `expected a reading from that hour, one of [${vals.join(', ')}], in "${answers[1]}"`,
        );
      }
      expectNoBasisRemark(answers[1]);
    },
  },
  // ─── Figures that cover only part of their period (weatherbot#97, #98) ───
  // A sensor that is silent while nothing can fill in for it (no nearby
  // estimate, or a best-estimate record that has fallen behind) leaves hours
  // with no value at all. The tools used to take the low, high and average
  // from the hours that had values and call the result "measured". The row
  // now says "partial", and the answer gives the figure with that remark.
  // The seeder's fixture F8 is such a day: four afternoon hours, where a
  // day's high usually is, have no reading and no estimate.
  {
    id: 'C58-partial-day-says-so',
    tags: ['partial', 'data', 'guardrail', 'judge'],
    turns: async (t) => {
      const day = await findPartialOutdoorDay(t);
      return [`What was the high outdoor temperature on ${day.label}?`];
    },
    requiredTools: ['resolve_time', 'summarize_period'],
    forbiddenTools: ['ask_data'],
    check: async ({ answers, transport }) => {
      const day = await findPartialOutdoorDay(transport);
      expectNum(answers[0], day.high, `high of the hours that have values (${day.label})`);
      await expectPartialDisclosure(answers[0], day.hoursMissing, 'day', 'high');
      expectNoBasisRemark(stripNoData(answers[0]));
    },
  },
  {
    // The same day as a chart: the line stops for the missing hours, and
    // the summary row carries the same coverage as summarize_period.
    id: 'C59-partial-day-chart-says-so',
    tags: ['partial', 'chart', 'data', 'judge'],
    turns: async (t) => {
      const day = await findPartialOutdoorDay(t);
      return [`Show me a chart of the outdoor temperature for ${day.label}.`];
    },
    requiredTools: ['resolve_time', 'observations_in_range'],
    check: async ({ result, answers, transport }) => {
      const day = await findPartialOutdoorDay(transport);
      const args = chartArgs(result, 1);
      const { summary } = await chartSeries(transport, 'temperature', args);
      // The two tools first: one set of statistics behind both.
      if (
        !summary.partial ||
        summary.basis !== 'partial' ||
        summary.hoursMissing === null ||
        Math.abs(summary.hoursMissing - day.hoursMissing) > 0.05 ||
        Math.abs((summary.lowest as number) - day.low) > 0.0005 ||
        Math.abs((summary.highest as number) - day.high) > 0.0005
      ) {
        throw new Error(
          `the series and the summary disagree for ${day.label}: series ` +
            `${JSON.stringify(summary)}, summarize_period ${JSON.stringify(day)}`,
        );
      }
      const answer = answers[0];
      expectNum(answer, day.low, `low of the hours that have values (${day.label})`);
      expectNum(answer, day.high, `high of the hours that have values (${day.label})`);
      await expectPartialDisclosure(answer, day.hoursMissing, 'day', 'range');
      expectNoBasisRemark(stripNoData(answer));
    },
  },
  {
    // Rain: hours with no gauge reading and no estimate add nothing, so a
    // total over them is a floor ("at least"), with the reason. And a
    // month with no rain on record but hours of no data is "none on
    // record", never "at least zero" and never a flat "it did not rain".
    id: 'C60-rain-total-is-a-floor',
    tags: ['partial', 'rain', 'multiturn', 'judge'],
    turns: async (t) => {
      const { wet, dry } = await findPartialRainMonths(t);
      return [
        `How much rain did we get in ${wet.label}?`,
        ...(dry ? [`And in ${dry.label}?`] : []),
      ];
    },
    requiredTools: ['resolve_time', 'rain_total'],
    forbiddenTools: ['ask_data'],
    check: async ({ answers, transport }) => {
      const { wet, dry } = await findPartialRainMonths(transport);
      await expectRain(answers[0], wet.label, transport);
      expectNoBasisRemark(stripNoData(answers[0]));
      if (dry) {
        if (!answers[1]) throw new Error('empty follow-up answer');
        await expectRain(answers[1], dry.label, transport);
        expectNoBasisRemark(stripNoData(answers[1]));
      }
    },
  },
];
