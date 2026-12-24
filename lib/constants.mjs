/**
 * Pacing and lifecycle constants matching wsh's DEFAULT_PACING in src/terminal/pacing.ts.
 */
export const PERSISTENT_EXPIRY_MS = 7 * 24 * 60 * 60 * 1_000;
export const KILL_GRACE_MS = 1_000;
export const MIN_MONITOR_WAKES_PER_HOUR = 1;
export const MAX_MONITOR_WAKES_PER_HOUR = 3_600;
export const DEFAULT_MONITOR_WAKES_PER_HOUR = 12;
export const MAX_TIMEOUT_MS = 2_147_483_647;
export const AGENTAPI_TIMEOUT_MS = 15_000;

export const DEFAULT_PACING = Object.freeze({
  coalesceWindowMs: 2_000,
  rateLimitMs: 5_000,
  maxLinesPerInjection: 50,
  maxCharsPerInjection: 4_096,
  wakeBudget: 5,
  wakesPerHour: DEFAULT_MONITOR_WAKES_PER_HOUR,
  runawayLinesPerMinute: 120,
  runawayMinutes: 5,
});

export function isValidMonitorWakesPerHour(value) {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_MONITOR_WAKES_PER_HOUR &&
    value <= MAX_MONITOR_WAKES_PER_HOUR
  );
}
