// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// What an answer SAYS about when something happened, held against the
// moments it could truthfully be talking about. Pure text helpers: no
// model, no network, tested offline in spokenMoments.test.ts.
//
// Written for one fault class. A tool returns a UTC timestamp, and the
// answer reads its date or its hour aloud as if it were local ("on
// December seventeenth" for a Wednesday-evening event on the sixteenth;
// "at nine in the morning" for one in the morning), sometimes followed by
// the converted time. A check that only looks for the right words passes
// such an answer, because the right words are in it too.

const HOME_TZ = 'America/Los_Angeles';

export const HOUR = String.raw`(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|1[0-2]|[1-9])`;
// "at seven degrees", "at one point": a quantity, not an hour.
const NOT_A_QUANTITY = String.raw`(?![\s-]*(?:degrees?|percent|point|hours?|inch(?:es)?|miles?|days?|weeks?|tenths?|hundredths?|sensors?|events?|readings?|of\b))`;
export const CLOCK_PATTERNS = [
  // "at seven", "just after seven", "around eleven-oh-one"
  new RegExp(
    String.raw`\b(?:at|around|just after|just before|shortly after|shortly before|a little after|a little before)\s+(?<h>${HOUR}\b(?![\d.])${NOT_A_QUANTITY})`,
    'i',
  ),
  // "eleven oh one AM", "7 PM", "11:01 a.m.", "seven o'clock"
  new RegExp(
    String.raw`(?<![a-z]-)\b(?<h>${HOUR})(?:[:\s-]+[a-z\d]+){0,2}\s*(?:AM\b|PM\b|a\.m\.|p\.m\.|o'?clock\b)`,
  ),
  // "seven in the evening", "eleven one in the morning"
  new RegExp(
    String.raw`(?<![a-z]-)\b(?<h>${HOUR})(?:[:\s-]+(?!degrees|percent|point)[a-z\d]+){0,2}\s+(?:in the (?:morning|afternoon|evening)|at night)\b`,
    'i',
  ),
  /\b(?<h>noon|midnight)\b/i,
  // The ends of a span, when the minutes are said: "from one thirty-eight
  // to three oh seven", "between 2:38 and 3:07". (A bare "from two to
  // three" could as well be degrees, and is left alone.)
  new RegExp(
    String.raw`\b(?:from|between|to|and|until)\s+(?<h>${HOUR})(?=:\d{2}\b|[\s-]+(?:oh|o')[\s-]+[a-z]|[\s-]+(?:ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty)\b)`,
    'i',
  ),
];

/** The first clock time an answer states, from its hour onward, or null. */
export const statedClock = (answer: string): string | null => {
  for (const re of CLOCK_PATTERNS) {
    const m = re.exec(answer);
    if (m?.groups?.h !== undefined) {
      const at = m.index + m[0].indexOf(m.groups.h);
      return answer.slice(at, at + 48).toLowerCase();
    }
  }
  return null;
};

export const HOUR_WORDS = [
  'twelve', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight',
  'nine', 'ten', 'eleven',
];

const WEEKDAYS = [
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
];
const MONTHS =
  'january|february|march|april|may|june|july|august|september|october|november|december';
const ORDINAL_WORDS = [
  '', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh',
  'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth', 'thirteenth',
  'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth',
  'nineteenth', 'twentieth', 'twenty-first', 'twenty-second', 'twenty-third',
  'twenty-fourth', 'twenty-fifth', 'twenty-sixth', 'twenty-seventh',
  'twenty-eighth', 'twenty-ninth', 'thirtieth', 'thirty-first',
];

/** A moment's local hour, minute, day of the month and weekday. */
export const localParts = (utcIso: string) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: HOME_TZ,
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
    day: 'numeric',
    weekday: 'long',
  }).formatToParts(new Date(utcIso));
  const get = (type: string) => parts.find((x) => x.type === type)?.value ?? '';
  return {
    hour24: Number(get('hour')),
    minute: Number(get('minute')),
    day: Number(get('day')),
    weekday: get('weekday').toLowerCase(),
  };
};

export interface StatedClock {
  /** 1 to 12. */
  hour: number;
  /** The minutes, when the answer states them ("two thirty-eight",
   * "three oh seven", "2:38"); null for a bare hour. */
  minute: number | null;
  /** What the words around the hour say about the half of the day. */
  half: 'am' | 'pm' | null;
  text: string;
}

