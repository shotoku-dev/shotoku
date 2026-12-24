# Writing Policies

A policy is the set of rules Shotoku checks every time an agent wants to act. It is a single YAML file you own, version, and read. No rule lives in the cloud; the file on your disk is the whole policy.

This guide covers how rules are written, how they are matched, and the patterns you will reach for most.

---

## Where the policy lives

By default, Shotoku looks for `policy.yaml` in the current directory. `shotoku init` creates a starter one for you. Point at a different file with `--policy <path>` on the `authorize` command, or set `policyPath` when calling `authorize()` from code.

---

## The shape of a policy

```yaml
rules:
  - resource: openai.com
    verdict: approved
    maxAmount: 50
    maxDailyAmount: 200

defaultVerdict: pending_approval
```

A policy has three main parts:

- **`rules`** — an ordered list. Each rule describes which requests it matches and what to decide.
- **`defaultVerdict`** — the fallback when no rule matches. Optional; defaults to `pending_approval`.
- **`budgets`** — total spend ceilings per agent, across every resource. Optional; see [Agent budgets](#agent-budgets).

And a few optional settings:

- **`currency`** — the ISO code every amount in the policy is in. Defaults to `USD`. See [Currency](#currency).
- **`tools`** — where to read amount, currency and counterparty in a tool call's arguments. See [Reading amounts from tool arguments](#reading-amounts-from-tool-arguments).
- **`denialTtlSeconds`** — how long a human "no" stands. Defaults to 86400 (24 h). See [When a human says no](#when-a-human-says-no).
- **`grantTtlSeconds`** — how long a human "yes" can be redeemed. Defaults to 900 (15 min).
- **`roles`** — named groups of people who may answer approval requests, used by a rule's `approvers`. See [Who may approve](#who-may-approve).

---

## How matching works

Rules are evaluated **top to bottom. The first rule that matches wins** — later rules are not consulted. If no rule matches, `defaultVerdict` applies.

A rule matches a request when **all** of these are true:

1. The `resource` matches — an exact string, or a pattern with `*` anywhere in it, standing for any run of characters (none included): `"*"` matches anything, `demo-bank__*` every tool of that server, `*.openai.com` every subdomain, `mail__*_email` both `mail__send_email` and `mail__draft_email`. Every other character is literal, and case counts.
2. The `actor` matches — the request's actor matches the rule's `actor` pattern, or the rule omits `actor` (then it matches every actor).
3. The `actions` matches — the request's action is in the rule's `actions` list, or the rule omits `actions` (then it matches every action).
4. The `rails` matches — the request's `rail` is in the rule's `rails` list, or the rule omits `rails` (then it matches every rail).
5. The `recipients` matches — the request's `recipient` is in the rule's `recipients` list, or the rule omits `recipients` (then it matches any recipient, or none).

Because the first match wins, **put your most specific rules first and your catch-alls last.**

---

## A rule's fields

```yaml
- resource: openai.com      # required
  actor: team-*             # optional — match only these actors
  actions: [api_call]       # optional — match only these action types
  rails: [api]              # optional — match only these execution rails
  recipients: ["0xAbC…"]    # optional — match only payments to these addresses
  verdict: approved         # required
  maxAmount: 50             # optional
  maxDailyAmount: 200       # optional
  dailyLimitPer: recipient  # optional — count maxDailyAmount per counterparty
  scope: shared             # optional — count maxDailyAmount for every agent the rule names
  overLimit: pending_approval # optional
  approvers: [telegram:111222333] # optional — who may answer what this rule asks
```

| Field | Required | What it does |
|---|---|---|
| `resource` | yes | The domain or service this rule applies to. `*` is a wildcard (e.g. `openai.com/*`, `*.openai.com`). |
| `actor` | no | Restricts the rule to actors matching this pattern. `*` is a wildcard, so `team-*` matches `team-alpha`, `team-billing`, etc. Omit to match all actors. |
| `actions` | no | Restricts the rule to specific action types (`purchase`, `api_call`, `execute_code`, `send_email`, `mcp_tool`, `custom`). Omit to match all actions. |
| `rails` | no | Restricts the rule to specific execution rails (`x402`, `mcp`, `api`, `code`, `custom`). Omit to match all rails. |
| `recipients` | no | Restricts the rule to payments to these exact recipients (an x402 `payTo`, for example). EVM `0x` addresses compare case-insensitively. A request with no recipient does not match. Omit to match any recipient. |
| `verdict` | yes | What to decide when the rule matches: `approved`, `denied`, or `pending_approval`. |
| `maxAmount` | no | Per-transaction cap. A matching request above this amount is **denied**, even if `verdict` is `approved`. |
| `maxDailyAmount` | no | Rolling 24-hour spend cap for this resource. If today's approved spend plus this request would exceed it, the request is **denied**. |
| `overLimit` | no | What a request over `maxAmount` or `maxDailyAmount` gets: `denied` (the default) or `pending_approval`, which asks a human instead. Only on a rule with `verdict: approved` and at least one limit. A string applies to both limits; to set each one, use `overLimit: { maxAmount: pending_approval, maxDailyAmount: denied }`. A limit the object does not name is denied. |
| `scope` | no | Whose spend `maxDailyAmount` counts. `per_actor` (the default): the requesting agent's alone, so two agents each have the full limit. `shared`: every agent the rule's `actor` matches (all agents, without one) draws on one daily limit, per resource or, with `dailyLimitPer: recipient`, per counterparty. Needs `maxDailyAmount`. |
| `approvers` | no | Who may approve or deny a request this rule sends to a human: role names from `roles`, or identities as approvals record them (`telegram:<id>`, `cli:<user>@<host>`, `dashboard:<name>`). See [Who may approve](#who-may-approve). |
| `dailyLimitPer` | no | What `maxDailyAmount` is counted per. `resource` (the default): per actor and resource. `recipient`: per actor, resource **and counterparty**, so each vendor has its own ceiling. A request with no recipient cannot be checked against it and is held for a human. Needs `maxDailyAmount`. |

A few things worth knowing:

- **A request with no `amount` is held for approval when the matched rule has `maxAmount` or `maxDailyAmount`.** A missing amount is not zero: the limit cannot be checked, so a human decides (`Amount unknown; the $100 per-transaction limit cannot be checked`). A wrapped MCP tool carries an amount only when a [`tools`](#reading-amounts-from-tool-arguments) mapping or a pricer gives it one; otherwise a limit on its rule holds every call. Give tools that cost nothing a rule without limits.
- The daily total is computed from the ledger — only **approved** decisions for the same actor and resource count toward it. Denied and pending requests do not consume budget.
- `maxDailyAmount` is **per agent** unless `scope: shared` counts it for every agent the rule names, and **per resource** unless `dailyLimitPer: recipient` makes it per counterparty. A `resource: "*"` rule with `maxDailyAmount: 200` allows 200 for each distinct resource, not 200 in total. To cap an agent's total, use [`budgets`](#agent-budgets).
- The limits act as a safety net on top of an `approved` verdict. A rule can say "approved" and still produce a denial if a cap is exceeded — and the decision will tell the user which cap.
- **Unknown fields are rejected, not ignored.** A typo like `maxAmonut` makes the whole policy invalid rather than silently dropping the cap. A misspelled limit should fail loudly, not quietly weaken your policy.

---

## Agent budgets

Rule limits cap spend per vendor. A budget caps an agent's **total** spend across every resource, over a rolling 24 hours.

```yaml
rules:
  - resource: "*"
    actions: [purchase]
    verdict: approved

budgets:
  - actor: "*"              # every agent gets its own 100 a day
    maxDailyAmount: 100

  - actor: "research-*"     # research agents also share one 30 a day pool
    maxDailyAmount: 30
    scope: shared
```

| Field | Required | What it does |
|---|---|---|
| `actor` | yes | Which actors the budget applies to. `*` is a wildcard. |
| `maxDailyAmount` | yes | Rolling 24-hour ceiling on approved spend, across all resources. |
| `scope` | no | `per_actor` (default): each matching actor has its own ceiling. `shared`: all matching actors draw from one pool. |

How budgets behave:

- **Every matching budget applies**, unlike rules. A request must fit under all of them, so the tightest one decides.
- They run **after** the rules, and only on requests the rules approved — including ones approved by `defaultVerdict: approved`. A budget can turn an approval into a denial; it never approves anything.
- **A human approval does not lift a budget.** If an approved pending request would exceed a budget when the agent retries, it is denied, and the approval stays redeemable until it expires.
- They count only requests that carry an `amount`.
- **Use `scope: shared` when the agent controls its own name.** A per-actor budget is only as strong as the actor name: an agent that can set it (an HTTP header, a self-chosen ID) gets a fresh budget by inventing a new name. A shared `actor: "*"` budget is a hard ceiling for everyone, whatever they call themselves.

---

## Currency

```yaml
currency: EUR
rules:
  - resource: demo-bank__pay_invoice
    verdict: approved
    maxAmount: 2000
```

Every amount in the policy (`maxAmount`, `maxDailyAmount`, budgets) is in this currency, and reasons and approval requests show it: `Amount €2500 exceeds per-transaction limit of €2000`. Without `currency`, amounts are dollars, as they always were.

A request can say which currency its amount is in (`currency` on the request, or read by a [`tools`](#reading-amounts-from-tool-arguments) mapping). **Shotoku never converts.** An amount in another currency is treated as unknown: against a rule's limits it is held for a human, and against an agent budget it is denied. Daily totals only count spend in the policy currency. One ledger, one currency.

---

## Reading amounts from tool arguments

A wrapped MCP tool's amount, currency and counterparty are somewhere in its arguments. `tools` says where, so a custom server can be spend-limited without code:

```yaml
currency: EUR
tools:
  - resource: demo-bank__pay_invoice   # pattern, like a rule; first match wins
    amount: amount_eur                 # argument holding the amount
    currency: EUR                      # fixed currency…  or  currencyFrom: <argument>
    recipient: vendor_id               # argument holding the counterparty
    show: [invoice_id]                 # arguments shown to the approver
rules:
  - resource: demo-bank__pay_invoice
    verdict: approved
    maxAmount: 2000
```

| Field | What it does |
|---|---|
| `resource` | Which tool this applies to. `*` is a wildcard. |
| `amount` | The argument holding the amount. Dotted paths reach nested values: `payment.value`. |
| `currency` / `currencyFrom` | The amount's currency: fixed, or read from an argument. Not both. |
| `recipient` | The argument holding the counterparty. It is matched by rule `recipients`, counted by `dailyLimitPer: recipient`, and bound to approvals. |
| `show` | Arguments whose values the human sees in the approval request (Telegram, `shotoku status`, the TUI, the dashboard). |

How it behaves:

- **It takes precedence over a pricer.** Where a mapping names a field, that field comes from the arguments, even if a pricer also quoted one.
- **Unreadable means unknown, never zero.** A missing argument, a non-number, a negative number or an exponent like `"1e9"` gives no amount, so a limited rule holds the call. Numbers sent as plain decimal strings (`"1999.90"`) are accepted. If `currencyFrom` cannot be read, the amount is dropped too.
- **`show` is also for tools without an amount.** For an email tool, `show: [to]` (or `[to, subject]`) records who it went to, so an agent sending data out leaves more than the argument names `to, subject, body` in the ledger:

  ```yaml
  tools:
    - resource: mail__send_email
      show: [to, subject]
  rules:
    - resource: mail__send_email
      verdict: approved
  ```

  The MCP server warns at startup about a wrapped tool that sends data out and has no `show`. It recognises such tools by name (send, email, post, publish, upload, share, message, webhook, fetch, export…), or by `"outbound"` in the upstreams file: `true` for all of a server's tools, a list of tool names for some, `false` for none.
- **Values listed in `show` are recorded in the ledger and sent to your phone** if you use [phone approvals](phone-approvals.md). Everything else stays out, as before: only argument names are recorded. Do not `show` an argument that carries a secret. Shown values are cut to 200 characters and flattened to one line.

---

## When a human says no

When a human denies a pending request, for `denialTtlSeconds` (24 hours by default):

- **The same request** (same agent, tool, amount, counterparty and arguments) is denied outright. The agent gets a final denial and no new approval request is created, so a retrying agent cannot ask the same question until someone taps the wrong button.
- **Every other request from the same agent, with the same tool, to the same counterparty goes to a human**, whatever its amount, even when the rules would approve it. Without this, an agent told no for a €149 refund could ask €148, then €100 under the limit, and get it with no human. A request with no counterparty is held by agent and tool alone. Approving one of those requests lets that one through, and the hold stays on for the others.

```yaml
denialTtlSeconds: 3600   # one hour; 0 turns this off
rules:
  - resource: demo-bank__update_vendor_iban
    verdict: pending_approval
```

- The last human answer wins: approving an identical request after denying it lifts the denial, and denying after approving withdraws the approval.
- It never turns a denial into a question. Changing the policy to allow the request does not lift the hold: the request goes to a human until the denial expires. Set `denialTtlSeconds: 0` to let a new policy apply at once.
- The message the agent gets never suggests retrying with less.

---

## Who may approve

By default anyone who can run Shotoku (the terminal, the TUI, the dashboard, the Telegram bot's owner) can answer any request. `approvers` restricts that per rule:

```yaml
roles:
  cfo: [telegram:111222333, cli:marie@finance-pc]
  support-lead: [telegram:444555666]
rules:
  - resource: demo-bank__pay_invoice
    verdict: approved
    maxAmount: 2000
    overLimit: pending_approval
    approvers: [cfo]
  - resource: shop__refund
    verdict: pending_approval
    approvers: [support-lead, cli:ops@desk]
```

- **An identity is the channel's name for the person answering**, exactly as the ledger records it in `via`: `telegram:<user id>` for a tap on the phone, `cli:<OS user>@<host>` and `tui:…` on the machine, `dashboard:<name>` for `shotoku ui --as <name>` (or `SHOTOKU_UI_IDENTITY`; the OS user otherwise), `mcp:<agent>` for the MCP approval tools. `shotoku decision <id>` shows the approvers a decision needs.
- **Both approving and denying are checked.** A denial holds later requests for 24 hours, so it is as much a decision as an approval.
- **The approvers are fixed when the question is asked** and recorded on the pending decision. Roles are resolved when the answer comes, with the policy as it is then: removing someone from a role takes effect at once. A role the policy no longer defines, or a policy that cannot be read, refuses every answer.
- **A refused answer is recorded.** The ledger gets an `approval_rejected` record (who tried, approve or deny, why), `shotoku history` shows it, and the request stays pending for someone who may answer it.
- A role name cannot contain `:`; an entry with `:` is an identity. A role the policy does not define is an error, not an empty list.
- A rule that can ask a human and has no `approvers` keeps the old behaviour, and the policy warnings name it.

**What the person who decides sees.** Every surface that asks (Telegram, the dashboard, the TUI, `shotoku status`, `shotoku decision`, the webhook) shows the same things: the agent, the tool or vendor, the amount in its currency and where it came from (a pricer's quote, an argument), the counterparty, the arguments your policy lists under [`show`](#reading-amounts-from-tool-arguments), the reasons the policy gave, and the approvers it needs. Not the other arguments, and nothing from outside Shotoku: whether the invoice exists, whether the supplier's bank details changed last week, what the customer's history is. Put what the approver needs to judge in `show`; checking requests against your own records is for your application, before it calls.

**What this does not protect against.** An identity is what the channel says: `cli:marie@finance-pc` is whoever runs as that OS user on that machine, and `dashboard:<name>` is what `--as` was given. And a program that can write the ledger file can append any approval it likes. Approver roles stop the wrong person answering through Shotoku; they are not authentication. Signed approvals and single sign-on are not part of Shotoku today.

---

## The policy is on the record

Every decision records `policyHash`, the fingerprint of the policy that gave it: `sha256` of the validated policy as canonical JSON, so comments and layout do not change it. When the fingerprint differs from the last one the ledger saw, a `policy_change` record is written just before the decision. `shotoku history` shows it between the decisions it separates:

```
✗  dec_8746ab35d22c  ap-agent  purchase  bank__pay €9000  12m ago
⟳  POLICY CHANGED  sha256:3f9a1c0be2d4 → sha256:a71e09c4d5f2  2m ago
✓  dec_d3f692d57bb3  ap-agent  purchase  bank__pay €9000  2m ago
```

Its time is when Shotoku first used the new policy, not when the file was edited; the record also carries the file's own modification date, which anyone can set. Who edited the file is not known to Shotoku.

## Policy warnings

Some policies are valid and still leave a door open. The MCP server prints these warnings on stderr when it starts, and `shotoku status` and `shotoku ui` print them too. They never change a verdict.

- **A spending rule with no total budget.** A rule that approves amounts under a limit, with no [budget](#agent-budgets) covering its agents, lets many payments under the limit all pass: 20 payments of €2,000 to 10 suppliers in a minute. A budget for `*`, or one matching the rule's `actor`, covers it.
- **A rule that can ask a human but has no `approvers`.**
- **A tool that sends data out and records none of its arguments** (see `show` above).

---

## Worked examples

### Allowlist a vendor with limits

```yaml
rules:
  - resource: openai.com
    verdict: approved
    maxAmount: 50
    maxDailyAmount: 200
```

Approves OpenAI spending up to $50 per call and $200 per day. The 201st dollar in a day is denied with a budget reason.

### Require a human for a whole category

```yaml
rules:
  - resource: "*"
    actions: [send_email, execute_code]
    verdict: pending_approval
```

Any email or code execution, to any resource, is held for human approval.

### Approve small, escalate large

```yaml
rules:
  - resource: paypal__create_refund
    verdict: approved
    maxAmount: 100                # refunds up to $100 go through on their own
    maxDailyAmount: 1000
    overLimit: pending_approval   # a bigger one waits for a human
```

A $89 refund is approved. A $480 refund exceeds `maxAmount`, and instead of a denial it becomes `pending_approval`, with the exceeded limit as the reason. Once a human runs `shotoku approve`, the agent's identical retry goes through and counts toward the $1000 daily limit.

Without `overLimit`, a request over a limit is **denied**. Rules do not fall through: a second, lower rule for the same resource never sees it. Agent [`budgets`](#agent-budgets) are not affected by `overLimit`: over a budget is always a denial, even after a human approves.

### Cap the total, whatever the vendor

```yaml
rules:
  - resource: "*"
    actions: [purchase]
    verdict: approved
    maxAmount: 5

budgets:
  - actor: "*"
    maxDailyAmount: 50
    scope: shared
```

Any single purchase up to $5 goes through, but all agents together never spend more than $50 a day.

### Cap each vendor, ask above a threshold

The accounts-payable case: invoices up to €2000 go through, larger ones need a human, and no vendor receives more than €5000 in 24 hours, approval or not. The full file is [examples/demo-bank/policy.yaml](../../examples/demo-bank/policy.yaml).

```yaml
currency: EUR
tools:
  - resource: demo-bank__pay_invoice
    amount: amount_eur
    currency: EUR
    recipient: vendor_id
    show: [invoice_id]
  - resource: demo-bank__update_vendor_iban
    recipient: vendor_id
    show: [new_iban]
rules:
  - resource: demo-bank__pay_invoice
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    dailyLimitPer: recipient
    overLimit:
      maxAmount: pending_approval   # a large invoice: ask
      maxDailyAmount: denied        # past €5000 to one vendor today: no
  - resource: demo-bank__update_vendor_iban
    verdict: pending_approval
defaultVerdict: denied
```

`overLimit: pending_approval` instead would send the daily cap to a human too.

With more than one paying agent, add `scope: shared` to the rule: otherwise each agent has its own €5000 per vendor, and two of them can pay one vendor €7600 in a day. With it, the €5000 holds for the vendor whichever agent pays, even when two agents in two processes pay at the same moment: `authorize()` holds the ledger lock from reading the totals to recording the decision.

```yaml
rules:
  - resource: demo-bank__pay_invoice
    actor: "ap-*"
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    dailyLimitPer: recipient
    scope: shared          # one €5000 per vendor for every ap-* agent together
```

Every limit is checked before the verdict, and a limit that denies wins over one that asks: a €4200 invoice to a vendor already paid €4200 today is refused outright, not sent for approval. A human approval lifts only the limits it was asked about. If the daily cap is reached between the approval and the agent's retry (a €1900 invoice paid meanwhile), the retry is checked again: refused with `maxDailyAmount: denied`, or a new question naming both limits with `pending_approval`. A different ceiling for one vendor is a rule with `recipients: [V-042]` placed above the general one.

### Default deny

```yaml
rules:
  - resource: openai.com
    verdict: approved
    maxAmount: 50

defaultVerdict: denied
```

Only OpenAI is allowed. Everything else is denied outright instead of waiting for approval.

---

## Common patterns

- **Allowlist + hold the rest.** List the resources you trust with `approved` and limits, then set `defaultVerdict: pending_approval`. This is the starter policy, and a sane default: known vendors flow, everything new pauses for you.
- **Hard wall.** Set `defaultVerdict: denied` when you want unknown resources blocked, not queued.
- **Per-rail rules.** Combine `resource` with `actions` to authorize, say, `purchase` on a payment endpoint while denying `execute_code` everywhere.

---

## Testing a policy

You do not have to guess, and you do not have to write to your ledger to find out.

```bash
shotoku policy check
```

says whether the file is valid (and if not, the field at fault), what it holds, its fingerprint, and the [policy warnings](#policy-warnings).

```bash
shotoku policy try --actor ap-agent --resource demo-bank__pay_invoice \
  --args '{"amount_eur": 1900, "vendor_id": "V-STEEL"}' --times 3
```

shows what the policy decides, with the reasons. It runs the real `authorize()` against a throwaway ledger that is deleted afterwards; nothing is recorded in yours. The request is a tool call by default (`--action mcp_tool`); give `--args` to go through your `tools` mapping as a wrapped call would, or `--amount`, `--currency` and `--recipient` directly. `--times 3` makes the same request three times in a row, each approved one counting toward the next, which is how to see a daily or per-supplier limit at work: here the third invoice is refused. `--from-ledger` starts from a copy of your ledger instead of an empty one, with today's totals and the open approvals and denials.

For limits over time, set a [simulated clock](#simulated-time).

## Simulated time

`SHOTOKU_CLOCK_FILE` names a JSON file that every Shotoku process (the CLI, the MCP server, the dashboard, the Telegram bot) takes the time from: decision timestamps, the 24-hour windows of limits and budgets, how long approvals and denials last.

```json
{ "r0": 1798106533647, "s0": 1799053200000, "x": 60 }
```

At real time `r0` (milliseconds since 1970) it was simulated time `s0`, and simulated time runs `x` times faster: 60 is an hour a minute, 0 stops the clock at `s0`. The file is reread every 100 ms, so a test can move time while Shotoku runs, and the time never goes back. A file that cannot be read stops the process; the MCP server and `shotoku where` say when time is simulated. Code that embeds Shotoku can pass `clock` to `authorize()` and `approve()` instead.

It is configuration, like the policy path: nothing an agent sends can change the time, and whoever can set it can also change the policy. Do not set it in production.

---

## Starter templates

Ready-made policies you can copy to `policy.yaml` and adapt:

- [`examples/policy-payments.yaml`](../examples/policy-payments.yaml) — cap agent spending per vendor, hold the rest
- [`examples/policy-email.yaml`](../examples/policy-email.yaml) — auto-approve known recipients, review the rest
- [`examples/policy-file-access.yaml`](../examples/policy-file-access.yaml) — allow the workspace scope, block system scopes
- [`examples/policy-x402.yaml`](../examples/policy-x402.yaml) — micropayments over the x402 rail

---

## Related

- **[Quickstart](quickstart.md)** — the five-minute tour
- **[API reference](api.md)** — the `Policy` and `PolicyRule` types in full
