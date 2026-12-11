// Weekly schedules: "every Monday at 8:00 in this time zone". Pure functions, unit tested with Vitest.
// Times are stored as UTC epoch milliseconds; the day, hour, and time zone are what a person chose.

export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

/** Time zones offered in the UI. Any valid IANA zone is accepted by the API. */
export const TIME_ZONES = [
  "UTC",
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Jerusalem",
  "Asia/Kolkata",
  "Asia/Tokyo",
  "Australia/Sydney",
] as const;

/** A day of the week as 0 (Sunday) to 6 (Saturday), from a number, a numeric string, or a name such as "mon" or "Monday". */
export function parseDay(x: unknown): number | null {
  if (typeof x === "number" || (typeof x === "string" && /^\d$/.test(x.trim()))) {
    const n = Number(x);
    return Number.isInteger(n) && n >= 0 && n <= 6 ? n : null;
  }
  if (typeof x !== "string" || x.trim().length < 3) return null;
  const t = x.trim().toLowerCase();
  const i = DAY_NAMES.findIndex((d) => d.toLowerCase().startsWith(t));
  return i >= 0 ? i : null;
}

/** An hour of the day, 0 to 23. */
export function validHour(x: unknown): number | null {
  const n = typeof x === "string" && x.trim() !== "" ? Number(x) : x;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 23 ? n : null;
}

/** The time zone name if the runtime knows it, otherwise null. */
export function validTimeZone(tz: unknown): string | null {
  if (typeof tz !== "string" || !tz.trim() || tz.length > 64) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() });
    return tz.trim();
  } catch {
    return null;
  }
}

interface Parts {
  year: number;
  month: number; // 1 to 12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 Sunday to 6 Saturday
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The wall-clock date and time in a time zone at an instant. */
export function zonedParts(ts: number, tz: string): Parts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short",
  });
  const get = Object.fromEntries(fmt.formatToParts(new Date(ts)).map((p) => [p.type, p.value]));
  return {
    year: Number(get.year), month: Number(get.month), day: Number(get.day),
    hour: Number(get.hour) % 24, minute: Number(get.minute), weekday: WEEKDAY_INDEX[get.weekday] ?? 0,
  };
}

/** How far the time zone is ahead of UTC at an instant, in milliseconds. */
function offsetMs(ts: number, tz: string): number {
  const p = zonedParts(ts, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - (ts - (ts % 60_000));
}

/**
 * The instant at which a wall clock reads y-m-d h:min in a time zone. When daylight saving makes that time
 * happen twice, the first one is used; when it is skipped, the result is just after the skip.
 */
export function zonedTimeToUtc(y: number, m: number, d: number, h: number, min: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d, h, min);
  // The offsets a day either side are the ones before and after any change on this date.
  const candidates = [...new Set([guess - offsetMs(guess - 86_400_000, tz), guess - offsetMs(guess + 86_400_000, tz)])];
  const reads = (t: number) => {
    const p = zonedParts(t, tz);
    return p.year === y && p.month === m && p.day === d && p.hour === h && p.minute === min;
  };
  const valid = candidates.filter(reads);
  return valid.length ? Math.min(...valid) : Math.max(...candidates);
}

/** The next time, strictly after `now`, that it is `hour`:00 on `day` in `tz`. */
export function nextWeeklyRun(now: number, day: number, hour: number, tz: string): number {
  const today = zonedParts(now, tz);
  for (let i = 0; i <= 8; i++) {
    const d = new Date(Date.UTC(today.year, today.month - 1, today.day + i));
    if (d.getUTCDay() !== day) continue;
    const at = zonedTimeToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, 0, tz);
    if (at > now) return at;
  }
  throw new Error("No next run found"); // unreachable for valid input: every weekday occurs within 8 days
}

const hour12 = (h: number) => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 ? "AM" : "PM"}`;

/** "Mondays at 8:00 AM (America/Los_Angeles)". */
export function describeSchedule(day: number, hour: number, tz: string): string {
  return `${DAY_NAMES[day]}s at ${hour12(hour)} (${tz})`;
}

/** "Mon, Dec 14, 8:00 AM" in a time zone. */
export function formatLocal(ts: number, tz: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(ts));
}

// ---------- Retries ----------

export const MAX_SEND_ATTEMPTS = 3;
export const RETRY_DELAY_MS = 15 * 60_000;

/**
 * What to store after a scheduled send. The next weekly time is written before sending, so a crash can't
 * send twice. A failed send tries again in 15 minutes, up to 3 attempts, then waits for next week.
 */
export function planAfterSend(ok: boolean, now: number, nextWeekly: number, attemptsSoFar: number): { next_run_at: number; attempts: number } {
  if (ok) return { next_run_at: nextWeekly, attempts: 0 };
  const attempts = attemptsSoFar + 1;
  return attempts < MAX_SEND_ATTEMPTS ? { next_run_at: Math.min(now + RETRY_DELAY_MS, nextWeekly), attempts } : { next_run_at: nextWeekly, attempts: 0 };
}
