import { beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeRead, probeWrite } from "../doctor/access.js";
import { CANNOT_LOCK, lockFolder } from "./lock-folder.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-doctor-access-"));
});

describe("probeRead / probeWrite", () => {
  it("grants a normal file, and leaves it exactly as it was", async () => {
    const file = join(dir, "policy.yaml");
    await writeFile(file, "rules: []\n", "utf8");
    const before = (await stat(file)).mtimeMs;

    expect(await probeRead(file)).toBe("granted");
    expect(await probeWrite(file)).toBe("granted");

    expect(await readFile(file, "utf8")).toBe("rules: []\n");
    expect((await stat(file)).mtimeMs).toBe(before);
    expect(await readdir(dir)).toEqual(["policy.yaml"]);
  });

  it("says missing when neither the file nor its folder exists", async () => {
    const file = join(dir, "nowhere", "policy.yaml");
    expect(await probeRead(file)).toBe("missing");
    expect(await probeWrite(file)).toBe("missing");
  });

  /** A ledger that has no decision yet: whoever can create it controls it. */
  it("grants writing a file that does not exist yet in a writable folder", async () => {
    expect(await probeWrite(join(dir, "decisions.jsonl"))).toBe("granted");
    expect(await readdir(dir)).toEqual([]);
  });

  /** A read-only file in a writable folder can be swapped for another one. */
  it("does not count a read-only flag as protection", async () => {
    const file = join(dir, "policy.yaml");
    await writeFile(file, "rules: []\n", "utf8");
    await chmod(file, 0o444);

    expect(await probeWrite(file)).toBe("granted");
    expect(await readdir(dir)).toEqual(["policy.yaml"]);

    await chmod(file, 0o600);
  });

  it.skipIf(CANNOT_LOCK)("is refused inside a folder this user cannot open", async () => {
    const locked = join(dir, "locked");
    await mkdir(locked);
    const file = join(locked, "policy.yaml");
    await writeFile(file, "rules: []\n", "utf8");

    const unlock = await lockFolder(locked);
    try {
      expect(await probeRead(file)).toBe("refused");
      expect(await probeWrite(file)).toBe("refused");
    } finally {
      await unlock();
    }
    expect(await readdir(locked)).toEqual(["policy.yaml"]);
  });
});
