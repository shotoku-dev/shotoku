import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { FileHandle } from "node:fs/promises";
import { mkdtemp, open, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLedgerLock } from "../ledger.js";

/**
 * Only `open` is replaced, and by default it is the real one: each test scripts
 * the few calls it needs to fail. ledger.ts uses `open` for the lockfile alone.
 */
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

const openMock = vi.mocked(open);

function fsError(code: string): Error & { readonly code: string } {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

let ledgerPath: string;
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

function onPlatform(platform: typeof process.platform): void {
  Object.defineProperty(process, "platform", { ...realPlatform, value: platform });
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "shotoku-lock-contention-test-"));
  ledgerPath = join(dir, "decisions.jsonl");
});

afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  // Reset, not clear: a failed test must not leave a queued rejection behind.
  openMock.mockReset();
});

/**
 * On Windows, creating a lockfile the previous holder has just released can
 * fail with EPERM instead of EEXIST: the name is still taken while the file is
 * being deleted, or while another process briefly holds it open. Under
 * concurrent writers this made `authorize()` throw "Could not lock ledger:
 * EPERM" within milliseconds. The real state cannot be produced on demand, so
 * these inject it.
 */
describe("withLedgerLock under transient Windows lock errors", () => {
  it.each(["EPERM", "EACCES", "EBUSY"])(
    "waits out %s on Windows and then takes the lock",
    async (code) => {
      onPlatform("win32");
      openMock
        .mockRejectedValueOnce(fsError(code))
        .mockRejectedValueOnce(fsError(code));

      const operation = vi.fn(async () => "ran");
      await expect(withLedgerLock(ledgerPath, operation)).resolves.toBe("ran");

      expect(operation).toHaveBeenCalledTimes(1);
      expect(openMock).toHaveBeenCalledTimes(3);
      expect(await exists(openMock.mock.calls[0]![0] as string)).toBe(false);
    },
  );

  it("still fails at once on EPERM elsewhere, where it means a real permission problem", async () => {
    onPlatform("linux");
    openMock.mockRejectedValueOnce(fsError("EPERM"));

    const operation = vi.fn(async () => "ran");
    await expect(withLedgerLock(ledgerPath, operation)).rejects.toThrow(
      /Could not lock ledger .*EPERM/,
    );

    expect(operation).not.toHaveBeenCalled();
    expect(openMock).toHaveBeenCalledTimes(1);
  });

  it("does not mistake its own failed write for contention", async () => {
    onPlatform("win32");
    let realHandle: FileHandle | undefined;
    openMock.mockImplementationOnce(async (path, flags) => {
      realHandle = await vi
        .importActual<typeof import("node:fs/promises")>("node:fs/promises")
        .then((fs) => fs.open(path, flags));
      const failing = {
        writeFile: () => Promise.reject(fsError("EPERM")),
        close: () => realHandle!.close(),
      };
      return failing as unknown as FileHandle;
    });

    const operation = vi.fn(async () => "ran");
    await expect(withLedgerLock(ledgerPath, operation)).rejects.toThrow(
      /Could not lock ledger .*EPERM/,
    );

    expect(operation).not.toHaveBeenCalled();
    expect(openMock).toHaveBeenCalledTimes(1);
    // The lockfile it created is released, not leaked until it goes stale.
    expect(await exists(openMock.mock.calls[0]![0] as string)).toBe(false);
  });
});
