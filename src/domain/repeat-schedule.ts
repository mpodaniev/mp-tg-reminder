const REPEAT_HOURS = [7, 19];
const MIN_GAP_MS = 3 * 60 * 60 * 1000;
// Every real-world UTC offset is a multiple of 15 minutes, so stepping by it
// always lands on a local full hour, including across DST changes.
const STEP_MS = 15 * 60 * 1000;

/**
 * When an unanswered reminder delivered at `deliveredAtMs` is due again: the
 * nearest 07:00 or 19:00 in the Owner's timezone at least 3 hours later.
 */
export function nextRepeatAt(deliveredAtMs: number, timezone: string): number {
  const localTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const slots = REPEAT_HOURS.map((hour) => `${String(hour).padStart(2, "0")}:00`);

  let candidate = Math.ceil((deliveredAtMs + MIN_GAP_MS) / STEP_MS) * STEP_MS;
  while (!slots.includes(localTime.format(candidate))) candidate += STEP_MS;
  return candidate;
}
