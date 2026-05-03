import { describe, it, expect } from "vitest";
import { shiftDayUtc, todayUtc } from "../src/critic/index.js";

describe("critic/index — pure date helpers", () => {
  it("shiftDayUtc handles -1 across month boundary", () => {
    expect(shiftDayUtc("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftDayUtc("2024-03-01", -1)).toBe("2024-02-29"); // leap
  });

  it("shiftDayUtc handles +N within month", () => {
    expect(shiftDayUtc("2026-04-23", 7)).toBe("2026-04-30");
  });

  it("shiftDayUtc handles year boundary", () => {
    expect(shiftDayUtc("2026-01-01", -1)).toBe("2025-12-31");
    expect(shiftDayUtc("2025-12-31", 1)).toBe("2026-01-01");
  });

  it("todayUtc formats yyyy-mm-dd", () => {
    const d = new Date(Date.UTC(2026, 3, 23, 14, 0, 0)); // April is 3
    expect(todayUtc(d)).toBe("2026-04-23");
  });

  it("todayUtc zero-pads single-digit month/day", () => {
    const d = new Date(Date.UTC(2026, 0, 5, 0, 0, 0));
    expect(todayUtc(d)).toBe("2026-01-05");
  });
});
