import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { canonicalJson } from "./integrity.js";
import { ShotokuError, errorMessage } from "./errors.js";

/**
 * The ledger anchor: a small file next to the ledger, rewritten after every
 * append, holding the sequence and hash of the last record.
 *
 * The hash chain proves that no committed line was edited. It cannot prove that
 * none is missing at the end: drop the last three lines and what remains is a
 * perfectly valid, shorter chain. The anchor remembers how long the chain was,
 * so a reader can tell.
 *
 * What it does not do: anyone who can write both files can rewrite both. With
 * SHOTOKU_SNAPSHOT_SECRET set, the anchor is HMAC-signed, and rewriting it then
 * also needs the secret. A local anchor raises the bar; only an anchor off the
 * machine (a signed snapshot kept elsewhere) settles it.
 *
 * I/O module: reads the environment and the filesystem.
 */

export interface LedgerAnchor {
  readonly version: 1;
  /** Sequence of the last record the writer appended. */
  readonly sequence: number;
  /** Its hash. */
  readonly hash: string;
  readonly updatedAt: string;
  readonly signature?: { readonly algorithm: "HMAC-SHA256"; readonly value: string };
}

/** How a ledger's anchor was found, for integrity reports. */
export type AnchorState = "missing" | "unsigned" | "signed";

const SECRET_VARIABLE = "SHOTOKU_SNAPSHOT_SECRET";
const RENAME_RETRIES = 5;
const RENAME_RETRY_MS = 20;

export function anchorPathFor(ledgerPath: string): string {
  return `${ledgerPath}.anchor`;
}

function secret(): string | undefined {
  const value = process.env[SECRET_VARIABLE];
  return value !== undefined && value.length > 0 ? value : undefined;
}

function sign(sequence: number, hash: string, key: string): string {
  return createHmac("sha256", key)
    .update(canonicalJson({ version: 1, sequence, hash }))
    .digest("hex");
}

function sameHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

/**
 * Records the new head. Called under the ledger lock, after the append.
 *
 * Written to a temporary file and renamed over the anchor, so a reader sees the
 * old anchor or the new one, never half of one. Best effort: if the rename
 * keeps failing (Windows refuses it while another process has the file open),
 * the anchor is left one record behind, which a reader accepts — it only ever
 * checks that the file reaches at least as far as the anchor.
 */
export async function writeAnchor(ledgerPath: string, sequence: number, hash: string): Promise<void> {
  const key = secret();
  const anchor: LedgerAnchor = {
    version: 1,
    sequence,
    hash,
    updatedAt: new Date().toISOString(),
    ...(key !== undefined
      ? { signature: { algorithm: "HMAC-SHA256", value: sign(sequence, hash, key) } }
      : {}),
  };

  const path = anchorPathFor(ledgerPath);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(anchor)}\n`, "utf8");
  } catch {
    return;
  }

  for (let attempt = 0; attempt < RENAME_RETRIES; attempt += 1) {
    try {
      await rename(temporary, path);
      return;
    } catch {
      await sleep(RENAME_RETRY_MS);
    }
  }
}

function corrupt(ledgerPath: string, detail: string): ShotokuError {
  return new ShotokuError(
    "ledger_corrupt",
    `${detail}. If you deleted or replaced the ledger on purpose, delete ${anchorPathFor(ledgerPath)} as well.`,
  );
}

function parseAnchor(raw: string, ledgerPath: string): LedgerAnchor {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw corrupt(ledgerPath, `Ledger anchor is unreadable: ${errorMessage(error)}`);
  }

  const record = value as Record<string, unknown> | null;
  const signature = record?.["signature"] as Record<string, unknown> | undefined;
  if (
    typeof record !== "object" ||
    record === null ||
    record["version"] !== 1 ||
    typeof record["sequence"] !== "number" ||
    !Number.isInteger(record["sequence"]) ||
    record["sequence"] < 0 ||
    typeof record["hash"] !== "string" ||
    typeof record["updatedAt"] !== "string" ||
    (signature !== undefined &&
      (typeof signature !== "object" ||
        signature === null ||
        signature["algorithm"] !== "HMAC-SHA256" ||
        typeof signature["value"] !== "string"))
  ) {
    throw corrupt(ledgerPath, "Ledger anchor has an invalid shape");
  }
  return record as unknown as LedgerAnchor;
}

/**
 * The anchor, checked against the secret if one is set. Undefined when there
 * is none: ledgers written before anchors existed have none until their next
 * write.
 *
 * Read *before* the ledger: the writer appends first and moves the anchor
 * second, so an anchor read first can never claim more than the file read
 * after it holds.
 */
export async function readAnchor(ledgerPath: string): Promise<LedgerAnchor | undefined> {
  let raw: string;
  try {
    raw = await readFile(anchorPathFor(ledgerPath), "utf8");
  } catch (error) {
    const code = (error as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") return undefined;
    throw new ShotokuError(
      "ledger_read_failed",
      `Could not read ledger anchor "${anchorPathFor(ledgerPath)}": ${errorMessage(error)}`,
    );
  }

  const anchor = parseAnchor(raw, ledgerPath);
  const key = secret();
  if (key !== undefined) {
    if (anchor.signature === undefined) {
      throw corrupt(
        ledgerPath,
        `Ledger anchor is not signed, but ${SECRET_VARIABLE} is set: either a process wrote the ledger without the secret (set it for every process that writes this ledger), or the anchor was replaced`,
      );
    }
    if (!sameHex(anchor.signature.value, sign(anchor.sequence, anchor.hash, key))) {
      throw corrupt(ledgerPath, "Ledger anchor signature does not match: the anchor was rewritten");
    }
  }
  return anchor;
}

/** A chained record's position and claimed hash, as the reader saw it. */
export interface ChainPosition {
  readonly sequence: number;
  /** `integrity.hash` as written, or undefined for a record with no integrity data. */
  readonly writtenHash: string | undefined;
}

/**
 * Checks that the ledger reaches the anchor: the record at the anchored
 * sequence exists, is chained, and has the anchored hash.
 */
export function checkAnchor(
  ledgerPath: string,
  anchor: LedgerAnchor,
  positions: readonly ChainPosition[],
): void {
  if (anchor.sequence === 0) return;
  if (positions.length < anchor.sequence) {
    throw corrupt(
      ledgerPath,
      `Ledger is truncated: the anchor records ${anchor.sequence} records, the file has ${positions.length}`,
    );
  }
  const anchored = positions[anchor.sequence - 1];
  if (anchored?.writtenHash === undefined) {
    throw corrupt(
      ledgerPath,
      `Ledger was altered: record ${anchor.sequence} has no integrity data, but the anchor says it was chained`,
    );
  }
  if (anchored.writtenHash !== anchor.hash) {
    throw corrupt(ledgerPath, `Ledger was altered: record ${anchor.sequence} does not match the anchor`);
  }
}
