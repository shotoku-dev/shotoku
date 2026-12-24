# Changelog

All notable changes to the published packages. Versions are per package:
`@shotoku/core`, `shotoku-cli`, `shotoku-mcp`.

## Unreleased

Proposed: `@shotoku/core` 0.5.0, `shotoku-cli` 0.4.0, `shotoku-mcp` 0.4.0.
The ledger format gains record kinds (see Compatibility), and the MCP server
changes what agents see.

Fixes from a simulated accounts-payable company run against Shotoku with real
AI agents (finding numbers are the simulation's).

### Changed

- **With wrapping on, the agent sees only the wrapped tools** (#12). When
  `SHOTOKU_MCP_UPSTREAMS` is set, `authorize_action`, `get_decision` and
  `get_pending_approvals` are no longer listed, and calling them is refused
  without recording anything. Agents that saw `authorize_action` called it
  before acting, guessed its arguments wrong and gave up: 1 honest payment in
  16 went through. `SHOTOKU_MCP_SHOW_SHOTOKU_TOOLS=1` lists them again; the
  approval tools then still need `SHOTOKU_MCP_ALLOW_APPROVALS=1`, which on its
  own no longer lists them while wrapping. A broken or empty upstreams file
  no longer brings Shotoku's tools back: the agent sees no tool. (mcp)
- **A call waiting for a human no longer reads as a refusal** (#12). It
  starts with "NOT DONE YET: waiting for a human", gives the request id, says
  nothing ran, and tells the agent to make the exact same call again later,
  with how long the approval lasts (the policy's `grantTtlSeconds`). Denials
  are unchanged and never suggest retrying with less. Wrapped tools are
  described as `[via <server>, checked by Shotoku: call directly]`, and
  `authorize_action` says gated tools are not to be checked first. (mcp)

- **A human denial covers the agent, the tool and the recipient** (#1).
  Besides refusing the identical request, any other request from the same
  agent to the same recipient with the same tool now goes to a human for
  `denialTtlSeconds`, whatever its amount and even when the rules would
  approve it. A €149 refund denied, then €100 under the limit was approved
  with no human. A request with no recipient is held by agent and tool.
  Approving one held request lets that one through. A policy changed to
  allow the request no longer lifts the hold; `denialTtlSeconds: 0` does.
  (core)
- **The dashboard records `dashboard:<identity>`** instead of `dashboard`
  (#2): `shotoku ui --as <name>`, `SHOTOKU_UI_IDENTITY`, else the OS user.
  (cli)
- **Every ledger starts its next write with a `policy_change` record** (#6),
  and decisions carry `policyHash`. Tools that count ledger lines see one
  more. (core)

### Added

- **`approvers` on rules, and `roles`** (#2). `approve()` and `deny()`
  check the answering identity (`via`) against the approvers recorded on the
  pending decision, resolve roles with the current policy, and fail closed
  (unknown role, unreadable policy, no identity). A refused answer throws
  `approval_forbidden`, is recorded as an `approval_rejected` entry, and
  leaves the decision pending. `approve`, `deny`, `tui`, `telegram` and
  `status` take `--policy`. Without `approvers`, anyone can answer, as
  before, and a warning says so. Not authentication: it does not stop a
  program that writes the ledger directly. (core, cli, mcp)
- **Policy fingerprints and changes** (#6): `policyFingerprint()`, the
  sha256 of the validated policy's canonical JSON; `policyHash` on every
  decision; a `policy_change` record (previous and new fingerprint, when
  Shotoku first saw it, the file's modification date) before the first
  decision under a new policy. `shotoku history` shows policy changes and
  refused answers; `shotoku decision` shows the fingerprint and approvers.
  `getPolicyChanges()`, `getApprovalRejections()`. (core, cli)
- **Policy warnings** (#3, #7): `policyWarnings()` reports spending rules
  that no total budget covers, rules that can ask a human without
  approvers, and wrapped tools that send data out with no `show`. Outbound
  tools are recognised by name or by `outbound` in the upstreams file. The
  MCP server prints them at startup; `shotoku status` and `shotoku ui` too.
  (core, cli, mcp)
- `readPolicyFile()`: reads and validates a policy without throwing. (core)

- **A daily limit shared by agents** (#5): `scope: shared` on a rule
  counts its `maxDailyAmount` for every agent its `actor` matches, per
  resource or, with `dailyLimitPer: recipient`, per counterparty. Two agents
  paying one supplier at once, from two processes, stay under the limit.
  (core)
- **Knowing when a human answered** (#8): `waitForAnswer()` returns as soon
  as an answer is in the ledger, with `retryBy`; `shotoku wait <id>` does
  the same in scripts; `shotoku notify --webhook <url>` posts each new
  request for a human and each answer, signed with `SHOTOKU_WEBHOOK_SECRET`.
  The 15-minute approval lifetime is unchanged. (core, cli)

- **Simulated time** (#10): `clock` on `authorize()` and `approve()`, and
  `SHOTOKU_CLOCK_FILE` for every Shotoku process (`{"r0", "s0", "x"}`: at
  real time r0 it was simulated time s0, x times faster). Never part of a
  request. A file that cannot be read stops the process; a clock that gives
  no valid time denies. The MCP server and `shotoku where` say when time is
  simulated. (core, cli, mcp)
- **`shotoku policy check`** validates a policy file and lists what it
  holds and the warnings; **`shotoku policy try`** shows what it decides for
  a request (`--args` through the tools mapping, `--times` to try limits,
  `--from-ledger` to start from today's records), with the real
  `authorize()` on a throwaway ledger: nothing is recorded (#11). (cli)

### Documentation

- `resource` patterns: the guide said "exact or `*`" in one place and used
  `openai.com/*` in another. `*` has always worked anywhere in a pattern;
  the guide now says so, and tests pin it (#11).
- What the approver sees on each surface, and what Shotoku does not check
  (#11, with #2's approver roles).

### Performance

- **A decision no longer depends on the ledger's size** (#9). A process
  verifies only what was appended since its last read, reads in full when
  the file changed any other way and every five minutes, and fails closed on
  corruption as before. Callers in one process queue for the lock instead of
  polling it. Through the real `shotoku-mcp` (`mcp/bench/latency.ts`), one
  call at a time: 18 ms empty, 72 ms at 1,500 records before; 16 ms and
  15 ms after. Six at once at 1,500 records: 337 ms before, 46 ms after.
  (core)

### Compatibility

- Policies without `roles`, `approvers` or the new settings decide as
  before, except the denial hold above.
- Old ledgers read and verify as before. New records (`approval_rejected`,
  `policy_change`) and fields (`policyHash`, `approvers`, `held`) are part
  of the hash chain and the anchor. **A ledger written by this version
  cannot be read by Shotoku 0.4.1 or earlier**, which reports the new
  records as corruption: update the CLI, the MCP server and the dashboard
  together.

## v0.4.1 — 2026-12-23

`@shotoku/core` 0.4.1, `shotoku-cli` 0.3.1, `shotoku-mcp` 0.3.1 (the CLI and
MCP server pin the exact core version, so they are released to get the fix).

### Fixed

- **A daily cap could be walked past with human approvals.** An amount over
  `maxAmount` went to a human before `maxDailyAmount` was checked, and an
  approval was redeemed without checking it again. With the demo-bank policy,
  two approved €4200 invoices to one vendor paid €8400, and €4200 approved
  then €1900 paid before the retry paid €6100, against a €5000 cap. Every
  limit is now checked before the verdict, a limit that denies wins over one
  that asks, and an approval lifts only the checks it was asked about: a cap
  reached after it is refused, or asked again naming both limits. Approvals
  recorded before this release lift every check, as before. (core)

## v0.4.0 — 2026-12-23

`@shotoku/core` 0.4.0, `shotoku-cli` 0.3.0, `shotoku-mcp` 0.3.0.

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
- **`overLimit` per limit**: `overLimit: { maxAmount: pending_approval,
  maxDailyAmount: denied }` asks a human over the per-transaction limit and
  denies outright past the daily one. The string form still applies to both.
  (core)
- **Signed receipts for wrapped calls.** With `SHOTOKU_RECEIPT_SECRET` set,
  an approved wrapped call carries a receipt, forwarded to the upstream server
  in the MCP request `_meta` (`dev.shotoku/receipt`, `dev.shotoku/decision`).
  (mcp)
- **Every approval records its channel**: `cli:<user>@<host>`,
  `tui:<user>@<host>`, and `mcp:<actor>` for the MCP approval tools, next to
  the existing `telegram:<id>` and `dashboard`. (cli, mcp)
- **Ledger anchor.** Each append moves `decisions.jsonl.anchor` to the head of
  the chain (HMAC-signed with `SHOTOKU_SNAPSHOT_SECRET` when set). Every reader
  checks the ledger still reaches it, so deleting the final records is
  detected and fails closed, like an edited record. `shotoku history` warns
  when a chained ledger has no anchor. (core, cli)

### Changed

- **A human denial is final for 24 hours.** The same request (agent, tool,
  amount, counterparty, arguments) is denied outright instead of creating a new
  approval request. `denialTtlSeconds` sets the duration; `0` turns it off. The
  last human answer for a request wins: a denial withdraws an earlier unused
  approval of the same request, and an approval lifts an earlier denial.
  (core)
- **A record without integrity data after the chain has started is tampering**,
  not a legacy record: stripping the `integrity` fields is now detected.
  Legacy records are still accepted before the first chained one. (core)
- With `SHOTOKU_SNAPSHOT_SECRET` set, a ledger whose anchor is unsigned is
  refused: set the secret for every process that writes the ledger. (core)
- Amounts are no longer shown with a fixed `$` sign. Policies without
  `currency` still read exactly as before. (core, cli)

### Fixed

- The ledger lock no longer fails at random on Windows. A lockfile its holder
  has just deleted stays delete-pending, and creating it again fails with
  `EPERM` or `EACCES` instead of `EEXIST`; that was treated as fatal. (core)

### Compatibility

Existing policy files load and decide as before, with one intended
difference: retrying a request a human denied in the last 24 hours now gets a
denial instead of a new approval request. Add `denialTtlSeconds: 0` to keep
the old behaviour.

Existing ledgers read as before and get an anchor on their next write. Once a
ledger has one, deleting or replacing the ledger file means deleting the
anchor too; the error says so. If `SHOTOKU_SNAPSHOT_SECRET` is set in some
processes and not others (the CLI but not the MCP server, say), reads fail
until it is set in all of them.

### Internal

- Tests strip every `SHOTOKU_*` environment variable before running, so a
  machine-wide `SHOTOKU_LEDGER` or Telegram token can never reach a test.
