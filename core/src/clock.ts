import { readFileSync } from "node:fs";
import { ShotokuError, errorMessage } from "./errors.js";

/**
 * Where Shotoku gets the current time: decision timestamps, the 24-hour
 * windows of daily limits and budgets, and how long approvals and denials
 * last. Configuration, never part of a request: an agent cannot move it.
 */
export type Clock = () => Date;

const CLOCK_VARIABLE = "SHOTOKU_CLOCK_FILE";
const REREAD_MS = 100;

/**
 * A simulated clock, read from a JSON file: at real time `r0` (epoch ms) it
 * was simulated time `s0` (epoch ms), running `x` times faster than real time
 * (`x: 0` stops it at `s0`). The file is reread at most every 100 ms, so a
 * simulation can move time while Shotoku runs. The time never goes back.
 *
 * Throws if the file cannot be read at first; later, a read that fails keeps
 * the last good reading, as a simulation rewrites the file.
 */
export function clockFromFile(path: string, realNow: () => number = Date.now): Clock {
  let reading = readClockFile(path);
  let readAt = realNow();
  let last = Number.NEGATIVE_INFINITY;

  return () => {
    const real = realNow();
    if (real - readAt >= REREAD_MS) {
      try {
        reading = readClockFile(path);
      } catch {
        // Keep the last good reading.
      }
      readAt = real;
    }
    last = Math.max(last, reading.s0 + (real - reading.r0) * reading.x);
    return new Date(last);
  };
}

interface ClockFile {
  readonly r0: number;
  readonly s0: number;
  readonly x: number;
}

function readClockFile(path: string): ClockFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ShotokuError(
      "config_invalid",
      `${CLOCK_VARIABLE} "${path}" cannot be read: ${errorMessage(error)}`,
    );
  }
  const value = parsed as Partial<Record<keyof ClockFile, unknown>> | null;
  const numbers = [value?.r0, value?.s0, value?.x];
  if (!numbers.every((n) => typeof n === "number" && Number.isFinite(n)) || (value!.x as number) < 0) {
    throw new ShotokuError(
      "config_invalid",
      `${CLOCK_VARIABLE} "${path}" cannot be read: expected {"r0": <real epoch ms>, "s0": <simulated epoch ms>, "x": <speed, 0 or more>}`,
    );
  }
  return value as ClockFile;
}

let configured: { readonly path: string; readonly clock: Clock } | undefined;

/**
 * The clock this process is configured with: `SHOTOKU_CLOCK_FILE` when set,
 * the system time otherwise. Throws if the variable names a file that cannot
 * be read: a simulation must not silently run on real time.
 */
export function configuredClock(): Clock {
  const path = process.env[CLOCK_VARIABLE];
  if (!path) return () => new Date();
  if (configured?.path !== path) configured = { path, clock: clockFromFile(path) };
  return configured.clock;
}

/** The simulated clock's file, when one is configured. For startup notices. */
export function configuredClockFile(): string | undefined {
  return process.env[CLOCK_VARIABLE] || undefined;
}

/** `clock()` (or the configured clock) checked: a time, or a ShotokuError. */
export function currentTime(clock?: Clock): Date {
  const now = (clock ?? configuredClock())();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new ShotokuError(
      "config_invalid",
      "The configured clock gave no valid time; no decision can be made against daily limits",
    );
  }
  return now;
}
