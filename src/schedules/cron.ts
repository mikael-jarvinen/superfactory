// Standard 5-field cron parser and IANA timezone / DST-aware next-due calculator.
// Zero external dependencies: uses Node's built-in ICU via Intl.DateTimeFormat.
import { FactoryError } from "../util.js";

export interface ParsedCron {
  raw: string;
  minutes: Set<number>;
  hours: Set<number>;
  doms: Set<number>;
  months: Set<number>;
  dows: Set<number>;
  hourWildcard: boolean;
  domWildcard: boolean;
  dowWildcard: boolean;
}

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  dow: number; // 0-6 (0 = Sun)
}

const NICKNAMES: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

const WEEKDAY_SHORT: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

const formatters = new Map<string, Intl.DateTimeFormat>();

export function defaultTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function validateTimezone(tz: string): string {
  const trimmed = tz.trim();
  if (!trimmed) throw new FactoryError("timezone must not be empty");
  try {
    getFormatter(trimmed);
  } catch {
    throw new FactoryError(`invalid IANA timezone: ${JSON.stringify(trimmed)}`);
  }
  return trimmed;
}

function getFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = formatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    formatters.set(tz, fmt);
  }
  return fmt;
}

export function zonedParts(date: Date, tz: string): ZonedParts {
  const parts = getFormatter(tz).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const p of parts) {
    switch (p.type) {
      case "year": year = Number(p.value); break;
      case "month": month = Number(p.value); break;
      case "day": day = Number(p.value); break;
      case "hour": hour = Number(p.value); break;
      case "minute": minute = Number(p.value); break;
      case "weekday": dow = WEEKDAY_SHORT[p.value] ?? 0; break;
    }
  }
  if (hour === 24) hour = 0;
  return { year, month, day, hour, minute, dow };
}

export function sameLocalMinute(a: ZonedParts, b: ZonedParts): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day && a.hour === b.hour && a.minute === b.minute;
}

function parseAtom(raw: string, min: number, max: number, names: Record<string, number> | null, allowSevenAsZero: boolean, field: string): number {
  const lower = raw.toLowerCase();
  if (names && lower in names) return names[lower] as number;
  if (!/^\d+$/.test(raw)) throw new FactoryError(`cron ${field}: invalid value ${JSON.stringify(raw)}`);
  const n = Number(raw);
  const top = allowSevenAsZero ? 7 : max;
  if (n < min || n > top) throw new FactoryError(`cron ${field}: ${n} out of range (${min}-${top})`);
  return n;
}

function parseField(raw: string, min: number, max: number, names: Record<string, number> | null, allowSevenAsZero: boolean, field: string): Set<number> {
  const out = new Set<number>();
  const items = raw.split(",");
  if (!items.length) throw new FactoryError(`cron ${field}: empty field`);
  for (const item of items) {
    if (!item) throw new FactoryError(`cron ${field}: empty list item in ${JSON.stringify(raw)}`);
    const slashParts = item.split("/");
    if (slashParts.length > 2) throw new FactoryError(`cron ${field}: invalid step in ${JSON.stringify(item)}`);
    const base = slashParts[0] as string;
    let step = 1;
    if (slashParts.length === 2) {
      const stepRaw = slashParts[1] as string;
      if (!/^\d+$/.test(stepRaw)) throw new FactoryError(`cron ${field}: invalid step ${JSON.stringify(stepRaw)}`);
      step = Number(stepRaw);
      if (step <= 0) throw new FactoryError(`cron ${field}: step must be >= 1 in ${JSON.stringify(item)}`);
    }

    let start: number;
    let end: number;
    if (base === "*") {
      start = min;
      end = max;
    } else if (base.includes("-")) {
      const rangeParts = base.split("-");
      if (rangeParts.length !== 2 || !rangeParts[0] || !rangeParts[1]) {
        throw new FactoryError(`cron ${field}: invalid range ${JSON.stringify(base)}`);
      }
      start = parseAtom(rangeParts[0], min, max, names, allowSevenAsZero, field);
      end = parseAtom(rangeParts[1], min, max, names, allowSevenAsZero, field);
      // Allow sun-tue (0-2) and fri-sun (5-7 where 7 or "sun" at end means Sunday=7).
      if (allowSevenAsZero && end === 0 && start > 0 && rangeParts[1].toLowerCase() === "sun") {
        end = 7;
      }
      if (start > end) {
        throw new FactoryError(`cron ${field}: range start ${start} > end ${end} in ${JSON.stringify(base)}`);
      }
    } else {
      start = parseAtom(base, min, max, names, allowSevenAsZero, field);
      end = slashParts.length === 2 ? max : start;
      if (allowSevenAsZero && start === 7) {
        start = 0;
        if (slashParts.length === 1) end = 0;
      }
    }

    for (let v = start; v <= end; v += step) {
      out.add(allowSevenAsZero && v === 7 ? 0 : v);
    }
  }
  if (!out.size) throw new FactoryError(`cron ${field}: matches nothing`);
  return out;
}

