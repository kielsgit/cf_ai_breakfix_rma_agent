import { describe, expect, it } from "vitest";
import { describeSchedule, formatLocal, nextWeeklyRun, parseDay, planAfterSend, validHour, validTimeZone, zonedParts } from "../src/schedule";

const at = (iso: string) => Date.parse(iso);

describe("parsing", () => {
  it("reads a day as a number, digit string, or name", () => {
    expect(parseDay(1)).toBe(1);
    expect(parseDay("0")).toBe(0);
    expect(parseDay("Monday")).toBe(1);
    expect(parseDay("fri")).toBe(5);
    expect(parseDay("SATURDAY")).toBe(6);
    for (const bad of [7, -1, 1.5, "", "m", "someday", null, undefined]) expect(parseDay(bad)).toBeNull();
  });

  it("reads an hour 0 to 23", () => {
    expect(validHour(8)).toBe(8);
    expect(validHour("23")).toBe(23);
    for (const bad of [24, -1, 8.5, "", "x", null]) expect(validHour(bad)).toBeNull();
  });

  it("accepts real time zones and rejects the rest", () => {
    expect(validTimeZone("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(validTimeZone("UTC")).toBe("UTC");
    for (const bad of ["Mars/Base", "", "a".repeat(80), 5, null]) expect(validTimeZone(bad)).toBeNull();
  });
});

describe("zonedParts", () => {
  it("gives the wall clock in a time zone", () => {
    // 2026-12-11 18:00 UTC is 10:00 on Friday in Los Angeles (UTC-8).
    expect(zonedParts(at("2026-12-11T18:00:00Z"), "America/Los_Angeles")).toMatchObject({ year: 2026, month: 12, day: 11, hour: 10, minute: 0, weekday: 5 });
    expect(zonedParts(at("2026-12-11T18:00:00Z"), "Asia/Kolkata")).toMatchObject({ day: 11, hour: 23, minute: 30 });
  });

  it("reads midnight as hour 0, not 24", () => {
    expect(zonedParts(at("2026-12-11T00:00:00Z"), "UTC").hour).toBe(0);
  });
});

describe("nextWeeklyRun", () => {
  it("finds the coming day and hour in UTC", () => {
    // Friday 2026-12-11 12:00 UTC; next Monday 08:00 UTC is 2026-12-14.
    expect(nextWeeklyRun(at("2026-12-11T12:00:00Z"), 1, 8, "UTC")).toBe(at("2026-12-14T08:00:00Z"));
  });

  it("uses today when the hour is still ahead, and next week when it has passed", () => {
    expect(nextWeeklyRun(at("2026-12-11T07:00:00Z"), 5, 8, "UTC")).toBe(at("2026-12-11T08:00:00Z"));
    expect(nextWeeklyRun(at("2026-12-11T09:00:00Z"), 5, 8, "UTC")).toBe(at("2026-12-18T08:00:00Z"));
  });

  it("is strictly after now, even at the exact time", () => {
    expect(nextWeeklyRun(at("2026-12-11T08:00:00Z"), 5, 8, "UTC")).toBe(at("2026-12-18T08:00:00Z"));
  });

  it("works in a time zone behind UTC", () => {
    // Monday 08:00 in Los Angeles in December (UTC-8) is 16:00 UTC.
    expect(nextWeeklyRun(at("2026-12-11T12:00:00Z"), 1, 8, "America/Los_Angeles")).toBe(at("2026-12-14T16:00:00Z"));
  });

  it("works in a time zone ahead of UTC, including half-hour offsets, and across the date line", () => {
    // Monday 08:00 in Kolkata (UTC+5:30) is Monday 02:30 UTC.
    expect(nextWeeklyRun(at("2026-12-11T12:00:00Z"), 1, 8, "Asia/Kolkata")).toBe(at("2026-12-14T02:30:00Z"));
    // Monday 08:00 in Sydney (UTC+11 in December) is Sunday 21:00 UTC.
    expect(nextWeeklyRun(at("2026-12-11T12:00:00Z"), 1, 8, "Australia/Sydney")).toBe(at("2026-12-13T21:00:00Z"));
  });

  it("keeps the local hour across a daylight saving change", () => {
    // US clocks go forward on 2027-03-14. Monday 08:00 in Los Angeles is 16:00 UTC before (PST) and 15:00 UTC after (PDT).
    expect(nextWeeklyRun(at("2027-03-08T00:00:00Z"), 1, 8, "America/Los_Angeles")).toBe(at("2027-03-08T16:00:00Z"));
    expect(nextWeeklyRun(at("2027-03-09T00:00:00Z"), 1, 8, "America/Los_Angeles")).toBe(at("2027-03-15T15:00:00Z"));
  });

  it("moves a time that daylight saving skips to the next valid minute", () => {
    // 02:00 on Sunday 2027-03-14 does not exist in Los Angeles; the clock jumps from 02:00 to 03:00.
    const run = nextWeeklyRun(at("2027-03-13T12:00:00Z"), 0, 2, "America/Los_Angeles");
    expect(zonedParts(run, "America/Los_Angeles")).toMatchObject({ day: 14, hour: 3 });
  });

  it("uses the first occurrence of a time that daylight saving repeats", () => {
    // Clocks go back on Sunday 2026-11-01 at 02:00; 01:00 happens twice, first in PDT (08:00 UTC).
    expect(nextWeeklyRun(at("2026-10-31T12:00:00Z"), 0, 1, "America/Los_Angeles")).toBe(at("2026-11-01T08:00:00Z"));
  });

  it("finds a run for every day, hour and zone combination within 8 days", () => {
    const now = at("2026-12-11T12:34:56Z");
    for (const tz of ["UTC", "America/Los_Angeles", "Asia/Kolkata", "Australia/Sydney"]) {
      for (let day = 0; day < 7; day++) {
        for (const hour of [0, 8, 23]) {
          const run = nextWeeklyRun(now, day, hour, tz);
          expect(run).toBeGreaterThan(now);
          expect(run - now).toBeLessThanOrEqual(8 * 86_400_000);
          expect(zonedParts(run, tz)).toMatchObject({ weekday: day, hour, minute: 0 });
        }
      }
    }
  });
});

describe("describing a schedule", () => {
  it("reads naturally", () => {
    expect(describeSchedule(1, 8, "America/Los_Angeles")).toBe("Mondays at 8:00 AM (America/Los_Angeles)");
    expect(describeSchedule(5, 0, "UTC")).toBe("Fridays at 12:00 AM (UTC)");
    expect(describeSchedule(3, 13, "Europe/London")).toBe("Wednesdays at 1:00 PM (Europe/London)");
  });

  it("formats a send time in the chosen zone", () => {
    expect(formatLocal(at("2026-12-14T16:00:00Z"), "America/Los_Angeles")).toBe("Mon, Dec 14, 8:00 AM");
  });
});

describe("retries after a scheduled send", () => {
  const now = at("2026-12-14T16:00:00Z");
  const nextWeek = at("2026-12-21T16:00:00Z");

  it("waits for next week after a success and clears the attempts", () => {
    expect(planAfterSend(true, now, nextWeek, 2)).toEqual({ next_run_at: nextWeek, attempts: 0 });
  });

  it("retries in 15 minutes after a failure, up to 3 attempts", () => {
    expect(planAfterSend(false, now, nextWeek, 0)).toEqual({ next_run_at: now + 15 * 60_000, attempts: 1 });
    expect(planAfterSend(false, now, nextWeek, 1)).toEqual({ next_run_at: now + 15 * 60_000, attempts: 2 });
  });

  it("gives up after the third failure and waits for next week", () => {
    expect(planAfterSend(false, now, nextWeek, 2)).toEqual({ next_run_at: nextWeek, attempts: 0 });
  });

  it("never retries past the next weekly time", () => {
    expect(planAfterSend(false, now, now + 60_000, 0).next_run_at).toBe(now + 60_000);
  });
});
