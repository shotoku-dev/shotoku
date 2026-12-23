import type { Policy, ToolMapping } from "./types.js";
import { matchesPattern } from "./policy.js";

/**
 * Reading money details out of tool arguments, as a policy's `tools:` section
 * describes. Pure: no I/O, and nothing here decides anything — it only turns
 * arguments into the `amount`, `currency` and `recipient` the evaluator checks.
 *
 * Every rule here fails toward "unknown", never toward zero. An unreadable
 * amount is absent, and an absent amount against a limit is held for a human.
 */

/** What a mapping found in one call's arguments. */
export interface ToolReading {
  readonly amount?: number;
  readonly currency?: string;
  readonly recipient?: string;
  /** Values of the `show` arguments, as short strings, for the approval request. */
  readonly display: Readonly<Record<string, string>>;
}

/** Longest value shown for one argument; the rest is cut. */
const MAX_DISPLAY_LENGTH = 200;

/** Plain decimal numbers only: no exponents, hex, or "Infinity" smuggled in as text. */
const DECIMAL = /^\d+(\.\d+)?$/;

const CURRENCY_CODE = /^[A-Za-z]{3}$/;

/** The first mapping whose resource pattern matches, like rules. */
export function findToolMapping(policy: Policy, resource: string): ToolMapping | undefined {
  return policy.tools?.find((mapping) => matchesPattern(mapping.resource, resource));
}

/** Value at a dotted path, own properties only, or undefined. */
function valueAt(args: unknown, path: string): unknown {
  let current: unknown = args;
  for (const segment of path.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function readAmount(value: unknown): number | undefined {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && DECIMAL.test(value.trim())
        ? Number(value.trim())
        : undefined;
  if (amount === undefined || !Number.isFinite(amount) || amount < 0) return undefined;
  return amount;
}

function readCurrency(value: unknown): string | undefined {
  return typeof value === "string" && CURRENCY_CODE.test(value.trim())
    ? value.trim().toUpperCase()
    : undefined;
}

function readRecipient(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
}

function displayValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const text =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : JSON.stringify(value);
  if (text === undefined) return undefined;
  return oneLine(text);
}

/**
 * Control characters become spaces. A shown value lands in a phone
 * notification and a terminal; a newline in an argument must not be able to
 * draw a fake "✓ APPROVED" line under the real request.
 */
export function oneLine(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
  return text.length > MAX_DISPLAY_LENGTH ? `${text.slice(0, MAX_DISPLAY_LENGTH - 1)}…` : text;
}

export function readToolArguments(
  mapping: ToolMapping,
  args: Readonly<Record<string, unknown>>,
): ToolReading {
  const currency =
    mapping.currency !== undefined
      ? mapping.currency.toUpperCase()
      : mapping.currencyFrom !== undefined
        ? readCurrency(valueAt(args, mapping.currencyFrom))
        : undefined;

  // An amount whose currency the mapping promised but could not read is in an
  // unknown currency, which is no better than an unknown amount.
  const currencyUnreadable = mapping.currencyFrom !== undefined && currency === undefined;
  const amount =
    mapping.amount !== undefined && !currencyUnreadable
      ? readAmount(valueAt(args, mapping.amount))
      : undefined;

  const recipient =
    mapping.recipient !== undefined ? readRecipient(valueAt(args, mapping.recipient)) : undefined;

  const display: Record<string, string> = {};
  for (const key of mapping.show ?? []) {
    if (key === "__proto__") continue;
    const value = displayValue(valueAt(args, key));
    if (value !== undefined) display[key] = value;
  }

  return {
    ...(amount !== undefined ? { amount } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...(recipient !== undefined ? { recipient } : {}),
    display,
  };
}