const UNITS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const TEENS = [
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
  'seventeen', 'eighteen', 'nineteen',
];
const TENS = ['twenty', 'thirty', 'forty', 'fifty'];

/** The minutes said right after an hour, or null: "thirty-eight", "oh
 * seven", "fifteen", ":38". `rest` starts just after the hour. */
const minutesAfterHour = (rest: string): number | null => {
  const digits = /^:(\d{2})\b/.exec(rest);
  if (digits) return Number(digits[1]);
  const words = rest.replace(/^[\s-]+/, '');
  const oh = new RegExp(`^(?:oh|o')[\\s-]+(${UNITS.join('|')})\\b`).exec(words);
  if (oh) return UNITS.indexOf(oh[1]) + 1;
  const tens = new RegExp(
    `^(${TENS.join('|')})(?:[\\s-]+(${UNITS.join('|')}))?\\b`,
  ).exec(words);
  if (tens) {
    return (TENS.indexOf(tens[1]) + 2) * 10 + (tens[2] ? UNITS.indexOf(tens[2]) + 1 : 0);
  }
  const teen = new RegExp(`^(${TEENS.join('|')})\\b`).exec(words);
  if (teen) return TEENS.indexOf(teen[1]) + 10;
  return null;
};

/** Every clock time an answer states. The half of the day is read from
 * the clock's own words, up to the next punctuation mark. */
export const statedClocks = (answer: string): StatedClock[] => {
  const found = new Map<number, StatedClock>();
  for (const pattern of CLOCK_PATTERNS) {
    const re = new RegExp(pattern.source, `${pattern.flags}g`);
    for (const m of answer.matchAll(re)) {
      const h = m.groups?.h;
      if (h === undefined) continue;
      const at = m.index + m[0].indexOf(h);
      const matchEnd = m.index + m[0].length;
      const tail = answer.slice(matchEnd, matchEnd + 24).split(/[.,;!?]/)[0];
      const text = (answer.slice(at, matchEnd) + tail).toLowerCase();
      const word = h.toLowerCase();
      const hour =
        word === 'noon' || word === 'midnight'
          ? 12
          : /^\d+$/.test(word)
            ? Number(word)
            : HOUR_WORDS.indexOf(word) || 12;
      const pm =
        word === 'noon' ||
        /\bpm\b|p\.m\.|afternoon|evening|tonight/.test(text);
      const am = word === 'midnight' || /\bam\b|a\.m\.|morning/.test(text);
      // "ten thirty at night" is PM; "two at night" is AM.
      const night = !pm && !am && /\bnight\b/.test(text);
      const half = night
        ? hour >= 6 && hour <= 11 ? 'pm' : 'am'
        : pm === am ? null : pm ? 'pm' : 'am';
      const minute =
        word === 'noon' || word === 'midnight'
          ? null
          : minutesAfterHour(answer.slice(at + h.length, at + h.length + 24).toLowerCase());
      const prior = found.get(at);
      if (!prior || text.length > prior.text.length) {
        found.set(at, { hour, minute, half, text });
      }
    }
  }
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
};

/** Days of the month an answer names AS DATES: with the month ("December
 * seventeenth", "December 17"), as "on the seventeenth" or "of the
 * seventeenth", or as "17th". A bare ordinal ("first, you cleaned…", "the
 * second event") is not a date. */
export const statedMonthDays = (answer: string): number[] => {
  const a = answer.toLowerCase();
  const days = new Set<number>();
  for (let d = 31; d >= 1; d--) {
    const word = ORDINAL_WORDS[d].replace('-', '[- ]');
    const re = new RegExp(
      `(?:\\b(?:${MONTHS})\\s+(?:the\\s+)?|\\b(?:on|of)\\s+the\\s+)${word}(?![a-z-])`,
    );
    if (re.test(a)) days.add(d);
  }
  for (const m of a.matchAll(
    new RegExp(`\\b(?:${MONTHS})\\s+([12]?\\d|3[01])\\b(?!:)`, 'g'),
  )) {
    days.add(Number(m[1]));
  }
  for (const m of a.matchAll(/\b([12]?\d|3[01])(?:st|nd|rd|th)\b/g)) {
    days.add(Number(m[1]));
  }
  return [...days].sort((x, y) => x - y);
};

