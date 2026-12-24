import {
  appendFile,
  mkdir,
  open,
  stat,
  unlink,
} from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Stats } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { toMicros } from "./money.js";
import type {
  ApprovalEntry,
  ApprovalRejectedEntry,
  AuthorizationStatus,
  LedgerIntegrity,
  LedgerIntegrityReport,
  LedgerEntry,
  LedgerSnapshot,
  OpenDenial,
  OpenGrant,
  PolicyChangeEntry,
} from "./types.js";
import { ShotokuError, errorMessage } from "./errors.js";
import { isAuthorizationStatus } from "./validation.js";
import { canonicalizeLedgerPath } from "./paths.js";
import { denialScope, grantSignature } from "./grant.js";
import { actorResourceKey, recipientTotalKey } from "./recipient.js";
import { checkAnchor, readAnchor, writeAnchor, type ChainPosition } from "./anchor.js";
import {
  LEDGER_GENESIS_HASH,
  hashLedgerRecord,
} from "./integrity.js";

/**
 * Every kind of record that can live in the append-only ledger file. Records
 * other than decisions carry a `kind`; a decision has none, which is how
 * ledgers written before kinds existed still read.
 */
type LedgerRecord = LedgerEntry | ApprovalEntry | ApprovalRejectedEntry | PolicyChangeEntry;

interface LedgerReadState {
  readonly records: readonly LedgerRecord[];
  readonly report: LedgerIntegrityReport;
}

const LEDGER_LOCK_RETRY_MS = 25;
const LEDGER_LOCK_TIMEOUT_MS = 5_000;
const LEDGER_LOCK_STALE_MS = 30_000;
const LEDGER_TORN_READ_RETRY_MS = 20;
const DAY_MS = 24 * 60 * 60 * 1_000;

function isApproval(record: LedgerRecord): record is ApprovalEntry {
  return (record as Partial<ApprovalEntry>).kind === "approval";
}

function isDecision(record: LedgerRecord): record is LedgerEntry {
  return !("kind" in record);
}

function isRejection(record: LedgerRecord): record is ApprovalRejectedEntry {
  return (record as Partial<ApprovalRejectedEntry>).kind === "approval_rejected";
}

function isPolicyChange(record: LedgerRecord): record is PolicyChangeEntry {
  return (record as Partial<PolicyChangeEntry>).kind === "policy_change";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReasonList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (reason) =>
        isRecord(reason) &&
        typeof reason["type"] === "string" &&
        typeof reason["text"] === "string",
    )
  );
}

function isLedgerIntegrity(value: unknown): value is LedgerIntegrity {
  return (
    isRecord(value) &&
    value["version"] === 1 &&
    Number.isInteger(value["sequence"]) &&
    typeof value["sequence"] === "number" &&
    value["sequence"] > 0 &&
    typeof value["previousHash"] === "string" &&
    typeof value["hash"] === "string"
  );
}

function isLedgerEntry(value: unknown): value is LedgerEntry {
  if (!isRecord(value)) return false;
  if (typeof value["decisionId"] !== "string") return false;
  if (typeof value["timestamp"] !== "string") return false;
  if (!isRecord(value["request"]) || !isRecord(value["response"])) return false;

  const request = value["request"];
  const response = value["response"];

  const integrity = value["integrity"];

  return (
    typeof request["actor"] === "string" &&
    typeof request["action"] === "string" &&
    typeof request["resource"] === "string" &&
    typeof response["approved"] === "boolean" &&
    isAuthorizationStatus(response["status"]) &&
    isReasonList(response["reasons"]) &&
    typeof response["decisionId"] === "string" &&
    typeof response["timestamp"] === "string" &&
    (integrity === undefined || isLedgerIntegrity(integrity))
  );
}

function isApprovalEntry(value: unknown): value is ApprovalEntry {
  const integrity = isRecord(value) ? value["integrity"] : undefined;

  return (
    isRecord(value) &&
    value["kind"] === "approval" &&
    typeof value["approvalId"] === "string" &&
    typeof value["decisionId"] === "string" &&
    (value["verdict"] === "approved" || value["verdict"] === "denied") &&
    typeof value["timestamp"] === "string" &&
    (value["via"] === undefined || typeof value["via"] === "string") &&
    (integrity === undefined || isLedgerIntegrity(integrity))
  );
}

