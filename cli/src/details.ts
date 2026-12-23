import { formatMoney, oneLine, type AuthorizeRequest } from "@shotoku/core";

/**
 * What a human needs to see about a request before answering it, shared by
 * every surface that asks: Telegram, `shotoku status`, `shotoku decision`, the
 * TUI. Pure: a recorded request in, display strings out.
 */

/** "€2500", "$480": the amount in its own currency, or undefined. */
export function amountText(request: AuthorizeRequest): string | undefined {
  return request.amount !== undefined ? formatMoney(request.amount, request.currency) : undefined;
}

/** The argument values the policy's `show` list recorded, as label/value pairs. */
export function shownArguments(request: AuthorizeRequest): ReadonlyArray<readonly [string, string]> {
  const display = request.context?.["display"];
  if (typeof display !== "object" || display === null || Array.isArray(display)) return [];
  return Object.entries(display)
    .filter((pair): pair is [string, string] => typeof pair[1] === "string")
    .map(([key, value]) => [oneLine(key), oneLine(value)] as const);
}

/**
 * Amount (with where it came from), counterparty, then each shown argument.
 * Every value is flattened to one line: these are recorded from what an agent
 * sent, and must not be able to forge lines under the request.
 */
export function detailLines(
  request: AuthorizeRequest,
  options: { readonly amount?: boolean } = {},
): string[] {
  const lines: string[] = [];

  const amount = amountText(request);
  if (amount !== undefined && options.amount !== false) {
    const source = request.context?.["amountSource"];
    lines.push(typeof source === "string" ? `Amount: ${amount} · ${oneLine(source)}` : `Amount: ${amount}`);
  }
  if (request.recipient !== undefined) lines.push(`Counterparty: ${oneLine(request.recipient)}`);
  for (const [key, value] of shownArguments(request)) lines.push(`${key}: ${value}`);

  return lines;
}