const isStarWildcard = (raw: string): boolean => raw === "*" || /^\*\/\d+$/.test(raw);

export function parseCron(expr: string): ParsedCron {
  const trimmed = expr.trim();
  if (!trimmed) throw new FactoryError("cron expression must not be empty");
  const expanded = trimmed.startsWith("@") ? NICKNAMES[trimmed.toLowerCase()] : trimmed;
  if (!expanded) throw new FactoryError(`unknown cron shorthand: ${JSON.stringify(trimmed)}`);
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new FactoryError(`cron expression must have 5 fields (minute hour dom month dow), got ${fields.length}: ${JSON.stringify(expr)}`);
  }
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [string, string, string, string, string];
  return {
    raw: trimmed,
    minutes: parseField(minRaw, 0, 59, null, false, "minute"),
    hours: parseField(hourRaw, 0, 23, null, false, "hour"),
    doms: parseField(domRaw, 1, 31, null, false, "day-of-month"),
    months: parseField(monthRaw, 1, 12, MONTH_NAMES, false, "month"),
    dows: parseField(dowRaw, 0, 6, DOW_NAMES, true, "day-of-week"),
    hourWildcard: isStarWildcard(hourRaw),
    domWildcard: isStarWildcard(domRaw),
    dowWildcard: isStarWildcard(dowRaw),
  };
}

function dayMatches(cron: ParsedCron, parts: ZonedParts): boolean {
  const domHit = cron.doms.has(parts.day);
  const dowHit = cron.dows.has(parts.dow);
  // Vixie cron: if either DOM or DOW starts with `*` (including `*/N`), intersect (AND) both fields.
  if (cron.domWildcard || cron.dowWildcard) return domHit && dowHit;
  // When both DOM and DOW are explicitly restricted, either matching fires (OR).
  return domHit || dowHit;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// 8 years covers leap years (including century boundaries within normal ranges) without risking an infinite loop.
const MAX_SEARCH_MS = 8 * 366 * DAY_MS;
// Standard IANA DST fall-back shifts (1h, 30m e.g. Australia/Lord_Howe, 2h historical).
const FALLBACK_SHIFTS_MS = [HOUR_MS, 30 * MINUTE_MS, 2 * HOUR_MS];

// True when `ms` is on the second pass of a DST fall-back repeated wall-clock minute
// (i.e. an earlier instant in the same timezone had the exact same local Y/M/D/H/m).
export function isRepeatedFallBackMinute(ms: number, parts: ZonedParts, zone: string): boolean {
  for (const shift of FALLBACK_SHIFTS_MS) {
    if (sameLocalMinute(zonedParts(new Date(ms - shift), zone), parts)) return true;
  }
  return false;
}

// Next instant strictly after `after` matching `cron` in IANA timezone `tz`.
// Skips any repeated DST fall-back wall-clock minute on its second pass so single- and
// multi-minute-per-hour crons (e.g. `0,30 3 * * *`) never double-fire on fall-back Sunday.
export function nextCronDue(expr: string | ParsedCron, tz: string, after: Date = new Date()): Date {
  const cron = typeof expr === "string" ? parseCron(expr) : expr;
  const zone = validateTimezone(tz);
  const afterMs = after.getTime();
  if (!Number.isFinite(afterMs)) throw new FactoryError(`invalid reference date: ${after}`);
  const afterParts = zonedParts(after, zone);

  let t = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limit = afterMs + MAX_SEARCH_MS;

  while (t <= limit) {
    const p = zonedParts(new Date(t), zone);
    if (!cron.months.has(p.month)) {
      // Safe coarse jump when well inside a non-matching month.
      t += p.day < 27 ? DAY_MS : p.hour < 21 ? HOUR_MS : MINUTE_MS;
      continue;
    }
    if (!dayMatches(cron, p)) {
      // Safe 1-hour jump when far from midnight (handles any DST shift up to 2h).
      t += p.hour < 21 ? HOUR_MS : MINUTE_MS;
      continue;
    }
    if (!cron.hours.has(p.hour)) {
      // Safe 15-minute jump when far from the top of the hour (handles 30/45-min TZ offsets).
      t += p.minute < 30 ? 15 * MINUTE_MS : MINUTE_MS;
      continue;
    }
    if (
      cron.minutes.has(p.minute) &&
      (cron.hourWildcard || (!sameLocalMinute(p, afterParts) && !isRepeatedFallBackMinute(t, p, zone)))
    ) {
      return new Date(t);
    }
    t += MINUTE_MS;
  }

  throw new FactoryError(`cron ${JSON.stringify(cron.raw)} in ${zone} has no matching time within 8 years`);
}

export function nextCronOccurrences(expr: string, tz: string, count: number, after: Date = new Date()): Date[] {
  const cron = parseCron(expr);
  const zone = validateTimezone(tz);
  const out: Date[] = [];
  let cursor = after;
  for (let i = 0; i < count; i++) {
    const next = nextCronDue(cron, zone, cursor);
    out.push(next);
    cursor = next;
  }
  return out;
}
