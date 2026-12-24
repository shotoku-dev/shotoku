import { execFileSync } from "node:child_process";
import { chmod } from "node:fs/promises";
import { platform, userInfo } from "node:os";

/** root opens everything, so a locked folder proves nothing there. */
export const CANNOT_LOCK = process.getuid?.() === 0;

/**
 * Takes a folder and everything in it away from the current user, for real:
 * permission bits on POSIX, an ACL on Windows (where chmod cannot do it).
 * Returns the undo, which a test must call so the temp folder can be removed.
 */
export async function lockFolder(path: string): Promise<() => Promise<void>> {
  if (platform() === "win32") {
    const user = userInfo().username;
    execFileSync("icacls", [path, "/deny", `${user}:(OI)(CI)F`], { stdio: "ignore" });
    return async () => {
      execFileSync("icacls", [path, "/remove:d", user], { stdio: "ignore" });
    };
  }
  await chmod(path, 0o000);
  return () => chmod(path, 0o700);
}
