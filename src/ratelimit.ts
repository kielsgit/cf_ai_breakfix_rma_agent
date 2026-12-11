// A sliding-window rate limit for the calls that cost Workers AI neurons (chat messages and AI report summaries).
// The limit is per site, because the demo is open to anyone with the link: nobody can use up the AI quota or
// drown out the other people looking at the same site. Pure functions, so the rules are easy to test.

export interface Rule {
  /** At most this many calls ... */
  max: number;
  /** ... in any window of this many milliseconds. */
  windowMs: number;
}

export type Verdict = { ok: true } | { ok: false; retryAfterMs: number };

/** Defaults, generous for a person typing and tight for a script. Override with CHAT_PER_MINUTE and CHAT_PER_HOUR. */
export const DEFAULT_CHAT_PER_MINUTE = 10;
export const DEFAULT_CHAT_PER_HOUR = 100;
/** AI report summaries (the Reports button). The numbers themselves are free: they are computed in code. */
export const REPORT_RULES: Rule[] = [
  { max: 6, windowMs: 60_000 },
  { max: 40, windowMs: 3_600_000 },
];

const positiveInt = (v: unknown, fallback: number) => {
  const n = typeof v === "string" ? Number(v.trim()) : typeof v === "number" ? v : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 100_000 ? n : fallback;
};

/** The chat rules, with the per-minute and per-hour caps taken from configuration when they are valid. */
export function chatRules(perMinute?: unknown, perHour?: unknown): Rule[] {
  const minute = positiveInt(perMinute, DEFAULT_CHAT_PER_MINUTE);
  // The hourly cap can't be lower than what one minute allows, or the minute cap would never be reached.
  const hour = Math.max(positiveInt(perHour, DEFAULT_CHAT_PER_HOUR), minute);
  return [
    { max: minute, windowMs: 60_000 },
    { max: hour, windowMs: 3_600_000 },
  ];
}

/** The longest window of a rule set: older calls can be forgotten. */
export const longestWindow = (rules: Rule[]) => Math.max(...rules.map((r) => r.windowMs));

/**
 * Whether one more call at `now` is allowed, given the times of earlier calls (milliseconds, any order).
 * When it isn't, `retryAfterMs` is how long until the call would fit under every rule.
 */
export function checkLimit(calls: number[], now: number, rules: Rule[]): Verdict {
  let wait = 0;
  for (const { max, windowMs } of rules) {
    const inWindow = calls.filter((t) => t > now - windowMs && t <= now).sort((a, b) => a - b);
    if (inWindow.length >= max) {
      // It fits once enough of the oldest calls have aged out of the window.
      const mustExpire = inWindow[inWindow.length - max];
      wait = Math.max(wait, mustExpire + windowMs - now);
    }
  }
  return wait > 0 ? { ok: false, retryAfterMs: wait } : { ok: true };
}

/** "8 seconds", "1 minute", "3 minutes": how long to tell a person to wait. */
export function waitText(ms: number): string {
  const s = Math.max(1, Math.ceil(ms / 1000));
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.ceil(s / 60);
  return `${m} minute${m === 1 ? "" : "s"}`;
}
