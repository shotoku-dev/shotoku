# Approve from your phone

`shotoku telegram` sends every new pending decision to you on Telegram, with **Approve** and **Deny** buttons. A tap does exactly what `shotoku approve` does, and the agent's retry goes through (or stays blocked).

```
◷ PENDING APPROVAL  dec_092405fc58b6
support-agent → paypal__create_refund
Amount: $480 · full refund of capture 2PY84818WJ8069634
• Amount $480 exceeds per-transaction limit of $100
[ ✓ Approve ]  [ ✗ Deny ]
```

After a tap, the message becomes the outcome:

```
✓ APPROVED  dec_092405fc58b6
support-agent → paypal__create_refund
Amount: $480 · full refund of capture 2PY84818WJ8069634
Recorded as apr_49da94a10d1e. The agent can retry the exact same call once.
```

Nothing listens on your machine. Shotoku long-polls Telegram over outbound HTTPS, so it works behind any router and your phone does not need to be on the same network.

## Setup (about three minutes)

**1. Create a bot.** In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, and pick a name and a username ending in `bot`. BotFather replies with a token like `7123456789:AAF...`. Keep it secret: anyone with it can act as your bot.

**2. Find your chat ID.** Run Shotoku with only the token. It starts in setup mode:

```bash
SHOTOKU_TELEGRAM_BOT_TOKEN=7123456789:AAF... shotoku telegram
```

```
Connected as @my_shotoku_bot. Setup mode: no SHOTOKU_TELEGRAM_CHAT_ID yet.
Open @my_shotoku_bot in Telegram on your phone, press Start, and send any message.
Message from @you: chat ID 123456789.
If that is you, set SHOTOKU_TELEGRAM_CHAT_ID=123456789 and run shotoku telegram again.
```

Stop it with Ctrl+C.

**3. Run it.**

```bash
export SHOTOKU_TELEGRAM_BOT_TOKEN=7123456789:AAF...
export SHOTOKU_TELEGRAM_CHAT_ID=123456789
shotoku telegram
```

Your phone gets "Shotoku is watching." Leave it running while your agent works. It reads the same ledger as the CLI and the MCP server (`--ledger` to point elsewhere; `shotoku where` shows which one).

## What it does

- **What you are approving.** Each request shows the tool, the amount in its currency, the counterparty, and the arguments your policy lists under [`show`](policies.md#reading-amounts-from-tool-arguments), for example the new IBAN in a bank-details change.
- **A no stays a no.** Deny a request and the agent's identical retry is denied for 24 hours without a new message, and any other request from that agent to the same counterparty with that tool comes back to you instead of going through ([`denialTtlSeconds`](policies.md#when-a-human-says-no)).
- **Only the right person.** If the rule names [`approvers`](policies.md#who-may-approve), your tap counts only when `telegram:<your user ID>` is one of them; otherwise the bot says so and the attempt is recorded.
- **Only new decisions.** Decisions already pending when it starts are not sent; `shotoku status` lists them.
- **Only your taps count.** Telegram says who pressed a button, and a bot cannot fake a press from someone else's account. Presses from anyone but `SHOTOKU_TELEGRAM_CHAT_ID` are refused and logged; messages from strangers get no reply.
- **The channel is recorded.** The approval in the ledger carries `"via": "telegram:<your user ID>"`, so the audit trail shows the answer came from your phone. Answers typed on the machine are recorded as `cli:<OS user>@<host>` or `tui:<OS user>@<host>`. A channel is not a person: anything running as your OS user gets the same `cli:` value.
- **Answered elsewhere.** If you approve in the terminal or the TUI instead, the Telegram message updates and loses its buttons. A tap on a decision that was already answered changes nothing and tells you so.
- **One per bot.** Telegram delivers a bot's updates to a single reader. A second `shotoku telegram` on the same bot stops with an explanation.

## Without a phone: wait, or a web address

An application that asked can learn the answer without rereading the ledger:

- **`waitForAnswer(decisionId, { ledgerPath })`** in code, or **`shotoku wait <decisionId>`** in a script, returns as soon as a human approves or denies, from any channel. It gives `retryBy`, when the approval expires (`grantTtlSeconds`, 15 minutes by default): make the same call again before then. Out of time, it says the request is still pending; it never says approved without an approval in the ledger. `shotoku wait` exits 0 approved, 1 denied, 2 still pending.
- **`shotoku notify --webhook https://…`** posts a JSON body for each new request that needs a human (`"event": "pending"`) and each answer (`"event": "answered"`, with `verdict`, `via` and `retryBy`). It carries what the Telegram message shows and nothing else of the request. With `SHOTOKU_WEBHOOK_SECRET` set, each body is signed: `X-Shotoku-Signature: sha256=<HMAC-SHA256 of the body>`. Only `https://` addresses, or `http://` to this machine. A failing address is tried three times and the failure printed; it never delays or changes a decision.

## What it does not do

**It is not a sandbox.** It puts your answer on another device, which is worth having: an agent can no longer reach the approval by typing into the terminal you are watching. But a process running as your user can still run `shotoku approve` or write the ledger directly. Real separation means the agent runs without access to Shotoku's files: [run Shotoku as its own user](serve.md), and `shotoku telegram` with it. Run `shotoku doctor` from the agent's terminal to see [whether it has any](mcp.md#if-your-agent-has-a-terminal).

**Keep the bot token away from the agent.** An agent that has it cannot press a button for you, but it can rewrite the message above the button, so you approve one thing while reading another. Set `SHOTOKU_TELEGRAM_BOT_TOKEN` in the terminal that runs `shotoku telegram`, not in your user-wide environment, which every agent you start inherits.

**The message goes through Telegram.** The decision itself is made on your machine, and nothing about it depends on Telegram. The notification does: the agent's name, the tool or vendor, the amount and its currency, where the amount came from (for PayPal, the capture or dispute ID), the counterparty, the arguments your policy lists under `show`, and the reason are sent to Telegram's servers so they can reach your phone. No other tool argument is sent. If that is not acceptable for your data, approve with `shotoku approve` or the TUI instead.

## Environment variables

| Variable | Description |
|---|---|
| `SHOTOKU_TELEGRAM_BOT_TOKEN` | The token from @BotFather. Required. |
| `SHOTOKU_TELEGRAM_CHAT_ID` | Your numeric Telegram user ID. Unset to run setup mode. |

Both are read from the environment and never from `shotoku.config.json`, which is meant to be committed.
