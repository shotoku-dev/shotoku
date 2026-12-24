import { errorMessage } from "@shotoku/core";
import { probeRead, type replaceableFolder } from "./access.js";
import { checkControl, type Finding } from "./check.js";
import type { ShotokuServer } from "./hosts.js";

/**
 * Checks a Shotoku that runs as a process of its own (`shotoku-mcp serve`).
 *
 * The host config then names an address, not files. So the server is asked
 * which files it uses, with the agent's own token, and each one is tried from
 * here. The server's word is only taken for *where* to look, never for whether
 * a file is safe.
 */

const TIMEOUT_MS = 5_000;

/** What controlling each kind of file would give an agent. */
const CONSEQUENCE = {
  "Upstream keys": "The agent can add a program that Shotoku runs, and read its keys that way.",
  Policy: "The agent can change its own limits.",
  Ledger: "The agent can approve its own requests.",
  "Agent tokens": "The agent can register itself under another name.",
  Program: "The agent can change what Shotoku runs, and read its keys that way.",
} as const;

interface NamedFile {
  readonly subject: keyof typeof CONSEQUENCE;
  readonly path: string;
}

function isNamedFile(value: unknown): value is NamedFile {
  if (typeof value !== "object" || value === null) return false;
  const { subject, path } = value as Record<string, unknown>;
  return typeof subject === "string" && Object.hasOwn(CONSEQUENCE, subject) && typeof path === "string";
}

async function askForFiles(server: ShotokuServer): Promise<readonly NamedFile[]> {
  const response = await fetch(new URL("/status", server.url), {
    headers: { Authorization: `Bearer ${server.token}` },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => {
    throw new Error("Not answering. Start it with: shotoku-mcp serve");
  });
  if (response.status === 401) throw new Error("It does not know this agent's token.");

  const body: unknown = await response.json().catch(() => undefined);
  const files = typeof body === "object" && body !== null && "files" in body ? body.files : undefined;
  if (!response.ok || !Array.isArray(files) || files.length === 0 || !files.every(isNamedFile)) {
    throw new Error("It did not answer like a Shotoku server.");
  }
  return files;
}

export async function checkServer(
  server: ShotokuServer,
  replaceable: typeof replaceableFolder,
): Promise<Finding[]> {
  let files: readonly NamedFile[];
  try {
    files = await askForFiles(server);
  } catch (error) {
    return [
      {
        subject: "Server",
        reach: "unknown",
        path: server.url,
        notes: [errorMessage(error), "Its files were not checked."],
      },
    ];
  }

  const findings = await Promise.all(
    files.map(async ({ subject, path }): Promise<Finding> => {
      const control = await checkControl(subject, path, CONSEQUENCE[subject], replaceable);
      // For the keys, reading is enough: whoever has them needs no control.
      if (subject !== "Upstream keys" || (await probeRead(path)) !== "granted") return control;
      const notes = ["Readable.", "The agent can call these servers itself, without asking Shotoku."];
      return { subject, reach: "reachable", path, notes };
    }),
  );
  if (files.some((file) => file.subject === "Upstream keys")) return findings;
  const notes = ["This server wraps nothing. The agent asks it only when it chooses to."];
  return [{ subject: "Upstream keys", reach: "unknown", path: server.url, notes }, ...findings];
}
