# Call an API without giving the agent its key

An agent with a terminal that holds an API key can call the API without asking Shotoku. So do not give it the key.

The Shotoku gateway keeps the key. The agent calls a local address with a token of its own; Shotoku checks your policy, adds the real key, and forwards the call.

```
before          agent (holds the key) ─────────────────────► api.stripe.com
after           agent (holds a token) ──► shotoku ──► policy ──► api.stripe.com
                                              └─ adds the key
```

The token lets the agent ask, under its own name. It is worth nothing to the API.

The gateway is not published to npm yet. It runs from [the repository](https://github.com/shotoku-dev/shotoku).

---

## Setup

Do steps 1 to 4 **as another OS user than the one your agent runs as**. If the agent can open the file with the keys, the rest of this page protects nothing. [Run Shotoku as its own user](serve.md) has the commands that make that account, on Windows and Linux; the paths below are its Linux ones. The gateway and `shotoku-mcp serve` can share one home: same policy, same ledger, same agent tokens.

### 1. Build the gateway

```bash
git clone https://github.com/shotoku-dev/shotoku.git
cd shotoku
pnpm install
pnpm build
```

### 2. Write the APIs file

`/srv/shotoku/apis.json`, readable by that user only (`chmod 600`):

```json
{
  "apis": {
    "stripe": {
      "url": "https://api.stripe.com",
      "headers": { "Authorization": "Bearer sk_live_..." }
    }
  }
}
```

`stripe` is the name the agent will use in the address: lowercase letters, digits and dashes. `url` must be `https` (`http` is accepted for `localhost` and `127.0.0.1`) and may include a base path. `headers` are added to every call, and replace the agent's headers of the same name.

### 3. Give the agent a token

```bash
export SHOTOKU_HOME=/srv/shotoku
shotoku agent add billing-agent
```

The token is shown once. Only a hash of it is stored. Removing the agent stops its token at the next call.

### 4. Start the gateway

```bash
export SHOTOKU_HOME=/srv/shotoku
export SHOTOKU_GATEWAY_APIS=/srv/shotoku/apis.json
node gateway/dist/index.js
```

```
Shotoku gateway listening on http://127.0.0.1:8788
  policy: /srv/shotoku/policy.yaml
  ledger: /srv/shotoku/data/decisions.jsonl
  agents: /srv/shotoku/agents.json
  http://127.0.0.1:8788/stripe → api.stripe.com
  Each call needs an agent token. Issue one with: shotoku agent add <name>
```

It listens on this machine only, and does not start if a file is missing or invalid.

### 5. Check that the agent cannot reach the files

From **the agent's own terminal**:

```bash
shotoku doctor --upstreams /srv/shotoku/apis.json \
  --policy /srv/shotoku/policy.yaml --ledger /srv/shotoku/data/decisions.jsonl
```

`Upstream keys` must say `Not readable`. If it says `Readable`, so is your key.

---

## Writing rules

The resource is the method, a space, then the host and path: `POST api.stripe.com/v1/refunds`. The method is there so that you can allow reading without allowing paying.

```yaml
currency: USD
tools:
  - resource: "POST api.stripe.com/v1/refunds"
    amount: amount          # the body field that holds the amount
    currency: USD
    recipient: charge
    show: [charge]          # shown to you when a refund is held

rules:
  # Reading is free
  - resource: "GET api.stripe.com/v1/*"
    verdict: approved

  # Refunds up to $50, and $200 a day. Stripe counts in cents.
  - resource: "POST api.stripe.com/v1/refunds"
    verdict: approved
    maxAmount: 5000
    maxDailyAmount: 20000
    overLimit: pending_approval

defaultVerdict: pending_approval
```

- **The amount is read as written in the body.** Stripe counts in cents, so the limits above are in cents, and Shotoku's messages show 5000 as `$5000`. A [budget](policies.md#agent-budgets) adds up every resource, so do not mix cents and dollars under one.
- **No amount means a human decides.** Stripe refunds the whole charge when `amount` is missing. A rule with a limit holds that call.
- **A body with two readings is refused.** `amount=5&amount=100000` is $5 to one server and $1000 to another. Where a `tools` entry reads the body, a repeated field, a field present in both the query and the body, or anything that is not plain JSON or a form gets a `400` that says how to send it.
- A port is part of the host when it is not the default one: `GET 127.0.0.1:4000/v1/*`.
- Calls are recorded as `action: api_call` on the `api` rail. The ledger keeps the names of query parameters and body fields, not their values, except those listed under `show`.

---

## What the agent runs

```bash
curl http://127.0.0.1:8788/stripe/v1/refunds \
  -H "Authorization: Bearer $SHOTOKU_TOKEN" \
  -d charge=ch_123 -d amount=2500
```

It gets Stripe's answer. An SDK works too if it lets you change its base URL: give it `http://127.0.0.1:8788/stripe` as the address and the token as the key. If the SDK does not send its key as `Authorization: Bearer`, send the token in an `X-Shotoku-Token` header.

A call that needs you comes back as a `403`, and nothing is sent:

```json
{
  "error": "blocked_by_shotoku",
  "status": "pending_approval",
  "decisionId": "dec_cd9b9664cf9f",
  "summary": "Amount $9000 exceeds per-transaction limit of $5000",
  "hint": "Not done yet: nothing was sent, and you cannot approve it yourself. ..."
}
```

Approve it with `shotoku approve dec_cd9b9664cf9f`, [from your phone](phone-approvals.md) or in the [dashboard](dashboard.md). The agent then makes the exact same request again, and it goes through once. Another method, URL, content type or a single different byte in the body makes a new request.

| Status | Meaning |
|---|---|
| `401` | No token, or one Shotoku does not know. Nothing is recorded |
| `403` | Your policy denied the call, or holds it for you |
| `400` | The URL can be read two ways (`//`, `..`, `%2F`…), so can a body the policy reads, or the call names another method (`X-HTTP-Method-Override`) |
| `404` | No API under that name (or the API's own 404) |
| `405` | `TRACE`, which would send the key back |
| `413` | The body is over 1 MiB |
| `502` | Approved, but the API did not answer. It still counts toward the limits, because the API may have acted on it |
| `503` | The agents file is damaged. Every call is refused until it is fixed |

---

## What it does not protect against

- **An agent that can read the APIs file.** Same OS user, admin rights, or another copy of the key in a `.env` file: it does not need Shotoku then.
- **An API that repeats the request's headers in its answer.** The key would be in it. Debugging endpoints do this; do not put one behind the gateway.
- **An API that hands out other credentials.** A call that creates an API key returns it to the agent. Leave such paths out of your `approved` rules. Session cookies are removed from answers.
- **Other headers.** They are forwarded, but not shown to you and not bound to an approval. If one changes what a call does, such as `Stripe-Account`, set it in the APIs file so the agent's is ignored.
- **A rule with no limit, for what the body says.** It approves the call whatever the body holds, and a call with no amount is not counted by a budget. Put a limit on every rule that can move money.
- **A content type the API ignores.** Shotoku reads the body as its `Content-Type` says. If the API reads it another way whatever the header says, set `Content-Type` in the APIs file.
- **A `denied` rule above a broad `approved` one.** APIs often accept several spellings of a path: other capitals, a trailing slash, `%3A` for `:`. List what is allowed and let `defaultVerdict` hold the rest.

Redirects are passed back, not followed. WebSockets are not supported.

---

## Next to the forward proxy

Without `SHOTOKU_GATEWAY_APIS`, the gateway is the forward proxy it was before: agents point `HTTP_PROXY` at it. With it, that proxy is off, and an absolute URL or `CONNECT` is refused. The forward proxy asks for no token and believes the name an agent gives itself, so leaving it on would let one agent act under another's name. To use both, start two gateways on two ports.

| Variable | Default | What it controls |
|---|---|---|
| `SHOTOKU_GATEWAY_APIS` | unset | Path to the APIs file. Setting it turns on this mode |
| `SHOTOKU_GATEWAY_PORT` | `8788` | Local port |
| `SHOTOKU_AGENTS` | `agents.json` in the home | Path to the agents file |
| `SHOTOKU_HOME` | `~/.shotoku` | Where policy, ledger and agents live. Relative paths start here, not in the folder the gateway was started from |
| `SHOTOKU_POLICY`, `SHOTOKU_LEDGER` | from the home | Paths to those files |

---

## Related

- **[Writing policies](policies.md)**: rules, limits, `tools`
- **[Run Shotoku as its own user](serve.md)**: the same idea for MCP servers