function isApprovalRejectedEntry(value: unknown): value is ApprovalRejectedEntry {
  const integrity = isRecord(value) ? value["integrity"] : undefined;
  return (
    isRecord(value) &&
    value["kind"] === "approval_rejected" &&
    typeof value["attemptId"] === "string" &&
    typeof value["decisionId"] === "string" &&
    (value["verdict"] === "approved" || value["verdict"] === "denied") &&
    (value["via"] === undefined || typeof value["via"] === "string") &&
    typeof value["reason"] === "string" &&
    typeof value["timestamp"] === "string" &&
    (integrity === undefined || isLedgerIntegrity(integrity))
  );
}

function isPolicyChangeEntry(value: unknown): value is PolicyChangeEntry {
  const integrity = isRecord(value) ? value["integrity"] : undefined;
  return (
    isRecord(value) &&
    value["kind"] === "policy_change" &&
    typeof value["changeId"] === "string" &&
    typeof value["timestamp"] === "string" &&
    (value["previousHash"] === null || typeof value["previousHash"] === "string") &&
    typeof value["policyHash"] === "string" &&
    (value["fileModifiedAt"] === undefined || typeof value["fileModifiedAt"] === "string") &&
    (integrity === undefined || isLedgerIntegrity(integrity))
  );
}

function parseLedgerRecord(line: string, lineNumber: number): LedgerRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    throw new ShotokuError(
      "ledger_corrupt",
      `Ledger is corrupt at line ${lineNumber}: ${errorMessage(error)}`,
    );
  }

  if (
    isApprovalEntry(parsed) ||
    isApprovalRejectedEntry(parsed) ||
    isPolicyChangeEntry(parsed) ||
    isLedgerEntry(parsed)
  ) {
    return parsed;
  }

  throw new ShotokuError(
    "ledger_corrupt",
    `Ledger is corrupt at line ${lineNumber}: record has an invalid shape`,
  );
}

function recordBody(record: LedgerRecord): Record<string, unknown> {
  const source = record as unknown as Record<string, unknown>;
  const body: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(source)) {
    if (key !== "integrity") body[key] = value;
  }

  return body;
}

function verifyRecordIntegrity(
  record: LedgerRecord,
  sequence: number,
  previousHash: string,
  lineNumber: number,
): { readonly hash: string; readonly legacy: boolean } {
  const expectedHash = hashLedgerRecord(previousHash, recordBody(record));
  const integrity = record.integrity;

  if (!integrity) {
    return { hash: expectedHash, legacy: true };
  }

  if (integrity.sequence !== sequence) {
    throw new ShotokuError(
      "ledger_corrupt",
      `Ledger is corrupt at line ${lineNumber}: expected sequence ${sequence}, found ${integrity.sequence}`,
    );
  }

  if (integrity.previousHash !== previousHash) {
    throw new ShotokuError(
      "ledger_corrupt",
      `Ledger is corrupt at line ${lineNumber}: previous hash does not match`,
    );
  }

  if (integrity.hash !== expectedHash) {
    throw new ShotokuError(
      "ledger_corrupt",
      `Ledger is corrupt at line ${lineNumber}: record hash does not match`,
    );
  }

  return { hash: integrity.hash, legacy: false };
}

async function ensureLedgerDir(ledgerPath: string): Promise<void> {
  await mkdir(dirname(ledgerPath), { recursive: true });
}

function emptyLedgerState(anchored: LedgerIntegrityReport["anchor"]): LedgerReadState {
  return {
    records: [],
    report: {
      recordCount: 0,
      legacyRecordCount: 0,
      headHash: LEDGER_GENESIS_HASH,
      ...(anchored !== undefined ? { anchor: anchored } : {}),
    },
  };
}

/**
 * What a process has already read and verified of a ledger file, so the next
 * read only has to parse and verify what was appended since. Finding 9: every
 * decision used to reread and rehash the whole file, twice, so a call took
 * three times longer at 1,500 records than on an empty ledger.
 *
 * Nothing here is a source of truth. It holds the records exactly as parsed
 * from the file; every total is still computed from them, and a process that
 * starts over rebuilds the same state from the file alone.
 */
interface VerifiedLedger {
  /** `dev:ino` of the file read: a replaced file is read again in full. */
  readonly identity: string;
  /** Bytes covered, up to and including the last committed newline. */
  readonly size: number;
  /** Lines covered, blank ones included, for line numbers in errors. */
  readonly lineCount: number;
  readonly mtimeMs: number;
  /** Changed by any write or metadata change, and cannot be set back by utimes. */
  readonly ctimeMs: number;
  /** When the whole file was last verified, for the periodic full pass. */
  readonly fullyVerifiedAt: number;
  readonly records: readonly LedgerRecord[];
  readonly positions: readonly ChainPosition[];
  readonly headHash: string;
  readonly chained: boolean;
  readonly legacyRecordCount: number;
}

