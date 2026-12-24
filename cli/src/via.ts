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
