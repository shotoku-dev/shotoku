/**
 * Money is compared and summed in integer micro-units, never in floating-point
 * dollars — because `0.1 + 0.2 !== 0.3` in floating point, and an authorization
 * layer must never be wrong about money by a rounding error.
 *
 * One US dollar is 1,000,000 micro-units, matching the 6-decimal precision of
 * stablecoins like USDC. Dollars appear only at the edges — user input and
 * display; every amount comparison in the engine happens in micro-units.
 */
export const MICROS_PER_DOLLAR = 1_000_000;

/** Convert a dollar amount to integer micro-units, rounded to the nearest micro. */
export function toMicros(dollars: number): number {
  return Math.round(dollars * MICROS_PER_DOLLAR);
}

/** Convert integer micro-units back to a dollar amount, for display. */
export function fromMicros(micros: number): number {
  return micros / MICROS_PER_DOLLAR;
}

/** The currency a policy's amounts are in when it does not say. */
export const DEFAULT_CURRENCY = "USD";

const SYMBOLS: Readonly<Record<string, string>> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
};

/**
 * An amount for display: "$480", "€2500", "£12.5", or "100 CHF" for codes with
 * no symbol here. No currency means dollars, which is what every amount meant
 * before policies could name one.
 */
export function formatMoney(amount: number, currency?: string): string {
  const code = (currency ?? DEFAULT_CURRENCY).toUpperCase();
  const symbol = SYMBOLS[code];
  return symbol !== undefined ? `${symbol}${amount}` : `${amount} ${code}`;
}
