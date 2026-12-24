import { createHash } from "node:crypto";
import { showMonitorLine } from "./buffer.mjs";
import { DEFAULT_PACING } from "./constants.mjs";

/**
 * Session-wide pace of line-only monitor wakes, matching wsh's WakeStreak.
 * First `wakeBudget` wakes go at `rateLimitMs`; each later wake waits twice the
 * previous gap, capped at `ceil(3_600_000 / wakesPerHour)`. A quiet spell longer
 * than twice the current gap resets the streak, and completions wake immediately
 * and reset the streak.
 */
export class WakeStreak {
  #count = 0;
  #lastWakeAt = undefined;

  constructor(initial) {
    if (initial && typeof initial.count === "number" && Number.isFinite(initial.count)) {
      this.#count = Math.max(0, Math.trunc(initial.count));
    }
    if (initial && typeof initial.lastWakeAt === "number" && Number.isFinite(initial.lastWakeAt)) {
      this.#lastWakeAt = initial.lastWakeAt;
    }
  }

  snapshot() {
    return {
      count: this.#count,
      ...(this.#lastWakeAt !== undefined ? { lastWakeAt: this.#lastWakeAt } : {}),
    };
  }

  load(state) {
    if (!state) return;
    if (typeof state.count === "number" && Number.isFinite(state.count)) {
      this.#count = Math.max(0, Math.trunc(state.count));
    }
    this.#lastWakeAt =
      typeof state.lastWakeAt === "number" && Number.isFinite(state.lastWakeAt)
        ? state.lastWakeAt
        : undefined;
  }

  nextLineWakeAt(now, settings) {
    if (this.#lastWakeAt === undefined) return undefined;
    const gap = this.#gapAfter(this.#count, settings);
    if (now - this.#lastWakeAt > 2 * gap) {
      this.#count = 0;
      return undefined;
    }
    if (this.#count < settings.wakeBudget) return undefined;
    return this.#lastWakeAt + gap;
  }

  record(now, completion) {
    this.#lastWakeAt = now;
    this.#count = completion ? 0 : this.#count + 1;
  }

  reset() {
    this.#count = 0;
  }

  #gapAfter(count, settings) {
    if (count < settings.wakeBudget) return settings.rateLimitMs;
    const ceiling = Math.max(settings.rateLimitMs, Math.ceil(3_600_000 / settings.wakesPerHour));
    const doublings = Math.min(count - settings.wakeBudget + 1, 32);
    return Math.min(ceiling, settings.rateLimitMs * 2 ** doublings);
  }
}

/**
 * Per-monitor token bucket pacing persistent command watches to `wakesPerHour`
 * average wakes (burst = rate), matching wsh's WakePacer.
 */
export class WakePacer {
  #tokens = undefined;
  #at = undefined;
  #rate;

  constructor(rate) {
    this.#rate = rate;
  }

  readyAt(now) {
    const state = this.#refill(now);
    if (state === undefined || state.tokens >= 1) return now;
    return now + Math.ceil(((1 - state.tokens) * 3_600_000) / state.rate);
  }

  spend(now) {
    const state = this.#refill(now);
    if (state !== undefined) {
      this.#tokens = Math.max(0, state.tokens - 1);
    }
  }

  #refill(now) {
    const rate = this.#rate;
    if (rate === undefined || !Number.isFinite(rate) || rate < 1) return undefined;
    if (this.#tokens === undefined || this.#at === undefined) {
      this.#tokens = rate;
      this.#at = now;
    } else {
      this.#tokens = Math.min(rate, this.#tokens + ((Math.max(0, now - this.#at) * rate) / 3_600_000));
      this.#at = now;
    }
    return { tokens: this.#tokens, rate };
  }
}

/**
 * Runaway guard: pauses after > linesPerMinute matched lines/minute for
 * `minutes` consecutive minutes, matching wsh's RunawayGuard.
 */
export class RunawayGuard {
  #minuteStartMs = undefined;
  #count = 0;
  #floodMinutes = 0;

  observe(now, linesPerMinute = DEFAULT_PACING.runawayLinesPerMinute, minutes = DEFAULT_PACING.runawayMinutes) {
    if (this.#minuteStartMs === undefined || now - this.#minuteStartMs >= 60_000) {
      const elapsedMinutes =
        this.#minuteStartMs === undefined ? 0 : Math.floor((now - this.#minuteStartMs) / 60_000);
      const prevFlooded =
        this.#minuteStartMs !== undefined && elapsedMinutes === 1 && this.#count > linesPerMinute;
      this.#minuteStartMs =
        this.#minuteStartMs === undefined ? now : this.#minuteStartMs + elapsedMinutes * 60_000;
      this.#count = 0;
      this.#floodMinutes = prevFlooded ? this.#floodMinutes + 1 : 0;
    }
    this.#count += 1;
    return this.#count > linesPerMinute && this.#floodMinutes + 1 >= minutes;
  }

  reset() {
    this.#minuteStartMs = undefined;
    this.#count = 0;
    this.#floodMinutes = 0;
  }
}

/**
 * Bounded batch of matched monitor lines with SHA-256 content digest for
 * duplicate suppression, matching wsh's MonitorLineBatch.
 */
export class MonitorLineBatch {
  #lines = [];
  #chars = 0;
  #firstAt = 0;
  #omitted = 0;
  #maxLines;
  #maxChars;

  constructor(
    maxLines = DEFAULT_PACING.maxLinesPerInjection,
    maxChars = DEFAULT_PACING.maxCharsPerInjection,
  ) {
    this.#maxLines = maxLines;
    this.#maxChars = maxChars;
  }

  add(line, now) {
    if (this.#lines.length === 0) this.#firstAt = now;
    const bounded = showMonitorLine(line, this.#maxChars);
    this.#lines.push(bounded);
    this.#chars += bounded.length + 1;
    while (this.#lines.length > this.#maxLines || this.#chars > this.#maxChars) {
      if (this.#lines.length <= 1) break;
      const dropped = this.#lines.shift();
      if (dropped === undefined) break;
      this.#chars -= dropped.length + 1;
      this.#omitted += 1;
    }
  }

  get length() {
    return this.#lines.length;
  }

  get firstAt() {
    return this.#firstAt;
  }

  get omitted() {
    return this.#omitted;
  }

  get lines() {
    return this.#lines;
  }

  hash() {
    return createHash("sha256").update(JSON.stringify(this.#lines)).digest("hex");
  }

  take() {
    const out = { lines: [...this.#lines], omitted: this.#omitted, hash: this.hash() };
    this.#lines.length = 0;
    this.#chars = 0;
    this.#firstAt = 0;
    this.#omitted = 0;
    return out;
  }
}

export function runawayPauseMessage(id, linesPerMinute, minutes) {
  const unit = minutes === 1 ? "minute" : "minutes";
  return `paused: runaway output (more than ${linesPerMinute} matched lines/min for ${minutes} ${unit}). Resume with: agy-monitor resume --id ${id}`;
}
