import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, open, rename, stat, unlink } from "node:fs/promises";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { errorCode } from "@shotoku/core";

/**
 * What the current user can do to a file, found out by trying.
 *
 * `fs.access()` is not used: on Windows it looks at the read-only flag and
 * ignores the ACL, which is the thing that would actually keep an agent out.
 * Opening a file and closing it again changes nothing in it.
 */
export type Access = "granted" | "refused" | "missing";

const REFUSED: ReadonlySet<string | undefined> = new Set(["EACCES", "EPERM", "EROFS"]);
const MISSING: ReadonlySet<string | undefined> = new Set(["ENOENT", "ENOTDIR"]);
/** In use, like a running program. Permission is checked first, so it was given. */
const BUSY: ReadonlySet<string | undefined> = new Set(["EBUSY", "ETXTBSY"]);

async function tryOpen(path: string, flags: "r" | "r+" | "wx"): Promise<Access> {
  try {
    const handle = await open(path, flags);
    await handle.close();
    return "granted";
  } catch (error) {
    const code = errorCode(error);
    if (BUSY.has(code)) return "granted";
    if (REFUSED.has(code)) return "refused";
    if (MISSING.has(code)) return "missing";
    throw error;
  }
}

/** Creates an empty file with a random name, and removes it. */
async function probeCreate(folder: string): Promise<Access> {
  const probe = join(folder, `.shotoku-doctor-${randomBytes(6).toString("hex")}`);
  const access = await tryOpen(probe, "wx");
  if (access === "granted") await unlink(probe);
  return access;
}

export function probeRead(path: string): Promise<Access> {
  return tryOpen(path, "r");
}

/**
 * Whether the current user controls what is in the file. Writing to it is one
 * way. Being able to add files to its folder is taken as another: a read-only
 * file there can be swapped, and one that does not exist yet can be created.
 * On Windows an ACL can allow adding without replacing, so this errs towards
 * saying the file is exposed.
 */
export async function probeWrite(path: string): Promise<Access> {
  const file = await tryOpen(path, "r+");
  if (file === "granted") return file;
  const folder = await probeCreate(dirname(path));
  return folder === "granted" ? folder : file;
}

/** Whether the current user can move this folder away and put another in its place. */
async function canReplace(folder: string): Promise<boolean> {
  try {
    if (platform() === "win32") {
      // Moving a folder onto itself needs the same right, and changes nothing.
      await rename(folder, folder);
      return true;
    }
    const parent = dirname(folder);
    await access(parent, constants.W_OK | constants.X_OK);
    // In a sticky folder such as /tmp, only the owner of an entry can move it.
    const [above, own] = await Promise.all([stat(parent), stat(folder)]);
    const user = process.getuid?.();
    const sticky = (above.mode & 0o1000) !== 0;
    return !sticky || user === 0 || user === own.uid || user === above.uid;
  } catch (error) {
    return BUSY.has(errorCode(error));
  }
}

/**
 * The folder above a protected file that the current user can replace, if any.
 * Locking a file is not enough when it lies in a folder of the agent's: the
 * whole folder can be moved away and another one put where Shotoku looks.
 */
export async function replaceableFolder(path: string): Promise<string | undefined> {
  for (let folder = dirname(path); folder !== dirname(folder); folder = dirname(folder)) {
    if (await canReplace(folder)) return folder;
  }
  return undefined;
}
