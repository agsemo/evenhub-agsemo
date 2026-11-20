import { instantToLocalDue, isKnownTimezone, localDueToInstant, zoneOffsetMs } from './proposal.ts';

/**
 * Date resolution for due dates.
 *
 * The input is untrusted request text. Only time expressions are taken from it, everything else is
 * ignored. The output is either an absolute instant with the time zone it was read in, nothing at all,
 * or a request to ask the user. A date is never filled by a guess:
 *
 * - "today", "tomorrow" and weekday names count from the local calendar date of the source message in
 *   the owner's time zone, not from the server's date and not from UTC.
 * - A time that is already behind the server clock is never moved to tomorrow. It is a clarification.
 * - A bare clock hour without am or pm ("at four") is read with the office-hours rule below. When the
 *   rule does not give exactly one answer, it is a clarification.
 * - A wall time that does not exist (clocks going forward) is a clarification. A wall time that exists
 *   twice (clocks going back) takes the earlier instant, as localDueToInstant does.
 */

/**
 * Office-hours rule for a bare hour. The hour 1 to 12 has two readings (h and h + 12). It is resolved
 * only when exactly one reading lies in 08:00 to 18:59, so "at four" is 16:00 and "at nine" is 09:00,
 * while "at seven" (07:00 or 19:00, both outside) stays ambiguous. A word like "tonight", "morning",
 * "afternoon", "evening" or an explicit am or pm decides it before the rule is consulted.
 */
export const OFFICE_HOURS = { startHour: 8, endHourExclusive: 19 } as const;

/** Time of day of a date without a time, and of "end of day": the last minute, as for date-only dues. */
const END_OF_DAY_MINUTES = 23 * 60 + 59;
const MAX_OFFSET_DAYS = 366;

export type DueClarificationReason =
  | 'TIME_PASSED'
  | 'AMBIGUOUS_TIME'
  | 'AMBIGUOUS_DATE'
  | 'CONFLICTING'
  | 'INVALID'
  | 'NONEXISTENT_TIME';

export type DueResolution =
  | {
      kind: 'absolute';
      /** UTC instant, `YYYY-MM-DDTHH:mm:ss.sssZ`. */
      dueAt: string;
      /** IANA zone the expression was read in. */
      timezone: string;
      /** Full date, time and zone, for example `Nov 23, 2026, 16:00 UTC+01:00 (Europe/Berlin)`. */
      label: string;
    }
  | { kind: 'none' }
  | { kind: 'needs_clarification'; reason: DueClarificationReason };

export interface ResolveDueInput {
  /** A phrase ("at four"), an extracted expression or a whole request. Only time expressions are read. */
  text: string;
  /** When the source message was written (UTC). "today" is the local date of this instant. */
  eventAt: string | Date | number;
  /** Verified owner time zone. Unknown or missing falls back to `defaultTimezone`. */
  timezone?: string | null;
  /** The server's DEFAULT_TIMEZONE. An unknown value falls back to UTC. */
  defaultTimezone?: string | null;
  /** Server time. An expression at or before it is never resolved. */
  now: string | Date | number;
}

/** What an item stores about its due date. */
export type ItemDue =
  | { status: 'NONE' }
  | { status: 'SET'; at: string; timezone: string }
  | { status: 'NEEDS_CLARIFICATION'; reason: DueClarificationReason; timezone: string };

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function utcOffsetLabel(offsetMs: number): string {
  const sign = offsetMs < 0 ? '-' : '+';
  const minutes = Math.abs(Math.round(offsetMs / 60_000));
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  return `UTC${sign}${hh}:${mm}`;
}

/** Full date, time and zone of an instant: `Nov 23, 2026, 16:00 UTC+01:00 (Europe/Berlin)`. */
export function formatDueLabel(instant: string, timezone: string): string {
  const local = instantToLocalDue(instant, timezone);
  const [date, time] = local.split('T') as [string, string];
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const offset = utcOffsetLabel(zoneOffsetMs(Date.parse(instant), timezone));
  return `${MONTHS_SHORT[month - 1]} ${day}, ${year}, ${time.slice(0, 5)} ${offset} (${timezone})`;
}

