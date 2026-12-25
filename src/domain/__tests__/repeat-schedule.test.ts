import { describe, it, expect } from "vitest";
import { nextRepeatAt } from "../repeat-schedule.js";

const KYIV = "Europe/Kyiv";
const at = (iso: string) => Date.parse(iso);

describe("nextRepeatAt", () => {
  it.each([
    ["afternoon → same evening", "2026-12-24T15:00:00+02:00", "2026-12-24T19:00:00+02:00"],
    ["night → same morning", "2026-12-24T02:00:00+02:00", "2026-12-24T07:00:00+02:00"],
    ["morning slot → same evening", "2026-12-24T07:02:10+02:00", "2026-12-24T19:00:00+02:00"],
    ["evening slot → next morning", "2026-12-24T19:02:10+02:00", "2026-12-25T07:00:00+02:00"],
    ["exactly 3h before a slot → that slot", "2026-12-24T16:00:00+02:00", "2026-12-24T19:00:00+02:00"],
    ["less than 3h before evening → next morning", "2026-12-24T16:00:01+02:00", "2026-12-25T07:00:00+02:00"],
    ["less than 3h before morning → same evening", "2026-12-24T06:30:00+02:00", "2026-12-24T19:00:00+02:00"],
  ])("%s", (_name, delivered, expected) => {
    expect(nextRepeatAt(at(delivered), KYIV)).toBe(at(expected));
  });

  it("keeps 07:00 wall-clock time across the autumn DST change", () => {
    expect(nextRepeatAt(at("2026-10-24T19:00:00+03:00"), KYIV)).toBe(at("2026-10-25T07:00:00+02:00"));
  });

  it("keeps 07:00 wall-clock time across the spring DST change", () => {
    expect(nextRepeatAt(at("2026-03-28T19:00:00+02:00"), KYIV)).toBe(at("2026-03-29T07:00:00+03:00"));
  });

  it("supports timezones with a 45-minute offset", () => {
    expect(nextRepeatAt(at("2026-12-24T15:00:00+05:45"), "Asia/Kathmandu")).toBe(at("2026-12-24T19:00:00+05:45"));
  });
});
