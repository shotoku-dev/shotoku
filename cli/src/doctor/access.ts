import { randomBytes } from "node:crypto";
import { open, unlink } from "node:fs/promises";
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

async function tryOpen(path: string, flags: "r" | "r+" | "wx"): Promise<Access> {
  try {
    const handle = await open(path, flags);
    await handle.close();
    return "granted";
  } catch (error) {
    const code = errorCode(error);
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