/** A short sentence for the user about why a time could not be resolved. */
export function describeClarification(reason: DueClarificationReason): string {
  switch (reason) {
    case 'TIME_PASSED':
      return 'That time has already passed.';
    case 'AMBIGUOUS_TIME':
      return 'The time of day is ambiguous.';
    case 'AMBIGUOUS_DATE':
      return 'The date is ambiguous.';
    case 'CONFLICTING':
      return 'The request names more than one date or time.';
    case 'INVALID':
      return 'The date or time is not valid.';
    case 'NONEXISTENT_TIME':
      return 'That time does not exist on that day because of a clock change.';
  }
}

// ---------------------------------------------------------------------------
// Calendar helpers on plain local dates
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;

function dayNumber(year: number, month: number, day: number): number {
  return Math.round(Date.UTC(year, month - 1, day) / DAY_MS);
}

function fromDayNumber(days: number): { year: number; month: number; day: number } {
  const date = new Date(days * DAY_MS);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

/** 0 is Monday, 6 is Sunday. */
function mondayIndex(days: number): number {
  return (new Date(days * DAY_MS).getUTCDay() + 6) % 7;
}

function isRealDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// ---------------------------------------------------------------------------
// Scanning the text for time expressions
// ---------------------------------------------------------------------------

type DayPart = 'am' | 'pm';

type DateToken =
  | { kind: 'today' }
  | { kind: 'tomorrow' }
  | { kind: 'dayAfterTomorrow' }
  | { kind: 'inDays'; days: number }
  | { kind: 'weekday'; monday: number; modifier: 'this' | 'next' | null }
  | { kind: 'calendar'; year: number | null; month: number; day: number };

interface ClockToken {
  hour: number;
  minute: number;
  meridiem: DayPart | null;
  /** The hour is written in 24-hour form: 13 and above, or with a leading zero. */
  twentyFour: boolean;
}

interface Scan {
  dates: DateToken[];
  clocks: ClockToken[];
  noon: boolean;
  endOfDay: boolean;
  /** Part-of-day words and "tonight". */
  hints: DayPart[];
  tonight: boolean;
  /** A part-of-day word was used. Without a clock time it names no time. */
  partOfDay: boolean;
  /** Offsets of "in 2 hours": instants counted from the source message. */
  offsetsMs: number[];
  /** Exact instants written with an offset or Z. */
  exact: number[];
  ambiguousTime: boolean;
  /** A date was named without enough to pin it: "next week", "12/11", "the 30th". */
  ambiguousDate: boolean;
  /** Two parts of the text cannot both be true: "Monday the 30th". */
  conflicting: boolean;
  invalid: boolean;
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};
const WORD_HOURS = Object.keys(NUMBER_WORDS).join('|');

const MONTH_NAMES: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sept: 9,
  sep: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};
const MONTH_ALT =
  'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec';
/** "may" is also a verb: "4 may be late" is not a date. */
const MAY_GUARD = '(?!\\s+(?:be|not|have|need|also|want|take|come|go|get|think|require|result|already|still|help)\\b)';

/** What may stand before "may 4" for it to be a date: a preposition of time, or the start of a sentence. */
const MAY_DATE_CONTEXT = /(?:^|[.!?,;:(]|\b(?:on|by|before|until|till|due|from|since|after|through|of|and|to))$/;

/** What may follow "may 4" for it to be a date: the end, punctuation, a time word. "may 4 people" is no date. */
const MAY_DATE_FOLLOW = /^\s*(?:$|[.,;:!?)\]]|(?:at|by|before|please|pls|thanks|and|or|in|for|sharp|latest|am|pm|noon|eod)\b)/;

const WEEKDAYS: Record<string, number> = {
  monday: 0,
  mon: 0,
  tuesday: 1,
  tues: 1,
  tue: 1,
  wednesday: 2,
  wed: 2,
  thursday: 3,
  thurs: 3,
  thur: 3,
  thu: 3,
  friday: 4,
  fri: 4,
  saturday: 5,
  sunday: 6,
};

