# Changelog

All notable changes to the published packages. Versions are per package:
`@shotoku/core`, `shotoku-cli`, `shotoku-mcp`.

## Unreleased

Proposed versions: `@shotoku/core` 0.4.0, `shotoku-cli` 0.3.0, `shotoku-mcp` 0.3.0.

Gaps found by running an accounts-payable agent against a custom MCP server
(`demo-bank`) through the wrapper. Example: [examples/demo-bank/policy.yaml](examples/demo-bank/policy.yaml).

### Added

- **`tools:` in the policy** says where a tool call's amount, currency and
  counterparty live in its arguments (`amount`, `currency` or `currencyFrom`,
  `recipient`, dotted paths allowed), and which arguments a human sees
  (`show`). Custom MCP servers can now be spend-limited without a pricer. A
  mapping takes precedence over a pricer. An unreadable amount is unknown,
  never zero. (core, mcp)
- **`dailyLimitPer: recipient`** on a rule counts `maxDailyAmount` per
  counterparty instead of per tool. A request with no counterparty is held for
  a human. (core)
- **`currency:` in the policy** (ISO code, default `USD`). Limits, reasons and
  every display use it. An amount in another currency is treated as unknown,
  never converted; daily totals count only the policy currency. (core)
- `AuthorizeRequest.currency`, `authorize(…, { arguments })`, `formatMoney()`,
  `readToolArguments()`, `findToolMapping()`, `applyDenial()`,
  `recipientTotalKey()`, `LedgerSnapshot.recipientTotals` and `openDenials`.
  Signed receipts carry the currency when there is one. (core)
- Approval requests on Telegram, `shotoku status`, `shotoku decision`, the TUI
  and the dashboard show the counterparty and the `show` arguments, and every
  amount in its own currency. Shown values are flattened to one line so a tool
  argument cannot forge extra lines. (cli)

### Changed

- **A human denial is final for 24 hours.** The same request (agent, tool,
  amount, counterparty, arguments) is denied outright instead of creating a new
  approval request. `denialTtlSeconds` sets the duration; `0` turns it off. The
  last human answer for a request wins: a denial withdraws an earlier unused
  approval of the same request, and an approval lifts an earlier denial.
  (core)
- Amounts are no longer shown with a fixed `$` sign. Policies without
  `currency` still read exactly as before. (core, cli)

### Compatibility

Existing policy files load and decide as before, with one intended
difference: retrying a request a human denied in the last 24 hours now gets a
denial instead of a new approval request. Add `denialTtlSeconds: 0` to keep
the old behaviour.

### Internal

- Tests strip every `SHOTOKU_*` environment variable before running, so a
  machine-wide `SHOTOKU_LEDGER` or Telegram token can never reach a test.
