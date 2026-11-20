// Conversions between UTC instants and the wall-clock form Notion expects together with a time zone.

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function wallClock(instantMs: number, timeZone: string): WallClock {
  const parts: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(new Date(instantMs))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour!,
    minute: parts.minute!,
    second: parts.second!,
  };
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** `YYYY-MM-DDTHH:mm:ss` for the instant as seen in the zone, without any UTC offset. */
export function toLocalWallTime(instant: string, timeZone: string): string {
  const ms = Date.parse(instant);
  if (Number.isNaN(ms)) throw new RangeError('invalid instant');
  const w = wallClock(ms, timeZone);
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}`;
}

/** The wall clock of the instant in the zone, read as if it were UTC. */
function wallAsUtc(instantMs: number, timeZone: string): number {
  const w = wallClock(instantMs, timeZone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
}

function offsetMs(instantMs: number, timeZone: string): number {
  return wallAsUtc(instantMs, timeZone) - Math.floor(instantMs / 1000) * 1000;
}

/** Date.UTC wraps out-of-range parts (month 13, February 30); a calendar value must not. */
function strictUtc(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number | null {
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms);
  const same =
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day &&
    d.getUTCHours() === hour &&
    d.getUTCMinutes() === minute &&
    d.getUTCSeconds() === second;
  return same ? ms : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const HAS_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/;

/** The UTC instant for a wall-clock reading in a zone, as epoch milliseconds. */
function wallToInstant(wall: number, zone: string): number {
  // The zone's offset a day before and a day after the wall time brackets any single transition.
  const before = offsetMs(wall - DAY_MS, zone);
  const after = offsetMs(wall + DAY_MS, zone);
  const valid = [...new Set([before, after])].map((offset) => wall - offset).filter((instant) => wallAsUtc(instant, zone) === wall);
  // A repeated wall time (clocks going back) has two instants: the first one wins. A wall time inside a
  // spring-forward gap has none: it resolves to the same time after the gap.
  return valid.length > 0 ? Math.min(...valid) : wall - before;
}

/**
 * Notion returns a date start as a plain date, an instant with an offset, or a wall-clock time that
 * belongs to `time_zone`. This returns the UTC instant as `YYYY-MM-DDTHH:mm:ss.sssZ`, or null when
 * the value cannot be read or is not a real calendar value. A plain date has no time of day: it maps
 * to the start of that day in `dateOnlyZone` (UTC by default), so a viewer in that zone sees the same
 * calendar day. A repeated wall time (clocks going back) resolves to its first occurrence.
 */
export function notionStartToUtc(start: unknown, timeZone: unknown, dateOnlyZone: string = 'UTC'): string | null {
  if (typeof start !== 'string') return null;
  const dateOnly = DATE_ONLY.exec(start);
  if (dateOnly !== null) {
    const ms = strictUtc(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]));
    if (ms === null) return null;
    const zone = isValidTimeZone(dateOnlyZone) ? dateOnlyZone : 'UTC';
    return new Date(wallToInstant(ms, zone)).toISOString();
  }
  if (HAS_OFFSET.test(start)) {
    const ms = Date.parse(start);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  const local = LOCAL_DATE_TIME.exec(start);
  if (local === null) return null;
  const zone = typeof timeZone === 'string' && isValidTimeZone(timeZone) ? timeZone : 'UTC';
  const wall = strictUtc(
    Number(local[1]),
    Number(local[2]),
    Number(local[3]),
    Number(local[4]),
    Number(local[5]),
    Number(local[6] ?? '0'),
  );
  if (wall === null) return null;
  return new Date(wallToInstant(wall, zone)).toISOString();
}