/** What may follow a bare hour like "at 4". Anything else ("at 4 people") is not a time. */
const BARE_HOUR_FOLLOW =
  "(?=\\s*(?:$|[.,;:!?)\\]]|\\b(?:today|tonight|tomorrow|sharp|please|pls|thanks|on|in|this|next|and|or|latest|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b))";

function emptyScan(): Scan {
  return {
    dates: [],
    clocks: [],
    noon: false,
    endOfDay: false,
    hints: [],
    tonight: false,
    partOfDay: false,
    offsetsMs: [],
    exact: [],
    ambiguousTime: false,
    ambiguousDate: false,
    conflicting: false,
    invalid: false,
  };
}

function scanExpressions(source: string): Scan {
  const scan = emptyScan();
  let s = ` ${source.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ')} `;

  /** Runs `on` for every match. A match whose handler returns false stays in the text. */
  function take(re: RegExp, on: (m: RegExpMatchArray) => boolean | void): void {
    const found = [...s.matchAll(re)];
    for (const m of found) {
      if (on(m) === false) continue;
      const at = m.index ?? 0;
      s = s.slice(0, at) + ' '.repeat(m[0].length) + s.slice(at + m[0].length);
    }
  }

  const pushPart = (word: string): void => {
    scan.partOfDay = true;
    scan.hints.push(word === 'morning' ? 'am' : 'pm');
  };

  // ISO date, optionally with a time and an offset: 2026-11-27, 2026-11-27T16:00, 2026-11-27 16:00:00Z
  take(
    /(?<![\d-])(\d{4})-(\d{2})-(\d{2})(?:(?:t|\s+(?:at\s+)?)(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*(z|[+-]\d{2}:?\d{2})?)?(?![\d-])/g,
    (m) => {
      const [, y, mo, d, h, mi, zone] = m;
      const year = Number(y);
      const month = Number(mo);
      const day = Number(d);
      if (!isRealDate(year, month, day)) {
        scan.invalid = true;
        return;
      }
      if (h !== undefined && mi !== undefined && zone !== undefined) {
        const hour = Number(h);
        const minute = Number(mi);
        if (hour > 23 || minute > 59) {
          scan.invalid = true;
          return;
        }
        let offsetMin = 0;
        if (zone !== 'z') {
          const sign = zone.startsWith('-') ? -1 : 1;
          const digits = zone.slice(1).replace(':', '');
          offsetMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
        }
        scan.exact.push(Date.UTC(year, month - 1, day, hour, minute) - offsetMin * 60_000);
        return;
      }
      scan.dates.push({ kind: 'calendar', year, month, day });
      if (h !== undefined && mi !== undefined) {
        scan.clocks.push({ hour: Number(h), minute: Number(mi), meridiem: null, twentyFour: true });
      }
    },
  );

  // Month name first: "nov 27", "november 27th, 2026".
  take(
    new RegExp(`\\b(${MONTH_ALT})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?![\\d:])(?!\\s*(?:am|pm)\\b)(?:,?\\s*(20\\d{2})\\b)?`, 'g'),
    (m) => {
      const month = MONTH_NAMES[m[1]!]!;
      // "may" is also a verb: "we may 4 people" is no date. It counts only where a date is expected.
      if (m[1] === 'may') {
        const before = s.slice(0, m.index ?? 0).trimEnd();
        const after = s.slice((m.index ?? 0) + m[0].length);
        if (!MAY_DATE_CONTEXT.test(before) || !MAY_DATE_FOLLOW.test(after)) return false;
      }
      const day = Number(m[2]);
      scan.dates.push({ kind: 'calendar', year: m[3] === undefined ? null : Number(m[3]), month, day });
    },
  );

  // Day first: "27 nov", "27th of november 2026".
  take(
    new RegExp(`(?<![\\d:.])\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_ALT})\\b\\.?${MAY_GUARD}(?:,?\\s*(20\\d{2})\\b)?`, 'g'),
    (m) => {
      const month = MONTH_NAMES[m[2]!]!;
      scan.dates.push({ kind: 'calendar', year: m[3] === undefined ? null : Number(m[3]), month, day: Number(m[1]) });
    },
  );

  // Dotted day.month.year is read day first: "25.12.2026".
  take(/(?<![\d.])(\d{1,2})\.(\d{1,2})\.(20\d{2})(?![\d.])/g, (m) => {
    const day = Number(m[1]);
    const month = Number(m[2]);
    const year = Number(m[3]);
    if (!isRealDate(year, month, day)) scan.invalid = true;
    else scan.dates.push({ kind: 'calendar', year, month, day });
  });

  // Slashed dates: "12/25" can only be month first, "25/12" only day first, "3/4" is both.
  take(
    /(?<![\d/.:-])(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\d/:.])(?!\s*(?:hours?|hrs?|mins?|minutes?|days?|weeks?|%|of\b))/g,
    (m) => {
      const a = Number(m[1]);
      const b = Number(m[2]);
      const year = m[3] === undefined ? null : m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      if (a > 12 && b > 12) {
        scan.invalid = true;
        return;
      }
      if (a <= 12 && b <= 12 && a !== b) {
        scan.ambiguousDate = true;
        return;
      }
      const [month, day] = a > 12 ? [b, a] : b > 12 ? [a, b] : [a, b];
      if (year !== null && !isRealDate(year, month, day)) scan.invalid = true;
      else scan.dates.push({ kind: 'calendar', year, month, day });
    },
  );

  // Offsets: "in 2 hours", "in half an hour", "in 3 days".
  take(
    new RegExp(`\\bin\\s+(half an|an|a|${WORD_HOURS}|\\d{1,3})\\s+(minutes?|mins?|hours?|hrs?|days?|weeks?)\\b`, 'g'),
    (m) => {
      const amountText = m[1]!;
      const unit = m[2]!;
      const half = amountText === 'half an';
      const amount = half ? 0.5 : amountText === 'a' || amountText === 'an' ? 1 : (NUMBER_WORDS[amountText] ?? Number(amountText));
      if (half && !unit.startsWith('h')) {
        scan.invalid = true;
        return;
      }
      if (unit.startsWith('d') || unit.startsWith('w')) {
        const days = amount * (unit.startsWith('w') ? 7 : 1);
        if (!Number.isInteger(days) || days < 1 || days > MAX_OFFSET_DAYS) scan.invalid = true;
        else scan.dates.push({ kind: 'inDays', days });
        return;
      }
      const ms = amount * (unit.startsWith('h') ? 3_600_000 : 60_000);
      if (!(ms >= 60_000) || ms > MAX_OFFSET_DAYS * DAY_MS) scan.invalid = true;
      else scan.offsetsMs.push(ms);
    },
  );

  // End of day, noon, midnight.
  take(/\b(?:end of (?:the )?(?:business )?day|eod|cob|close of business)\b/g, () => {
    scan.endOfDay = true;
  });
  take(/\bnoon\b/g, () => {
    scan.noon = true;
  });
  take(/\bmidnight\b/g, () => {
    scan.ambiguousTime = true;
  });

  // Hour with am or pm: "4pm", "4:30 p.m.", "10 am".
  take(/(?<![\d:.\/-])(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b\.?/g, (m) => {
    scan.clocks.push({
      hour: Number(m[1]),
      minute: m[2] === undefined ? 0 : Number(m[2]),
      meridiem: m[3] === 'a' ? 'am' : 'pm',
      twentyFour: false,
    });
  });

  // Hour and minute: "16:00", "by 4:30". A bare "3:2" or an hour without a prefix and a leading digit is not read.
  take(/(?<![\d:.\/-])((?:at|by|before|until|till|around|@)\s*)?(\d{1,2}):(\d{2})(?![\d:])/g, (m) => {
    const hourText = m[2]!;
    if (m[1] === undefined && hourText.length < 2) return false;
    const hour = Number(hourText);
    scan.clocks.push({
      hour,
      minute: Number(m[3]),
      meridiem: null,
      twentyFour: hourText.length === 2 && (hourText.startsWith('0') || hour >= 13),
    });
  });

  // A bare hour after a preposition: "at 4", "by four", "before 16".
  take(
    new RegExp(`\\b(?:at|by|before|until|till|around)\\s*(?:@\\s*)?(\\d{1,2}|${WORD_HOURS})(?:\\s+o'?clock)?${BARE_HOUR_FOLLOW}`, 'g'),
    (m) => {
      const hour = NUMBER_WORDS[m[1]!] ?? Number(m[1]);
      scan.clocks.push({ hour, minute: 0, meridiem: null, twentyFour: hour >= 13 });
    },
  );
  take(new RegExp(`@\\s*(\\d{1,2}|${WORD_HOURS})(?:\\s+o'?clock)?${BARE_HOUR_FOLLOW}`, 'g'), (m) => {
    const hour = NUMBER_WORDS[m[1]!] ?? Number(m[1]);
    scan.clocks.push({ hour, minute: 0, meridiem: null, twentyFour: hour >= 13 });
  });

  // Day words, with an optional part of day: "tomorrow morning".
  take(/\b(today|tonight|tomorrow|day after tomorrow)(?:\s+(?:in the\s+)?(morning|afternoon|evening))?(?!['\w])/g, (m) => {
    switch (m[1]) {
      case 'today':
        scan.dates.push({ kind: 'today' });
        break;
      case 'tonight':
        scan.dates.push({ kind: 'today' });
        scan.tonight = true;
        scan.hints.push('pm');
        break;
      case 'tomorrow':
        scan.dates.push({ kind: 'tomorrow' });
        break;
      default:
        scan.dates.push({ kind: 'dayAfterTomorrow' });
    }
    if (m[2] !== undefined) pushPart(m[2]);
  });

  // "sat" and "sun" are words too: they count after a preposition or "this" and "next".
  take(/\b(?:(this|next)\s+|(?:by|on|before|until|till)\s+)(sat|sun)\b(?!['\w])/g, (m) => {
    scan.dates.push({
      kind: 'weekday',
      monday: m[2] === 'sat' ? 5 : 6,
      modifier: m[1] === undefined ? null : (m[1] as 'this' | 'next'),
    });
  });

  // A period without a day: "by next week", "by the end of the month". Not a date: ask.
  take(/\b(?:by|before|until|till|due)\s+(?:the\s+)?(?:end of\s+)?(?:(?:this|next|the)\s+)?(?:week|month|weekend|year)\b(?!['\w])/g, () => {
    scan.ambiguousDate = true;
  });
  take(/\bend of (?:the |this |next )?(?:week|month|year)\b/g, () => {
    scan.ambiguousDate = true;
  });

  // Weekday names: "friday", "on monday", "next friday".
  take(
    new RegExp(`\\b(?:(this|next)\\s+)?(${Object.keys(WEEKDAYS).sort((a, b) => b.length - a.length).join('|')})\\b(?!['\\w])`, 'g'),
    (m) => {
      scan.dates.push({
        kind: 'weekday',
        monday: WEEKDAYS[m[2]!]!,
        modifier: m[1] === undefined ? null : (m[1] as 'this' | 'next'),
      });
    },
  );

  // A day of the month without a month: "by the 30th", "Monday the 30th". Not a date: ask.
  take(
    /\b(?:(on|by|before|until|till)\s+)?the\s+(\d{1,2})(?:st|nd|rd|th)\b(?!\s+(?:floor|time|place|grade|row|edition|century|street|avenue|version|anniversary|of\s+the))/g,
    (m) => {
      const weekday = scan.dates.some((token) => token.kind === 'weekday');
      if (m[1] === undefined && !weekday) return false;
      if (weekday) scan.conflicting = true;
      else scan.ambiguousDate = true;
    },
  );

  // "this morning" is today. "in the evening" only gives the part of day.
  take(/\b(this|in the)\s+(morning|afternoon|evening)\b/g, (m) => {
    pushPart(m[2]!);
    if (m[1] === 'this') scan.dates.push({ kind: 'today' });
  });

  // "at 4 or 5" names two times.
  if (/\b(?:at|by)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s+or\s+\d/.test(source.toLowerCase())) scan.ambiguousTime = true;

  return scan;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

function toMs(value: string | Date | number): number {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError('invalid time');
  return ms;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

type Minutes = { ok: true; minutes: number } | { ok: false; reason: DueClarificationReason };

/** A clock time that says which half of the day it is must agree with a part-of-day word. */
function againstHint(minutes: number, hint: DayPart | null): Minutes {
  if (hint === 'am' && minutes >= 12 * 60) return { ok: false, reason: 'CONFLICTING' };
  if (hint === 'pm' && minutes < 12 * 60) return { ok: false, reason: 'CONFLICTING' };
  return { ok: true, minutes };
}

function clockMinutes(clock: ClockToken, hint: DayPart | null, tonight: boolean): Minutes {
  const { hour, minute, meridiem } = clock;
  if (minute > 59 || hour > 23) return { ok: false, reason: 'INVALID' };
  if (meridiem !== null) {
    if (hour < 1 || hour > 12) return { ok: false, reason: 'INVALID' };
    return againstHint(((hour % 12) + (meridiem === 'pm' ? 12 : 0)) * 60 + minute, hint);
  }
  if (clock.twentyFour) return againstHint(hour * 60 + minute, hint);
  if (hour < 1 || hour > 12) return hour === 0 ? { ok: true, minutes: minute } : { ok: false, reason: 'INVALID' };
  if (hint !== null) {
    // "tonight at 12" could be noon or midnight.
    if (tonight && (hour === 12 || hour < 6)) return { ok: false, reason: 'AMBIGUOUS_TIME' };
    const hour24 = hint === 'am' ? hour % 12 : hour === 12 ? 12 : hour + 12;
    return { ok: true, minutes: hour24 * 60 + minute };
  }
  const readings = hour === 12 ? [12, 0] : [hour, hour + 12];
  const inOffice = readings.filter((h) => h >= OFFICE_HOURS.startHour && h < OFFICE_HOURS.endHourExclusive);
  if (inOffice.length !== 1) return { ok: false, reason: 'AMBIGUOUS_TIME' };
  return { ok: true, minutes: inOffice[0]! * 60 + minute };
}

function chooseZone(timezone: string | null | undefined, fallback: string | null | undefined): string {
  if (typeof timezone === 'string' && timezone !== '' && isKnownTimezone(timezone)) return timezone;
  if (typeof fallback === 'string' && fallback !== '' && isKnownTimezone(fallback)) return fallback;
  return 'UTC';
}

const clarify = (reason: DueClarificationReason): DueResolution => ({ kind: 'needs_clarification', reason });

/**
 * Resolves the time expressions of `text` to one absolute due instant. See the file header for the
 * rules. The result never depends on anything but the arguments.
 */
export function resolveDue(input: ResolveDueInput): DueResolution {
  const timezone = chooseZone(input.timezone, input.defaultTimezone);
  const nowMs = toMs(input.now);
  const eventMs = toMs(input.eventAt);
  const scan = scanExpressions(input.text);

  const hasDate = scan.dates.length > 0;
  const hasClock = scan.clocks.length > 0 || scan.noon || scan.endOfDay;
  const hasOffset = scan.offsetsMs.length > 0;
  const hasExact = scan.exact.length > 0;
  if (!hasDate && !hasClock && !hasOffset && !hasExact && !scan.partOfDay && !scan.ambiguousTime && !scan.ambiguousDate && !scan.conflicting && !scan.invalid) {
    return { kind: 'none' };
  }
  if (scan.invalid) return clarify('INVALID');
  if (scan.conflicting) return clarify('CONFLICTING');
  if (scan.ambiguousDate) return clarify('AMBIGUOUS_DATE');

  const done = (instantMs: number): DueResolution => {
    if (instantMs <= nowMs) return clarify('TIME_PASSED');
    const dueAt = new Date(instantMs).toISOString();
    return { kind: 'absolute', dueAt, timezone, label: formatDueLabel(dueAt, timezone) };
  };

  // Instants stand alone: they cannot be combined with a date or a clock time.
  if (hasOffset || hasExact) {
    if (hasDate || hasClock || scan.partOfDay || scan.offsetsMs.length + scan.exact.length > 1) return clarify('CONFLICTING');
    if (scan.ambiguousTime) return clarify('AMBIGUOUS_TIME');
    if (hasOffset) return done(Math.floor((eventMs + scan.offsetsMs[0]!) / 60_000) * 60_000);
    return done(scan.exact[0]!);
  }

  // The local date of the source message.
  const [eventDate] = instantToLocalDue(new Date(eventMs).toISOString(), timezone).split('T') as [string];
  const [ey, em, ed] = eventDate.split('-').map(Number) as [number, number, number];
  const today = dayNumber(ey, em, ed);

  // Date.
  const days = new Set<number>();
  const weekdays = scan.dates.filter((token) => token.kind === 'weekday');
  for (const token of scan.dates) {
    switch (token.kind) {
      case 'today':
        days.add(today);
        break;
      case 'tomorrow':
        days.add(today + 1);
        break;
      case 'dayAfterTomorrow':
        days.add(today + 2);
        break;
      case 'inDays':
        days.add(today + token.days);
        break;
      case 'calendar': {
        const year = token.year ?? ey;
        if (!isRealDate(year, token.month, token.day)) return clarify('INVALID');
        days.add(dayNumber(year, token.month, token.day));
        break;
      }
      case 'weekday': {
        const todayIndex = mondayIndex(today);
        if (token.modifier === 'next') {
          days.add(today - todayIndex + 7 + token.monday);
        } else if (token.modifier === 'this') {
          days.add(today - todayIndex + token.monday);
        } else {
          const ahead = (token.monday - todayIndex + 7) % 7;
          // The same weekday as the source message could mean today or a week later.
          if (ahead === 0 && scan.dates.length === weekdays.length) return clarify('AMBIGUOUS_DATE');
          days.add(today + ahead);
        }
        break;
      }
    }
  }
  if (days.size > 1) return clarify('CONFLICTING');

  // Time of day.
  const hints = new Set(scan.hints);
  if (hints.size > 1) return clarify('CONFLICTING');
  const hint = hints.size === 1 ? [...hints][0]! : null;
  const minutesOfDay = new Set<number>();
  if (scan.ambiguousTime) return clarify('AMBIGUOUS_TIME');
  for (const clock of scan.clocks) {
    const result = clockMinutes(clock, hint, scan.tonight);
    if (!result.ok) return clarify(result.reason);
    minutesOfDay.add(result.minutes);
  }
  if (scan.noon) minutesOfDay.add(12 * 60);
  if (scan.endOfDay) minutesOfDay.add(END_OF_DAY_MINUTES);
  if (minutesOfDay.size > 1) return clarify('CONFLICTING');
  if (minutesOfDay.size === 0 && scan.partOfDay) return clarify('AMBIGUOUS_TIME');
  const minutes = minutesOfDay.size === 1 ? [...minutesOfDay][0]! : END_OF_DAY_MINUTES;

  // A time without a date is today's. If today's time is behind us it is not tomorrow's.
  const day = days.size === 1 ? [...days][0]! : today;
  const { year, month, day: dom } = fromDayNumber(day);
  const local = `${pad(year, 4)}-${pad(month)}-${pad(dom)}T${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}:00`;
  let instant: string;
  try {
    instant = localDueToInstant(local, timezone);
  } catch {
    return clarify('INVALID');
  }
  if (instantToLocalDue(instant, timezone) !== local) return clarify('NONEXISTENT_TIME');
  return done(Date.parse(instant));
}

/** The stored form of a resolution. A resolution without a due expression stores no due date. */
export function itemDueFromResolution(resolution: DueResolution, timezone: string): ItemDue {
  switch (resolution.kind) {
    case 'absolute':
      return { status: 'SET', at: resolution.dueAt, timezone: resolution.timezone };
    case 'needs_clarification':
      return { status: 'NEEDS_CLARIFICATION', reason: resolution.reason, timezone };
    case 'none':
      return { status: 'NONE' };
  }
}
