import { hostname, userInfo } from "node:os";

/**
 * The `via` recorded on an approval typed on this machine: `cli:issa@desk`.
 *
 * Telegram approvals record `telegram:<user id>`; without this, a terminal
 * approval recorded nothing, and the audit trail could not tell a phone tap
 * from a command. It names a channel, not a person: anything running as this
 * OS user, an agent with a shell included, gets the same value.
 */
export function localVia(
  surface: "cli" | "tui",
  identity?: { readonly username: string; readonly hostname: string },
): string {
  const who = identity ?? currentIdentity();
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, " ").trim() || "unknown";
  return `${surface}:${clean(who.username)}@${clean(who.hostname)}`;
}

/**
 * The `via` of an answer given on the dashboard: `dashboard:<identity>`. It
 * used to be `dashboard` for everyone, which no approver list can check. The
 * identity is what `shotoku ui --as` or `SHOTOKU_UI_IDENTITY` says, else the
 * OS user, as for the terminal: a configured name, not a proven one.
 */
export function dashboardIdentity(
  configured?: string,
  identity?: { readonly username: string; readonly hostname: string },
): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const named = configured?.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (named) return `dashboard:${named}`;
  return `dashboard:${localVia("cli", identity).slice("cli:".length)}`;
}

/** The OS user and machine this process runs as. Empty username if the OS has no name for it. */
export function currentIdentity(): { readonly username: string; readonly hostname: string } {
  let username = "";
  try {
    username = userInfo().username;
  } catch {
    // Some containers have no passwd entry for the current uid.
  }
  return { username, hostname: hostname() };
}