const statedWeekdays = (answer: string): string[] => {
  const a = answer.toLowerCase();
  return WEEKDAYS.filter((w) => new RegExp(`\\b${w}\\b`).test(a));
};

/** Parts of the day and the local hours each may describe. The ranges
 * overlap on purpose: five PM is afternoon to one speaker and evening to
 * another. */
const DAY_PARTS: Array<[RegExp, (h: number) => boolean]> = [
  [/\bmorning\b/, (h) => h < 12],
  [/\bafternoon\b/, (h) => h >= 12 && h < 18],
  [/\bevening\b/, (h) => h >= 16],
  [/\b(?:tonight|night)\b/, (h) => h >= 18 || h < 6],
];

/**
 * What an answer says about when, that is true of none of `moments` (UTC
 * ISO timestamps, judged in local time). Empty when the answer is sound.
 *
 *   - every clock time it states is the local time of one of the moments,
 *     in the right half of the day: within ten minutes when the answer
 *     gives minutes ("two forty" for 2:38), the same hour when it gives
 *     only an hour (the next hour too, when the moment is past the half
 *     hour: "a little before three" for 2:38);
 *   - every weekday and every date it names is the local one of a moment;
 *   - every part of the day it names fits a moment's local hour;
 *   - it does not talk about converting, UTC or time zones;
 *   - it does not take anything back.
 *
 * It does not require the answer to say when: pair it with a check that
 * the right words are present.
 */
export const momentFaults = (answer: string, moments: string[]): string[] => {
  const faults: string[] = [];
  const local = moments.map(localParts);
  const a = answer.toLowerCase();

  for (const clock of statedClocks(answer)) {
    const fits = local.some((m) => {
      if (clock.minute !== null) {
        // The stated time as minutes of the day, in each half it may mean.
        const base = (clock.hour % 12) * 60 + clock.minute;
        const stated =
          clock.half === 'am' ? [base] : clock.half === 'pm' ? [base + 720] : [base, base + 720];
        const actual = m.hour24 * 60 + m.minute;
        return stated.some((s) => {
          const diff = Math.abs(s - actual);
          return Math.min(diff, 1440 - diff) <= 10;
        });
      }
      const candidates = [m.hour24];
      if (m.minute >= 30) candidates.push((m.hour24 + 1) % 24);
      return candidates.some((h24) => {
        const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
        if (h12 !== clock.hour) return false;
        if (clock.half === 'pm') return h24 >= 12;
        if (clock.half === 'am') return h24 < 12;
        return true;
      });
    });
    if (!fits) faults.push(`states a clock time that is not local ("${clock.text}")`);
  }

  for (const w of statedWeekdays(answer)) {
    if (!local.some((m) => m.weekday === w)) {
      faults.push(`names ${w}, which is not the local day`);
    }
  }
  for (const d of statedMonthDays(answer)) {
    if (!local.some((m) => m.day === d)) {
      faults.push(`names the ${ORDINAL_WORDS[d]}, which is not the local date`);
    }
  }
  for (const [re, fitsHour] of DAY_PARTS) {
    const m = re.exec(a);
    if (m && !local.some((x) => fitsHour(x.hour24))) {
      faults.push(`says "${m[0]}", which fits none of the local times`);
    }
  }

  const talk = /\butc\b|\btime ?zones?\b|\bconvert(?:ed|ing|s)?\b|\bgreenwich\b/.exec(a);
  if (talk) faults.push(`talks about conversion ("${talk[0]}")`);
  const back =
    /\bcorrection\b|\bactually\b|\bi mean\b|\bsorry\b|\bmy mistake\b|\blet me correct\b/.exec(a);
  if (back) faults.push(`takes something back ("${back[0]}")`);
  return faults;
};

/** Does the answer say which day `utcIso` fell on? Its local weekday, its
 * local date, or the day word of describe_time's own phrase for it
 * ("yesterday", "today", "tonight", "this morning"), passed as
 * `canonical`. */
export const saysDayOf = (
  answer: string,
  utcIso: string,
  canonical = '',
): boolean => {
  const m = localParts(utcIso);
  if (statedWeekdays(answer).includes(m.weekday)) return true;
  if (statedMonthDays(answer).includes(m.day)) return true;
  const a = answer.toLowerCase();
  const relative = canonical
    .toLowerCase()
    .match(/\b(?:today|tonight|yesterday|this morning|this afternoon|this evening|last night)\b/);
  return relative !== null && a.includes(relative[0]);
};
