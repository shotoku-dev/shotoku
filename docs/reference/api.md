# API Reference

This document covers the core `authorize()` function and the types it uses. If you are building an agent and want to check whether an action is allowed before it runs, this is the right place to start.

Plain-English model:

- A **request** is what the agent wants to do.
- A **policy** is your local checklist for what is allowed.
- A **decision** is Shotoku's answer: approved, denied, or pending human approval.
- The **ledger** is the local audit log. It records what was asked, what Shotoku decided, and why.

---

## `authorize(request, options)`

The main function. You describe what the agent wants to do, point it at your policy file and ledger, and it returns a decision.

```ts
import { authorize } from "@shotoku/core";

const response = await authorize(
  {
    actor: "agent-001",
    action: "api_call",
    resource: "api.openai.com",
    amount: 0.02,
  },
  {
    policyPath: "./policy.yaml",
    ledgerPath: "./data/decisions.jsonl",
  },
);
```

Under the hood it:
1. Loads your policy file
2. Reads rolling 24-hour spend totals from the ledger
3. Evaluates the request against your rules
4. Writes the decision to the ledger
5. Returns the result

Shotoku fails closed. If a request is malformed, the policy file is missing or invalid, or the ledger is corrupt, Shotoku does not approve the action.

### Options

| Field | Required | What it does |
|---|---|---|
| `policyPath` | yes | Path to your `policy.yaml` rules file |
| `ledgerPath` | yes | Path to the local file where decisions are stored |
| `arguments` | no | A tool call's raw arguments, read through the policy's `tools` mapping |
| `receiptSecret` | no | Signs a receipt on approved decisions |
| `clock` | no | `() => Date`, the current time. Defaults to `SHOTOKU_CLOCK_FILE`, else the system time. Never taken from the request. See [Simulated time](../guides/policies.md#simulated-time) |

---

## `approve(decisionId, options)` and `deny(decisionId, options)`

Resolve a `pending_approval` decision. `approve` lets the action proceed; `deny` blocks it. Both **append a new record** to the ledger — the original decision is never modified, so the audit trail stays intact.

```ts
import { approve, deny } from "@shotoku/core";

const result = await approve("dec_abc123", { ledgerPath: "data/decisions.jsonl" });
// result.approvalId -> "apr_..."
// result.verdict    -> "approved"
```

They throw if the decision does not exist, is not pending, or has already been resolved, and with code `approval_forbidden` when the decision names [approvers](../guides/policies.md#who-may-approve) and `via` is not one of them (the attempt is then recorded as an `approval_rejected` entry). The CLI turns these into readable errors rather than stack traces.

| Field | Required | What it does |
|---|---|---|
| `ledgerPath` | yes | Path to the local ledger file |
| `via` | no | Who is answering, as the channel names them (`telegram:<id>`, `cli:<user>@<host>`, `dashboard:<name>`). Recorded on the approval and checked against the decision's approvers |
| `policyPath` | no | Resolves the roles a decision's approvers name. A decision that names a role cannot be answered without it |
| `clock` | no | The current time, as for `authorize()` |

Each returns an [`ApprovalEntry`](#approvalentry).

---

## `waitForAnswer(decisionId, options)`

Waits until a human approves or denies a pending decision, from any process.

```ts
import { authorize, waitForAnswer } from "@shotoku/core";

const first = await authorize(request, options);
if (first.status === "pending_approval") {
  const answer = await waitForAnswer(first.decisionId, { ledgerPath, policyPath });
  if (answer.status === "approved") {
    const retry = await authorize(request, options); // before answer.retryBy
  }
}
```

| Field | Default | What it does |
|---|---|---|
| `ledgerPath` | required | Path to the local ledger file |
| `policyPath` | — | Reads `grantTtlSeconds` for `retryBy`; 15 minutes without it |
| `timeoutMs` | 15 minutes | How long to wait |
| `pollMs` | 500 | How often to look at the ledger |
| `signal` | — | An `AbortSignal` that stops the wait |

Returns `{ status: "approved", approval, retryBy }`, `{ status: "denied", approval }`, or `{ status: "pending_approval" }` when the time runs out or the signal aborts. It throws if the decision does not exist or is not pending. It only reports the answer: the approved action still has to be called again, identically, before `retryBy`.

---

## `AuthorizeRequest`

Describes the action an agent wants to take.

```ts
interface AuthorizeRequest {
  readonly actor: string;
  readonly action: AgentAction;
  readonly resource: string;
  readonly rail?: ExecutionRail;
  readonly amount?: number;
  readonly currency?: string;
  readonly recipient?: string;
  readonly context?: Record<string, unknown>;
}
```

| Field | What it means |
|---|---|
| `actor` | Who is requesting the action — a name or ID for your agent, e.g. `"agent-001"` |
| `action` | The category of action being requested — see `AgentAction` below |
| `resource` | What the agent is acting on — a domain, API endpoint, or service name |
| `rail` | Optional: the execution channel being used (`"x402"`, `"mcp"`, `"api"`, etc.) |
| `amount` | Optional: how much this action costs, in the policy's currency (USD unless the policy sets `currency`), if it involves spending. Leave it out only when the action costs nothing: a matched rule with `maxAmount` or `maxDailyAmount` returns `pending_approval` for a request with no amount |
| `currency` | Optional: ISO code of `amount`, e.g. `"EUR"`. Omit it and the amount is taken to be in the policy's currency. An amount in another currency is never converted: it is treated as unknown |
| `recipient` | Optional: who receives the money (an x402 `payTo` address, for example). Matched by `recipients` rules, and a human approval is bound to it |
| `context` | Optional: any extra details you want recorded alongside the decision |

`context` must be JSON-serializable. In practical terms: strings, numbers, booleans, arrays, plain objects, or `null`. Do not put functions, symbols, circular objects, or private keys in context.

---

## `AuthorizeResponse`

What `authorize()` gives back.

```ts
interface AuthorizeResponse {
  readonly approved: boolean;
  readonly status: AuthorizationStatus;
  readonly reasons: readonly ReasonItem[];
  readonly explanation: Explanation;
  readonly decisionId: string;
  readonly timestamp: string;
}
```

| Field | What it means |
|---|---|
| `approved` | `true` if the action can proceed, `false` otherwise |
| `status` | The full verdict — see `AuthorizationStatus` below |
| `reasons` | A list of specific checks that were run and what they found |
| `explanation` | A plain-English summary of the decision, ready to show to a user |
| `decisionId` | A unique ID for this decision, e.g. `"dec_abc123"` — use it to look up or act on this decision later |
| `timestamp` | When the decision was made, in ISO 8601 format |

---

## `AuthorizationStatus`

The three possible outcomes of an authorization check.

```ts
type AuthorizationStatus = "approved" | "denied" | "pending_approval";
```

| Value | What it means |
|---|---|
| `approved` | The request passed all policy checks. The agent can proceed. |
| `denied` | The request was blocked by a policy rule. The agent should stop. |
| `pending_approval` | No rule automatically approved or denied this. A human must decide. Run `shotoku approve <decisionId>` or `shotoku deny <decisionId>`. |

---

## `Explanation`

A plain-English summary of a decision, ready to show to a user. Carried on every `AuthorizeResponse`.

```ts
interface Explanation {
  readonly summary: string;
  readonly hint?: string;
}
```

| Field | What it means |
|---|---|
| `summary` | One sentence describing the decision. For approvals it stitches together the matched rule and any limit checks; for denials it states the check that failed. |
| `hint` | An actionable next step when there is one — e.g. `"shotoku approve dec_abc123"` for a pending decision. |

---

## `AgentAction`

The type of thing an agent wants to do.

```ts
type AgentAction =
  | "purchase"
  | "api_call"
  | "execute_code"
  | "send_email"
  | "mcp_tool"
  | "custom";
```

Use `"custom"` for anything that does not fit the other categories.

---

## `ExecutionRail`

The channel through which an action would be executed. Optional — include it if you want to write rules that apply to a specific channel only.

```ts
type ExecutionRail = "x402" | "mcp" | "api" | "code" | "custom";
```

---

## `ReasonItem`

One specific check that ran during policy evaluation. A decision always includes one or more of these.

```ts
interface ReasonItem {
  readonly type:
    | "policy_match"
    | "budget_check"
    | "limit_check"
    | "blocked"
    | "escalated";

  readonly text: string;
}
```

| Type | What triggered it |
|---|---|
| `policy_match` | A rule in your policy file matched this request |
| `limit_check` | The amount was checked against a per-transaction cap |
| `budget_check` | The rolling 24-hour spend total was checked against a daily cap |
| `blocked` | The request was explicitly blocked — e.g. no policy file found |
| `escalated` | The request was sent for human review |

---

## `Policy`

The structure of your `policy.yaml` file. It contains a list of rules evaluated top-to-bottom, and a fallback verdict for requests that match nothing.

```ts
interface Policy {
  readonly rules: readonly PolicyRule[];
  readonly budgets?: readonly PolicyBudget[];
  readonly defaultVerdict?: AuthorizationStatus;
  readonly currency?: string;                // ISO code, default "USD"
  readonly tools?: readonly ToolMapping[];   // read amounts from tool arguments
  readonly grantTtlSeconds?: number;         // default 900
  readonly denialTtlSeconds?: number;        // default 86400; 0 turns it off
}

interface ToolMapping {
  readonly resource: string;                 // pattern, first match wins
  readonly amount?: string;                  // argument path, e.g. "amount_eur"
  readonly currency?: string;                // fixed ISO code…
  readonly currencyFrom?: string;            // …or argument path
  readonly recipient?: string;               // argument path
  readonly show?: readonly string[];         // arguments shown to the approver
}

interface PolicyBudget {
  readonly actor: string;                    // pattern, `*` wildcard
  readonly maxDailyAmount: number;           // rolling 24h, across all resources
  readonly scope?: "per_actor" | "shared";   // default "per_actor"
}
```

`tools` is read only when the caller passes the call's raw arguments: `authorize(request, { ..., arguments })`. The MCP wrapper does. See [Reading amounts from tool arguments](../guides/policies.md#reading-amounts-from-tool-arguments) and [When a human says no](../guides/policies.md#when-a-human-says-no).

`budgets` cap an agent's total spend across every resource; rule limits are per resource. Every matching budget applies, after the rules, and a human approval does not lift one. See [Agent budgets](policies.md#agent-budgets).

The first rule that matches a request wins. If nothing matches, `defaultVerdict` is used — and if you omit `defaultVerdict`, it defaults to `"pending_approval"`.

**Example `policy.yaml`:**

```yaml
defaultVerdict: pending_approval

rules:
  - resource: "openai.com"
    verdict: approved
    rails: [api]
    maxAmount: 50
    maxDailyAmount: 200

  - resource: "stripe.com"
    actions: [purchase]
    verdict: pending_approval

  - resource: "*"
    verdict: denied
```

---

## `PolicyRule`

A single rule inside your policy file.

```ts
interface PolicyRule {
  readonly resource: string;
  readonly actions?: readonly AgentAction[];
  readonly rails?: readonly ExecutionRail[];
  readonly recipients?: readonly string[];
  readonly verdict: AuthorizationStatus;
  readonly maxAmount?: number;
  readonly maxDailyAmount?: number;
  readonly overLimit?:
    | "denied"
    | "pending_approval"
    | { readonly maxAmount?: "denied" | "pending_approval"; readonly maxDailyAmount?: "denied" | "pending_approval" };
  readonly dailyLimitPer?: "resource" | "recipient";
  readonly scope?: "per_actor" | "shared"; // whose spend maxDailyAmount counts
  readonly approvers?: readonly string[]; // role names or identities
}
```

| Field | What it does |
|---|---|
| `resource` | The domain or service this rule applies to. Use `"*"` to match anything. |
| `actions` | Optional: limits this rule to specific action types. Omit to match all actions. |
| `rails` | Optional: limits this rule to specific execution rails. Omit to match all rails. |
| `recipients` | Optional: limits this rule to requests whose `recipient` is one of these. EVM `0x` addresses compare case-insensitively. A request with no recipient does not match. |
| `verdict` | What to decide when this rule matches — `approved`, `denied`, or `pending_approval` |
| `maxAmount` | Optional: maximum allowed spend per single transaction. Requests above this are denied even if the rule would otherwise approve them. |
| `maxDailyAmount` | Optional: maximum allowed total spend for this resource in a rolling 24-hour window. Exceeding it denies the request. It is per resource — use `budgets` for a total. |
| `overLimit` | Optional: `"denied"` (default) or `"pending_approval"`. What a request over `maxAmount` or `maxDailyAmount` gets. Requires `verdict: "approved"` and at least one limit. An object sets each limit separately; a limit it does not name is denied. |
| `dailyLimitPer` | Optional: `"resource"` (default) or `"recipient"`. With `"recipient"`, `maxDailyAmount` is counted per counterparty; a request with no recipient is held for a human. Requires `maxDailyAmount`. |

Rules are strict on purpose. Unknown policy fields are rejected instead of ignored, because a typo in an authorization policy should not silently weaken the policy.

---

## `LedgerEntry`

One recorded decision. Stored as a single line in `decisions.jsonl` — one JSON object per line, append-only.

```ts
interface LedgerEntry {
  readonly decisionId: string;
  readonly timestamp: string;
  readonly request: AuthorizeRequest;
  readonly response: AuthorizeResponse;
}
```

You can inspect the ledger file directly in any text editor. Each line is a self-contained record of one decision.

If a ledger line is malformed, Shotoku reports the ledger as corrupt instead of skipping the bad line. Skipping would make budgets and approval state hard to trust.

Every new ledger record includes an `integrity` object. It links the record to the previous ledger hash:

```ts
interface LedgerIntegrity {
  readonly version: 1;
  readonly sequence: number;
  readonly previousHash: string;
  readonly hash: string;
}
```

Older ledgers without `integrity` can still be read, but they are reported as legacy records. Once a new hashed record is appended after them, editing an older line breaks the chain.

---

## `ApprovalEntry`

A human approval or denial, appended to the ledger when you run `approve` or `deny`. It references the decision it resolves; the original decision record is left untouched.

```ts
interface ApprovalEntry {
  readonly kind: "approval";
  readonly approvalId: string;
  readonly decisionId: string;
  readonly verdict: "approved" | "denied";
  readonly timestamp: string;
}
```

---

## `LedgerSnapshot`

A pre-computed view of recent approved spend used by the policy engine.

```ts
interface LedgerSnapshot {
  readonly dailyTotals: Readonly<Record<string, number>>;
  readonly actorTotals?: Readonly<Record<string, number>>;
  readonly windowStart: string;
}
```

`dailyTotals` is keyed as `"actor|resource"`; `actorTotals` is keyed by actor alone and feeds `budgets`. Both are in integer micro-units. A hand-built snapshot without `actorTotals` makes any request a budget applies to come back denied — Shotoku does not check a budget against nothing. `windowStart` records the start of the rolling 24-hour window used to calculate those totals.

---

## Policy helpers

| Function | What it does |
|---|---|
| `readPolicyFile(path)` | Reads and validates a policy without throwing: `{ policy }` or `{ reason }` |
| `policyFingerprint(policy)` | `sha256:` of the validated policy's canonical JSON, as recorded in `policyHash` |
| `policyWarnings(policy, { upstreamTools? })` | Spending rules without a total budget, rules that can ask a human without approvers, outbound tools with no `show` |
| `getPolicyChanges(ledgerPath)` | The ledger's `policy_change` records, oldest first |
| `getApprovalRejections(ledgerPath)` | Answers refused because their identity was not an approver |

---

## Signed Snapshots

A signed snapshot records:

- the hash of the policy file
- the current ledger head hash
- the number of ledger records
- a keyed signature over those fields

Use snapshots when you want to prove later that the policy and ledger head have not changed since a point in time.

```ts
import {
  createSignedSnapshot,
  verifySignedSnapshot,
} from "@shotoku/core";

const snapshot = await createSignedSnapshot({
  policyPath: "./policy.yaml",
  ledgerPath: "./data/decisions.jsonl",
  secret: process.env.SHOTOKU_SNAPSHOT_SECRET!,
});

const result = await verifySignedSnapshot(snapshot, {
  secret: process.env.SHOTOKU_SNAPSHOT_SECRET!,
});
```

Shotoku uses HMAC-SHA256 for local snapshots. It does not create, store, or manage signing keys. The secret comes from the caller.

---

## x402 helpers

For authorizing agent payments over the x402 protocol, `@shotoku/core` also exports `authorizeX402Payment()` and `parseX402Response()`. See the **[x402 integration guide](x402.md)** for the full flow and where these fit.

```ts
parseX402Response(response: X402Response, options: {
  requestUrl: string;            // the URL the agent requested — its host is the policy resource
  assets?: readonly X402Asset[]; // tokens to accept beyond KNOWN_X402_ASSETS
}): PaymentRequirements

authorizeX402Payment(actor: string, requirements: PaymentRequirements, options: {
  policyPath: string;
  ledgerPath: string;
  assets?: readonly X402Asset[];
  receiptSecret?: string;
  receiptTtlSeconds?: number;
}): Promise<AuthorizeResponse>
```

Both refuse an asset that is not registered by network + contract address, and `parseX402Response` refuses an option claiming a resource on another host than `requestUrl`. Sign `requirements.option`: it is the exact option the decision covers.
