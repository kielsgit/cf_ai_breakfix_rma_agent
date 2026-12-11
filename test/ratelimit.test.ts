import { describe, expect, it } from "vitest";
import { checkLimit, chatRules, DEFAULT_CHAT_PER_HOUR, DEFAULT_CHAT_PER_MINUTE, longestWindow, REPORT_RULES, waitText } from "../src/ratelimit";

const T = 1_000_000_000_000;
const rules = [{ max: 3, windowMs: 60_000 }, { max: 5, windowMs: 3_600_000 }];

describe("checkLimit", () => {
  it("allows calls under every rule", () => {
    expect(checkLimit([], T, rules)).toEqual({ ok: true });
    expect(checkLimit([T - 1000, T - 2000], T, rules)).toEqual({ ok: true });
  });

  it("refuses the call that would exceed the per-minute rule, and says when it will fit", () => {
    const calls = [T - 50_000, T - 30_000, T - 10_000];
    const v = checkLimit(calls, T, rules);
    expect(v).toEqual({ ok: false, retryAfterMs: 10_000 }); // the oldest call leaves the window in 10 s
  });

  it("frees up as calls age out of the window", () => {
    const calls = [T - 70_000, T - 30_000, T - 10_000];
    expect(checkLimit(calls, T, rules)).toEqual({ ok: true }); // the 70 s old call no longer counts: only two are in the minute
    expect(checkLimit([...calls, T - 5_000], T, rules)).toEqual({ ok: false, retryAfterMs: 30_000 }); // a third in the minute fills it
  });

  it("applies the hourly rule on its own", () => {
    const calls = [T - 3_000_000, T - 2_000_000, T - 1_500_000, T - 1_000_000, T - 500_000];
    const v = checkLimit(calls, T, rules);
    expect(v).toEqual({ ok: false, retryAfterMs: 600_000 }); // the oldest leaves the hour in 10 minutes
  });

  it("waits for the slowest rule when both are full", () => {
    const calls = [T - 3_500_000, T - 100_000, T - 20_000, T - 15_000, T - 10_000];
    const v = checkLimit(calls, T, rules);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.retryAfterMs).toBe(100_000); // hourly: the oldest is 3,500 s old, so it needs 100 s; minute: 40 s
  });

  it("ignores calls in the future and does not depend on the order given", () => {
    expect(checkLimit([T + 5_000, T - 10_000, T - 20_000], T, rules)).toEqual({ ok: true });
    const shuffled = [T - 10_000, T - 50_000, T - 30_000];
    expect(checkLimit(shuffled, T, rules)).toEqual({ ok: false, retryAfterMs: 10_000 });
  });

  it("a refused call is not counted, so waiting out the window is enough", () => {
    const calls = [T - 50_000, T - 30_000, T - 10_000];
    const v = checkLimit(calls, T, rules);
    if (v.ok) throw new Error("expected a refusal");
    expect(checkLimit(calls, T + v.retryAfterMs, rules)).toEqual({ ok: true });
  });
});

describe("rule sets", () => {
  it("uses the defaults when nothing is configured", () => {
    expect(chatRules()).toEqual([{ max: DEFAULT_CHAT_PER_MINUTE, windowMs: 60_000 }, { max: DEFAULT_CHAT_PER_HOUR, windowMs: 3_600_000 }]);
  });

  it("takes valid caps from configuration and ignores bad ones", () => {
    expect(chatRules("20", "300")[0].max).toBe(20);
    expect(chatRules("20", "300")[1].max).toBe(300);
    for (const bad of ["abc", "0", "-3", "1.5", "", "1e9", undefined, null, {}]) expect(chatRules(bad, bad)[0].max).toBe(DEFAULT_CHAT_PER_MINUTE);
  });

  it("never lets the hourly cap sit below the per-minute cap", () => {
    const [m, h] = chatRules("50", "10");
    expect(h.max).toBeGreaterThanOrEqual(m.max);
  });

  it("reports use a per-minute and a per-hour cap, and the longest window is an hour", () => {
    expect(REPORT_RULES).toHaveLength(2);
    expect(longestWindow(REPORT_RULES)).toBe(3_600_000);
  });
});

describe("waitText", () => {
  it("speaks in seconds, then minutes, rounding up", () => {
    expect(waitText(400)).toBe("1 second");
    expect(waitText(8_200)).toBe("9 seconds");
    expect(waitText(59_000)).toBe("59 seconds");
    expect(waitText(60_000)).toBe("1 minute");
    expect(waitText(61_000)).toBe("2 minutes");
    expect(waitText(600_000)).toBe("10 minutes");
  });
});
