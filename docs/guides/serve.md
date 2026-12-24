# Run Shotoku as its own user

An agent with a terminal can open every file you can. When your agent host starts Shotoku, Shotoku runs as you, so its keys, its policy and its ledger are within that agent's reach ([why](mcp.md#if-your-agent-has-a-terminal)).

`shotoku-mcp serve` moves them out of reach. Shotoku runs on its own, as another user of your machine, and that user's files are closed to you and to your agents. Agents call it on `127.0.0.1` with a token. The token says which agent is asking. It cannot approve, and it opens no file.

```
  your user                          Shotoku's user
  ┌──────────────────┐   token       ┌──────────────────────────────┐
  │ agent + terminal │ ────────────▶ │ shotoku-mcp serve            │ ──▶ PayPal, ...
  └──────────────────┘ 127.0.0.1     │ keys · policy · ledger       │
                                     └──────────────────────────────┘
                                         ▲ you approve, from your phone
                                           or an administrator terminal
```

You need administrator rights once, for the setup.

---

## Windows

Windows already has an account for background services, `LOCAL SERVICE`, so there is no account to create. Open PowerShell **as administrator**.

**1. A folder only that account and administrators can open.**

```powershell
$dir = "C:\ProgramData\Shotoku"
New-Item -ItemType Directory $dir, "$dir\data"
icacls $dir /inheritance:r /grant "*S-1-5-19:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"
npm install --prefix $dir shotoku-cli shotoku-mcp
```

`S-1-5-19` is `LOCAL SERVICE` and `S-1-5-32-544` the administrators group, whatever language Windows is in. Shotoku itself goes in this folder too: installed with `npm install -g`, it would sit in your profile, where an agent can edit it.

**2. Your files.** Put `policy.yaml` and `upstreams.json` in the folder, then a `start.cmd`:

```bat
@echo off
set SHOTOKU_HOME=C:\ProgramData\Shotoku
set SHOTOKU_MCP_UPSTREAMS=C:\ProgramData\Shotoku\upstreams.json
node "%SHOTOKU_HOME%\node_modules\shotoku-mcp\dist\index.js" serve >> "%SHOTOKU_HOME%\serve.log" 2>&1
```

**3. Start it with Windows.**

```powershell
Register-ScheduledTask -TaskName Shotoku `
  -Action (New-ScheduledTaskAction -Execute "$dir\start.cmd") `
  -Trigger (New-ScheduledTaskTrigger -AtStartup) `
  -Principal (New-ScheduledTaskPrincipal -UserId "LOCALSERVICE" -LogonType ServiceAccount) `
  -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1))
Start-ScheduledTask Shotoku
Get-Content "$dir\serve.log"
```

**4. The command you approve with.** Still as administrator, whenever you need it:

```powershell
cd C:\ProgramData\Shotoku
$env:SHOTOKU_HOME = "C:\ProgramData\Shotoku"
.\node_modules\.bin\shotoku.cmd status
```

## Linux

**1. An account with a home only it can open.**

```bash
sudo useradd --system --create-home --home-dir /srv/shotoku --shell /usr/sbin/nologin shotoku
sudo chmod 700 /srv/shotoku
cd / && sudo -u shotoku -H npm install --prefix /srv/shotoku shotoku-cli shotoku-mcp
```

**2. Your files.** Put `policy.yaml` and `upstreams.json` in `/srv/shotoku`, owned by `shotoku`.

**3. Start it with the machine.** In `/etc/systemd/system/shotoku.service`:

```ini
[Unit]
Description=Shotoku, spend controls for AI agents

[Service]
User=shotoku
WorkingDirectory=/srv/shotoku
Environment=SHOTOKU_HOME=/srv/shotoku
Environment=SHOTOKU_MCP_UPSTREAMS=/srv/shotoku/upstreams.json
ExecStart=/usr/bin/env node /srv/shotoku/node_modules/shotoku-mcp/dist/index.js serve
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now shotoku
journalctl -u shotoku
```

Anyone can read a unit file. Secrets such as `SHOTOKU_RECEIPT_SECRET` go in a file of Shotoku's, named with `EnvironmentFile=/srv/shotoku/secrets.env`.

**4. The command you approve with.** Save this as `/usr/local/bin/shotoku-admin` and make it executable:

```sh
#!/bin/sh
exec sudo -u shotoku sh -c 'cd /srv/shotoku && SHOTOKU_HOME=/srv/shotoku exec node_modules/.bin/shotoku "$@"' sh "$@"
```

`shotoku-admin status` then shows what is waiting. If your user can run `sudo` without a password, so can your agent, and none of this holds.

On macOS the same split works with an account of its own and a `launchd` daemon. We have not written those steps yet.

---

## Connect an agent

Issue a token with the command from step 4. It is printed once; only a hash of it is stored.

```bash
shotoku-admin agent add claude-code
```

Give each agent its own. The name is what your policy's `actor` matches and what the ledger records, whatever the agent calls itself. `agent list` shows them, and `agent remove <name>` revokes one at once.

**Claude Code**

```bash
claude mcp add --transport http shotoku http://127.0.0.1:8787/mcp --header "Authorization: Bearer shk_..."
```

**A host that only starts local servers.** `shotoku-mcp connect` carries the messages. It runs as you and holds nothing but the token:

```json
{
  "mcpServers": {
    "shotoku": {
      "command": "npx",
      "args": ["-y", "shotoku-mcp", "connect"],
      "env": { "SHOTOKU_TOKEN": "shk_..." }
    }
  }
}
```

Then remove what the move leaves behind: the old `shotoku` entry in your host config, the old upstreams file, and any `SHOTOKU_*` secret in your own environment. A key that is still in your files is still within reach. If an agent could read it before, issue a new one.

## Check it

From the **agent's own terminal**:

```bash
shotoku doctor
```

It asks the server which files it uses, then tries to open each one as the user it runs as, including Shotoku's own program and the servers it starts:

```
✓ OUT OF REACH  for an agent with a terminal running as you

  ✓ Upstream keys  /srv/shotoku/upstreams.json
      Not writable.
  ✓ Policy  /srv/shotoku/policy.yaml
      Not writable.
```

`Not writable, but <folder> can be replaced` means the file is locked and a folder above it is not: it can be moved away and another put in its place. Keep Shotoku's folder outside your home.

## Approve

- **Phone.** Run `shotoku telegram` as Shotoku's user, the same way as the server, with the bot token in that user's environment only. See [Approve from your phone](phone-approvals.md).
- **Terminal.** `shotoku-admin approve dec_...` on Linux. On Windows, `shotoku.cmd approve dec_...` from step 4.

If a rule names its [approvers](policies.md#who-may-approve), a terminal answer is recorded under the user the command runs as. On Linux that is `cli:shotoku@<host>`, not your own name; on Windows it is the account that opened the administrator terminal. A phone answer is `telegram:<your user ID>` either way.

`shotoku wait` and `shotoku notify` read the ledger, so they run as Shotoku's user too. An agent does not need them: it makes the same call again.

## Settings

| Variable | Default | |
|---|---|---|
| `SHOTOKU_HOME` | `~/.shotoku` | Where the policy, ledger and tokens are. Relative paths start here, not in the folder the server was started from |
| `SHOTOKU_MCP_UPSTREAMS` | none | The servers to wrap |
| `SHOTOKU_MCP_PORT` | `8787` | Always on `127.0.0.1` |
| `SHOTOKU_AGENTS` | `agents.json` in the home | The registered agents |
| `SHOTOKU_URL`, `SHOTOKU_TOKEN` | `http://127.0.0.1:8787/mcp`, none | For `shotoku-mcp connect` |

At startup the server prints the [policy warnings](policies.md#policy-warnings): in `serve.log` on Windows, in `journalctl -u shotoku` on Linux.

The server does not start with a policy it cannot read, a ledger it cannot write, or `SHOTOKU_MCP_ALLOW_APPROVALS=1`. A server that crashes, or whose PayPal token runs out, is started again before the next call. A call that was already sent is never sent twice: if no answer came, the agent is told it may have gone through.

## What this does not cover

- **Another copy of a key**: a `.env` file, a browser you are logged in with. An agent that calls an API from its terminal does not need the key either: see [Call an API without giving the agent its key](api-keys.md).
- **Administrator rights.** An agent started from an administrator terminal can open everything. On Windows, an agent can also raise the "Do you want to allow this app" prompt: refuse the ones you did not ask for.
- **Anything that needs no key.** Gating an Obsidian server does not stop a terminal from deleting the notes.
- **What an approved agent does next.** Shotoku decides whether a call goes through, not whether it was a good idea.