/**
 * The cache trusts growth: if a file only got longer, the bytes it had are
 * assumed unchanged and only the new ones are verified. An edit of the same
 * length followed by an append is therefore caught by this full pass, by the
 * next process that starts, or by `shotoku snapshot verify`, not at once.
 */
const LEDGER_FULL_VERIFY_MS = 5 * 60_000;

const verifiedLedgers = new Map<string, VerifiedLedger>();

const counters = { recordsVerified: 0, fullReads: 0 };

/** How much verification this process has done. For tests and diagnostics. */
export function ledgerReadCounters(): { readonly recordsVerified: number; readonly fullReads: number } {
  return { ...counters };
}

interface ChainProgress {
  records: LedgerRecord[];
  positions: ChainPosition[];
  headHash: string;
  chained: boolean;
  legacyRecordCount: number;
}

/**
 * Parses and verifies committed lines (each ending in a newline), continuing
 * the chain from `progress`, which it extends in place. `firstLine` is the
 * 1-based line number of the first line, for error messages.
 */
function verifyLines(text: string, firstLine: number, progress: ChainProgress): void {
  const lines = text.split("\n");
  // The text ends in a newline, so the last element is always empty.
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const lineNumber = firstLine + i;

    const record = parseLedgerRecord(line, lineNumber);
    const integrity = verifyRecordIntegrity(
      record,
      progress.records.length + 1,
      progress.headHash,
      lineNumber,
    );
    counters.recordsVerified += 1;

    // Records without integrity data are legacy only as a prefix, from before
    // the chain existed. After the first chained record, a record without it
    // is one whose fields were stripped.
    if (integrity.legacy && progress.chained) {
      throw new ShotokuError(
        "ledger_corrupt",
        `Ledger is corrupt at line ${lineNumber}: record has no integrity data, but earlier records are chained`,
      );
    }
    if (!integrity.legacy) progress.chained = true;

    progress.headHash = integrity.hash;
    if (integrity.legacy) progress.legacyRecordCount += 1;
    progress.positions.push({
      sequence: progress.records.length + 1,
      writtenHash: record.integrity?.hash,
    });
    progress.records.push(record);
  }
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) count += 1;
  return count;
}

