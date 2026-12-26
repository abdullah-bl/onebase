// StreamPay times without a zone are UTC, whatever the server's time zone.

import { describe, expect, test } from "bun:test";
import { parseStreamPayTime } from "../src/index";

describe("parseStreamPayTime", () => {
  const utc = Date.UTC(2026, 11, 2, 10, 0, 0);

  test("reads a zoneless date-time as UTC", () => {
    expect(parseStreamPayTime("2026-12-02T10:00:00")).toBe(utc);
    expect(parseStreamPayTime("2026-12-02T10:00:00.000")).toBe(utc);
    expect(parseStreamPayTime("2026-12-02 10:00:00")).toBe(utc);
  });

  test("keeps an explicit zone", () => {
    expect(parseStreamPayTime("2026-12-02T10:00:00Z")).toBe(utc);
    expect(parseStreamPayTime("2026-12-02T13:00:00+03:00")).toBe(utc);
    expect(parseStreamPayTime("2026-12-02T13:00:00+0300")).toBe(utc);
  });

  test("a date alone is midnight UTC", () => {
    expect(parseStreamPayTime("2026-12-02")).toBe(Date.UTC(2026, 11, 2));
  });

  test("ignores what isn't a time", () => {
    expect(parseStreamPayTime(undefined)).toBeUndefined();
    expect(parseStreamPayTime("")).toBeUndefined();
    expect(parseStreamPayTime(42)).toBeUndefined();
    expect(parseStreamPayTime("soon")).toBeUndefined();
  });
});