async function statLedger(ledgerPath: string): Promise<Stats | undefined> {
  try {
    return await stat(ledgerPath);
  } catch (error) {
    const code = (error as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") return undefined;
    throw new ShotokuError(
      "ledger_read_failed",
      `Could not read ledger "${ledgerPath}": ${errorMessage(error)}`,
    );
  }
}

/** Bytes of the file from `start` to its end. */
async function readFrom(ledgerPath: string, start: number): Promise<Buffer> {
  try {
    const handle = await open(ledgerPath, "r");
    try {
      const { size } = await handle.stat();
      const buffer = Buffer.alloc(Math.max(0, size - start));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new ShotokuError(
      "ledger_read_failed",
      `Could not read ledger "${ledgerPath}": ${errorMessage(error)}`,
    );
  }
}

/** The committed part of `bytes`: up to and including its last newline. */
function committedPart(bytes: Buffer): Buffer {
  const end = bytes.lastIndexOf(0x0a);
  return end === -1 ? bytes.subarray(0, 0) : bytes.subarray(0, end + 1);
}

/**
 * Readers deliberately take no lock — the TUI polls every few seconds and must
 * not contend with every authorize against the lock timeout. So a read can land
 * mid-append and see a half-written final line.
 *
 * Every committed record is written as `${json}\n`, so a file that does not end
 * in a newline has an append in flight. We give the writer a moment to finish,
 * then ignore a trailing fragment that is still incomplete: it was never
 * committed, carries no integrity claim, and is not part of the chain. Any
 * newline-terminated record that fails to parse or verify is real corruption
 * and still throws.
 *
 * `full` skips what this process already verified, for the integrity report.
 */
async function readLedgerState(
  ledgerPath: string,
  options: { readonly full?: boolean } = {},
): Promise<LedgerReadState> {
  // Before the file, never after: see readAnchor.
  const anchor = await readAnchor(ledgerPath);
  const anchorState = anchor === undefined ? "missing" : anchor.signature ? "signed" : "unsigned";
  const key = resolve(ledgerPath);

  let info = await statLedger(ledgerPath);
  if (info !== undefined && info.size > 0) {
    // A torn final line: give the writer a moment before reading.
    const last = await readFrom(ledgerPath, info.size - 1);
    if (last.length > 0 && last[0] !== 0x0a) {
      await sleep(LEDGER_TORN_READ_RETRY_MS);
      info = await statLedger(ledgerPath);
    }
  }

  if (info === undefined) {
    verifiedLedgers.delete(key);
    if (anchor !== undefined) checkAnchor(ledgerPath, anchor, []);
    return emptyLedgerState(anchorState);
  }

  const identity = `${info.dev}:${info.ino}`;
  const known = options.full ? undefined : verifiedLedgers.get(key);
  const usable =
    known !== undefined &&
    known.identity === identity &&
    Date.now() - known.fullyVerifiedAt < LEDGER_FULL_VERIFY_MS &&
    (info.size > known.size ||
      (info.size === known.size && info.mtimeMs === known.mtimeMs && info.ctimeMs === known.ctimeMs));

  let state: VerifiedLedger | undefined;
  if (usable) {
    state = await extendVerified(ledgerPath, known, info, identity);
  }
  // Anything else (first read, a file that shrank, changed in place, was
  // replaced, or did not extend cleanly) is read and verified in full. If it is
  // corrupt, that read throws.
  state ??= await verifyWhole(ledgerPath, info, identity);
  verifiedLedgers.set(key, state);

  if (anchor !== undefined) checkAnchor(ledgerPath, anchor, state.positions);
  if (state.records.length === 0) return emptyLedgerState(anchorState);

  return {
    records: state.records,
    report: {
      recordCount: state.records.length,
      legacyRecordCount: state.legacyRecordCount,
      headHash: state.headHash,
      anchor: anchorState,
    },
  };
}

/**
 * Brings the verified state up to date with a record this process just
 * appended under the lock, so the next read starts from the file as it is
 * now. Without it, the state would lag one append behind, and an edit of the
 * same length made after that append would look like growth. If the file is
 * not exactly the old state plus this line, the state is dropped and the next
 * read verifies everything.
 */
async function noteOwnAppend(ledgerPath: string, line: string): Promise<void> {
  // Parsed back from the line written, so it is exactly what a reader of the
  // file gets (no undefined fields, same key order).
  const record = parseLedgerRecord(line.trim(), 0);
  const bytes = Buffer.byteLength(line, "utf8");
  const key = resolve(ledgerPath);
  const known = verifiedLedgers.get(key);
  const info = await statLedger(ledgerPath).catch(() => undefined);
  if (
    known === undefined ||
    info === undefined ||
    `${info.dev}:${info.ino}` !== known.identity ||
    info.size !== known.size + bytes ||
    record.integrity?.sequence !== known.records.length + 1
  ) {
    verifiedLedgers.delete(key);
    return;
  }
  verifiedLedgers.set(key, {
    ...known,
    size: info.size,
    lineCount: known.lineCount + 1,
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    records: [...known.records, record],
    positions: [
      ...known.positions,
      { sequence: record.integrity.sequence, writtenHash: record.integrity.hash },
    ],
    headHash: record.integrity.hash,
    chained: true,
  });
}

async function verifyWhole(ledgerPath: string, info: Stats, identity: string): Promise<VerifiedLedger> {
  counters.fullReads += 1;
  const committed = committedPart(await readFrom(ledgerPath, 0));
  const progress: ChainProgress = {
    records: [],
    positions: [],
    headHash: LEDGER_GENESIS_HASH,
    chained: false,
    legacyRecordCount: 0,
  };
  const text = committed.toString("utf8");
  verifyLines(text, 1, progress);
  return {
    identity,
    size: committed.length,
    lineCount: countNewlines(text),
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    fullyVerifiedAt: Date.now(),
    ...progress,
  };
}

/**
 * Verifies only what was appended after `known`, or returns undefined when the
 * new bytes do not continue it cleanly, so the caller reads it all.
 */
async function extendVerified(
  ledgerPath: string,
  known: VerifiedLedger,
  info: Stats,
  identity: string,
): Promise<VerifiedLedger | undefined> {
  if (info.size === known.size) return known;

  // Start on the newline that ended the last record already verified: if it
  // is no longer there, the file did not just grow.
  const bytes = await readFrom(ledgerPath, known.size - 1);
  if (known.size > 0 && bytes[0] !== 0x0a) return undefined;
  const appended = committedPart(known.size > 0 ? bytes.subarray(1) : bytes);

  const progress: ChainProgress = {
    records: [...known.records],
    positions: [...known.positions],
    headHash: known.headHash,
    chained: known.chained,
    legacyRecordCount: known.legacyRecordCount,
  };
  const text = appended.toString("utf8");
  try {
    verifyLines(text, known.lineCount + 1, progress);
  } catch {
    return undefined;
  }
  return {
    identity,
    size: known.size + appended.length,
    lineCount: known.lineCount + countNewlines(text),
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    fullyVerifiedAt: known.fullyVerifiedAt,
    ...progress,
  };
}

async function readRecords(ledgerPath: string): Promise<readonly LedgerRecord[]> {
  return (await readLedgerState(ledgerPath)).records;
}

async function removeStaleLock(lockPath: string): Promise<void> {
  try {
    const info = await stat(lockPath);
    if (Date.now() - info.mtimeMs > LEDGER_LOCK_STALE_MS) {
      await unlink(lockPath);
    }
  } catch {
    // If the lock disappeared between attempts, the next open() will succeed.
  }
}

/**
 * Whether a failed lockfile create means "someone else holds it, retry".
 *
 * EEXIST everywhere. On Windows also EPERM and EACCES: a lockfile its holder
 * has just deleted stays "delete pending" until every handle on it closes, and
 * creating it again in that window fails with one of those instead. A real
 * permission problem still surfaces, as a lock timeout after a few seconds.
 */
export function isLockContention(code: unknown, platform: string = process.platform): boolean {
  if (code === "EEXIST") return true;
  return platform === "win32" && (code === "EPERM" || code === "EACCES");
}

/**
 * Ledger paths locked by the current async call chain. Scoped to the chain
 * rather than the process: two `authorize()` calls started side by side get no
 * store and contend for the file lock normally, while work started *inside* a
 * lock inherits ownership and can re-enter it.
 */
const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();

/**
 * Serialises a read-modify-write cycle on the ledger across processes, using an
 * exclusively-created lockfile. Re-entrant within a call chain that already
 * holds the lock, so an inner `appendDecision` cannot deadlock against its own
 * outer lock.
 *
 * The path is canonicalised first, and everything downstream — the lockfile name
 * and the re-entrancy set — is keyed on that canonical form. Without it, two
 * spellings of one file (`C:\` vs `c:\`, a symlinked directory, a `..`
 * segment) create two lockfiles and the mutual exclusion silently does not
 * exist. Canonicalising in both places matters: keying the lockfile on the
 * canonical path while testing re-entrancy against the raw one would make every
 * nested append wait for a lock its own caller already holds.
 */
export async function withLedgerLock<T>(
  ledgerPath: string,
  operation: () => Promise<T>,
): Promise<T> {
  await ensureLedgerDir(ledgerPath);
  const canonical = await canonicalizeLedgerPath(ledgerPath);

  const owned = heldLocks.getStore();
  if (owned?.has(canonical)) return operation();

  const nested = new Set(owned ?? []);
  nested.add(canonical);
  const run = (): Promise<T> => heldLocks.run(nested, operation);

  // Callers in this process wait their turn here, in order, rather than all
  // polling the lockfile every 25 ms: six calls at once used to take up to
  // six polling rounds each. The lockfile still excludes other processes.
  return inProcessTurn(canonical, () => withFileLock(ledgerPath, canonical, run));
}

/** Tail of the queue of callers in this process, per canonical ledger path. */
const processQueues = new Map<string, Promise<void>>();

async function inProcessTurn<T>(canonical: string, operation: () => Promise<T>): Promise<T> {
  const previous = processQueues.get(canonical) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolveTurn) => {
    release = resolveTurn;
  });
  const tail = previous.then(() => mine);
  processQueues.set(canonical, tail);

  // The same timeout as the lockfile: a caller stuck behind a holder that
  // never finishes fails, closed, instead of waiting forever.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = await Promise.race([
    previous.then(() => true),
    new Promise<false>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(false), LEDGER_LOCK_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);

  if (!waited) {
    // Keep the queue in order: release our turn once the holder finishes.
    void previous.then(release);
    throw new ShotokuError(
      "ledger_lock_timeout",
      "Timed out waiting for the ledger: another call in this process holds it.",
    );
  }

  try {
    return await operation();
  } finally {
    release();
    if (processQueues.get(canonical) === tail) processQueues.delete(canonical);
  }
}

async function withFileLock<T>(
  ledgerPath: string,
  canonical: string,
  run: () => Promise<T>,
): Promise<T> {
  const lockPath = `${canonical}.lock`;
  const start = Date.now();
  let lastCode: unknown;

  while (true) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(lockPath, "wx");
      await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`);
    } catch (error) {
      const code = typeof error === "object" && error !== null
        ? (error as { readonly code?: unknown }).code
        : undefined;
      // Contention only if open() itself failed. Once we hold a handle, the
      // lockfile is ours and any error writing it is a real one.
      if (handle !== undefined || !isLockContention(code)) {
        // We may already own the lockfile: open() succeeded and writeFile threw.
        // Releasing it here matters — the `finally` below is never reached on
        // this path, and a leaked lockfile blocks the ledger until it goes stale.
        if (handle) {
          await handle.close().catch(() => undefined);
          await unlink(lockPath).catch(() => undefined);
        }
        throw new ShotokuError(
          "ledger_lock_timeout",
          `Could not lock ledger "${ledgerPath}": ${errorMessage(error)}`,
        );
      }

      lastCode = code;
      await removeStaleLock(lockPath);
      if (Date.now() - start >= LEDGER_LOCK_TIMEOUT_MS) {
        throw new ShotokuError(
          "ledger_lock_timeout",
          lastCode === "EEXIST"
            ? `Timed out waiting for ledger lock "${lockPath}".`
            : `Timed out waiting for ledger lock "${lockPath}" (last error: ${String(lastCode)}). Check that this directory is writable.`,
        );
      }
      await sleep(LEDGER_LOCK_RETRY_MS);
    }

    if (handle) {
      try {
        return await run();
      } finally {
        await handle.close();
        await unlink(lockPath).catch(() => undefined);
      }
    }
  }
}

/**
 * The hash chain is positional: `withIntegrity` reads the file to learn the
 * head hash and the next sequence number. Two writers doing that concurrently
 * both claim the same position and break the chain permanently, so every path
 * that reaches this function is serialised by the ledger lock.
 */
async function appendRecord(
  record: LedgerRecord,
  ledgerPath: string,
  label: "decision" | "approval" | "approval refusal" | "policy change",
): Promise<void> {
  try {
    await ensureLedgerDir(ledgerPath);
    const chained = await withIntegrity(record, ledgerPath);
    const line = `${JSON.stringify(chained)}\n`;
    await appendFile(ledgerPath, line, "utf8");
    await noteOwnAppend(ledgerPath, line);
    // After the append, never before: a reader that sees the new anchor must
    // find the record it names.
    await writeAnchor(ledgerPath, chained.integrity.sequence, chained.integrity.hash);
  } catch (error) {
    if (error instanceof ShotokuError) throw error;
    throw new ShotokuError(
      "ledger_write_failed",
      `Could not write ${label} ledger "${ledgerPath}": ${errorMessage(error)}`,
    );
  }
}

/** Appends a decision under the ledger lock. Safe to call from inside one. */
export async function appendDecision(
  entry: LedgerEntry,
  ledgerPath: string,
): Promise<void> {
  await withLedgerLock(ledgerPath, () =>
    appendRecord(entry, ledgerPath, "decision"),
  );
}

/** Appends an approval under the ledger lock. Safe to call from inside one. */
export async function appendApproval(
  entry: ApprovalEntry,
  ledgerPath: string,
): Promise<void> {
  await withLedgerLock(ledgerPath, () =>
    appendRecord(entry, ledgerPath, "approval"),
  );
}

/** Appends a refused answer under the ledger lock. Safe to call from inside one. */
export async function appendApprovalRejection(
  entry: ApprovalRejectedEntry,
  ledgerPath: string,
): Promise<void> {
  await withLedgerLock(ledgerPath, () => appendRecord(entry, ledgerPath, "approval refusal"));
}

/** Appends a policy change under the ledger lock. Safe to call from inside one. */
export async function appendPolicyChange(
  entry: PolicyChangeEntry,
  ledgerPath: string,
): Promise<void> {
  await withLedgerLock(ledgerPath, () => appendRecord(entry, ledgerPath, "policy change"));
}

async function withIntegrity<T extends LedgerRecord>(
  entry: T,
  ledgerPath: string,
): Promise<T & { readonly integrity: LedgerIntegrity }> {
  const state = await readLedgerState(ledgerPath);
  const body = recordBody(entry);
  const previousHash = state.report.headHash;
  const integrity: LedgerIntegrity = {
    version: 1,
    sequence: state.report.recordCount + 1,
    previousHash,
    hash: hashLedgerRecord(previousHash, body),
  };

  return { ...body, integrity } as T & { readonly integrity: LedgerIntegrity };
}

export interface ReadOptions {
  readonly status?: AuthorizationStatus;
  readonly actor?: string;
  readonly since?: Date;
}

export async function readDecisions(
  ledgerPath: string,
  options: ReadOptions = {},
): Promise<LedgerEntry[]> {
  const records = await readRecords(ledgerPath);
  const entries = records.filter(isDecision);

  return entries.filter((entry) => {
    if (options.status && entry.response.status !== options.status) return false;
    if (options.actor && entry.request.actor !== options.actor) return false;
    if (options.since && new Date(entry.timestamp) < options.since) return false;
    return true;
  });
}

export async function readApprovals(
  ledgerPath: string,
): Promise<ApprovalEntry[]> {
  const records = await readRecords(ledgerPath);
  return records.filter(isApproval);
}

/** Answers refused because their identity was not an approver. */
export async function getApprovalRejections(
  ledgerPath: string,
): Promise<ApprovalRejectedEntry[]> {
  return (await readRecords(ledgerPath)).filter(isRejection);
}

/** Every policy change the ledger recorded, oldest first. */
export async function getPolicyChanges(ledgerPath: string): Promise<PolicyChangeEntry[]> {
  return (await readRecords(ledgerPath)).filter(isPolicyChange);
}

/**
 * The policy fingerprint the ledger saw last: the latest policy change, or a
 * decision's `policyHash`, whichever comes later. Undefined for a ledger that
 * never recorded one.
 */
function lastPolicyHash(records: readonly LedgerRecord[]): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    if (isPolicyChange(record)) return record.policyHash;
    if (isDecision(record) && record.policyHash !== undefined) return record.policyHash;
  }
  return undefined;
}

export async function getLastPolicyHash(ledgerPath: string): Promise<string | undefined> {
  return lastPolicyHash(await readRecords(ledgerPath));
}

export async function getDecisionById(
  ledgerPath: string,
  decisionId: string,
): Promise<LedgerEntry | undefined> {
  const entries = await readDecisions(ledgerPath);
  return entries.find((e) => e.decisionId === decisionId);
}

export async function getApprovalForDecision(
  ledgerPath: string,
  decisionId: string,
): Promise<ApprovalEntry | undefined> {
  const approvals = await readApprovals(ledgerPath);
  return approvals.find((a) => a.decisionId === decisionId);
}

/** Pending decisions that have not yet been approved or denied by a human. */
export async function getPendingApprovals(
  ledgerPath: string,
): Promise<LedgerEntry[]> {
  const records = await readRecords(ledgerPath);
  const actioned = new Set(
    records.filter(isApproval).map((approval) => approval.decisionId),
  );

  return records.filter(
    (record): record is LedgerEntry =>
      isDecision(record) &&
      record.response.status === "pending_approval" &&
      !actioned.has(record.decisionId),
  );
}

export async function getLedgerIntegrity(
  ledgerPath: string,
): Promise<LedgerIntegrityReport> {
  // In full, every time: this is what `snapshot verify` and `doctor` trust.
  return (await readLedgerState(ledgerPath, { full: true })).report;
}

/**
 * Human approvals that have not been redeemed yet.
 *
 * Derived by set difference rather than stored, exactly like
 * `getPendingApprovals`: a grant is open while an approved decision has an
 * approval record and no later decision references it. Spending a grant is
 * therefore just writing the decision that references it, which needs no new
 * record type and cannot drift out of sync with the ledger it describes.
 */
interface HumanVerdicts {
  readonly grants: readonly OpenGrant[];
  readonly denials: readonly OpenDenial[];
}

/**
 * Open grants and standing denials, in one pass over the file in order.
 *
 * For a given request signature, the last human verdict is the one that
 * stands: a denial after an approval of the same request withdraws the
 * approval's grant, and an approval after a denial supersedes the denial.
 * File order rather than timestamps, which can tie within a millisecond.
 */
function deriveHumanVerdicts(records: readonly LedgerRecord[]): HumanVerdicts {
  const decisions = new Map<string, LedgerEntry>();
  const spent = new Set<string>();

  for (const record of records) {
    if (!isDecision(record)) continue;
    decisions.set(record.decisionId, record);
    if (record.grant) spent.add(record.grant.approvalId);
  }

  const grants = new Map<string, OpenGrant[]>();
  const denials = new Map<string, OpenDenial>();

  for (const record of records) {
    if (!isApproval(record)) continue;

    const decision = decisions.get(record.decisionId);
    if (!decision) continue;
    const signature = grantSignature(decision.request);

    if (record.verdict === "denied") {
      grants.delete(signature);
      denials.set(signature, {
        approvalId: record.approvalId,
        decisionId: record.decisionId,
        deniedAt: record.timestamp,
        signature,
        scope: denialScope(decision.request),
      });
      continue;
    }

    denials.delete(signature);
    if (spent.has(record.approvalId)) continue;
    const open = grants.get(signature) ?? [];
    open.push({
      approvalId: record.approvalId,
      decisionId: record.decisionId,
      approvedAt: record.timestamp,
      signature,
      // A malformed list lifts nothing rather than everything.
      ...(decision.held !== undefined
        ? { held: Array.isArray(decision.held) ? decision.held : [] }
        : {}),
    });
    grants.set(signature, open);
  }

  return { grants: [...grants.values()].flat(), denials: [...denials.values()] };
}

function deriveOpenGrants(records: readonly LedgerRecord[]): readonly OpenGrant[] {
  return deriveHumanVerdicts(records).grants;
}

export async function getLedgerSnapshot(
  ledgerPath: string,
  options: {
    readonly now?: Date;
    /**
     * Count only spend in this currency; records with no currency count as
     * this one. Omit to count every amount, as before currencies existed.
     */
    readonly currency?: string;
  } = {},
): Promise<LedgerSnapshot> {
  // One read for both spend totals and grants. authorize() already reads the
  // whole file twice per call; a third pass would steepen an existing quadratic
  // curve on exactly the path where the lock timeout is reachable.
  const records = await readRecords(ledgerPath);

  const now = options.now ?? new Date();
  const windowStart = new Date(now.getTime() - DAY_MS);

  const dailyTotals: Record<string, number> = {};
  // No prototype: actor names are caller-chosen, and "__proto__" or
  // "constructor" must be just another agent.
  const actorTotals: Record<string, number> = Object.create(null);
  const recipientTotals: Record<string, number> = Object.create(null);
  const actorResourceTotals: Record<string, number> = Object.create(null);
  const currency = options.currency?.toUpperCase();

  for (const record of records) {
    if (!isDecision(record)) continue;
    if (!record.response.approved) continue;
    if (new Date(record.timestamp) < windowStart) continue;

    const amount = record.request.amount;
    if (amount === undefined) continue;
    if (
      currency !== undefined &&
      (record.request.currency?.toUpperCase() ?? currency) !== currency
    ) {
      continue;
    }

    const micros = toMicros(amount);
    const key = `${record.request.actor}|${record.request.resource}`;
    dailyTotals[key] = (dailyTotals[key] ?? 0) + micros;
    // Kept apart rather than summed from dailyTotals: actor and resource are free
    // text, so splitting "a|b|c" back into its parts is ambiguous.
    actorTotals[record.request.actor] =
      (actorTotals[record.request.actor] ?? 0) + micros;
    const pairKey = actorResourceKey(record.request.actor, record.request.resource);
    actorResourceTotals[pairKey] = (actorResourceTotals[pairKey] ?? 0) + micros;

    if (record.request.recipient !== undefined) {
      const recipientKey = recipientTotalKey(
        record.request.actor,
        record.request.resource,
        record.request.recipient,
      );
      recipientTotals[recipientKey] = (recipientTotals[recipientKey] ?? 0) + micros;
    }
  }

  const verdicts = deriveHumanVerdicts(records);
  const lastHash = lastPolicyHash(records);

  return {
    dailyTotals,
    actorTotals,
    recipientTotals,
    actorResourceTotals,
    windowStart: windowStart.toISOString(),
    openGrants: verdicts.grants,
    openDenials: verdicts.denials,
    ...(lastHash !== undefined ? { policyHash: lastHash } : {}),
  };
}

/** Open grants on their own, for `shotoku status`. */
export async function getOpenGrants(
  ledgerPath: string,
): Promise<readonly OpenGrant[]> {
  return deriveOpenGrants(await readRecords(ledgerPath));
}
