import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveShotokuPaths, toUserSafeMessage } from "@shotoku/core";
import { currentIdentity } from "../via.js";
import { probeRead, probeWrite, replaceableFolder, type Access } from "./access.js";
import { findShotokuEntries, serversOf, type HostScan, type Machine } from "./hosts.js";
import { checkServer } from "./server.js";

/**
 * `shotoku doctor`: can whoever runs this get around Shotoku?
 *
 * Shotoku decides; it does not hold the agent back. An agent with a terminal
 * runs as some OS user, and if that user can read the upstream keys, change the
 * policy or write the ledger, the agent can pay without asking, raise its own
 * limits or approve its own requests. So the check is run from the agent's
 * terminal and tries exactly those things, without changing any file.
 *
 * Two rules. A secret's value is never put in a report, only its name. And a
 * file that was not found is `unknown`: looking in the wrong place must not
 * read as a pass.
 */

export type Subject =
  | "Upstream keys"
  | "Policy"
  | "Ledger"
  | "Agent tokens"
  | "Program"
  | "Secrets"
  | "Host config"
  | "Server";
export type Reach = "reachable" | "out_of_reach" | "unknown";
export type Verdict = "not_enforced" | "incomplete" | "out_of_reach";

export interface Finding {
  readonly subject: Subject;
  readonly reach: Reach;
  readonly path?: string;
  readonly notes: readonly string[];
}

export interface DoctorReport {
  /** The OS user the checks ran as. */
  readonly user: string;
  readonly findings: readonly Finding[];
}

export interface DoctorOptions extends Machine {
  readonly policy?: string;
  readonly ledger?: string;
  readonly upstreams?: string;
}

/** What holding each of Shotoku's own secrets lets an agent do. */
const SECRETS: readonly (readonly [name: string, consequence: string])[] = [
  ["SHOTOKU_TELEGRAM_BOT_TOKEN", "the agent can rewrite the approval messages you see on your phone"],
  ["SHOTOKU_RECEIPT_SECRET", "the agent can sign its own receipts"],
  ["SHOTOKU_SNAPSHOT_SECRET", "the agent can re-sign a ledger it rewrote"],
  ["SHOTOKU_WEBHOOK_SECRET", "the agent can forge the answers posted to your application"],
];

const REACH: Readonly<Record<Access, Reach>> = {
  granted: "reachable",
  refused: "out_of_reach",
  missing: "unknown",
};

export function verdictOf(report: DoctorReport): Verdict {
  const reached = new Set(report.findings.map((finding) => finding.reach));
  if (reached.has("reachable")) return "not_enforced";
  return reached.has("unknown") ? "incomplete" : "out_of_reach";
}

/** `replaceable` is passed in by tests: no folder a test makes is out of its own user's hands. */
export async function runDoctor(
  options: DoctorOptions,
  replaceable: typeof replaceableFolder = replaceableFolder,
): Promise<DoctorReport> {
  const hosts = await findShotokuEntries(options);
  return {
    user: currentIdentity().username || "unknown",
    findings: [
      ...hosts.unreadable.map((path): Finding => ({
        subject: "Host config",
        reach: "unknown",
        path,
        notes: ["Not valid JSON, so a Shotoku server registered in it was not checked."],
      })),
      ...(await Promise.all(hosts.servers.map((server) => checkServer(server, replaceable)))).flat(),
      ...(await checkUpstreams(options, hosts)),
      ...(await checkPolicyAndLedger(options, hosts, replaceable)),
      ...checkSecrets(options, hosts),
    ],
  };
}

async function checkUpstreams(options: DoctorOptions, hosts: HostScan): Promise<Finding[]> {
  const files = new Set<string>();
  if (options.upstreams !== undefined) {
    files.add(resolve(options.cwd, options.upstreams));
  } else {
    for (const { cwd, env } of [options, ...hosts.entries]) {
      const path = env["SHOTOKU_MCP_UPSTREAMS"];
      if (path) files.add(resolve(cwd, path));
    }
  }

  if (files.size === 0) {
    // A running server answers for its own.
    if (hosts.servers.length > 0 && hosts.entries.length === 0) return [];
    return [
      {
        subject: "Upstream keys",
        reach: "unknown",
        notes: ["No upstreams file found. Without one, the agent asks Shotoku only when it chooses to."],
      },
    ];
  }

  return Promise.all(
    [...files].map(async (path): Promise<Finding> => {
      const access = await probeRead(path);
      return { subject: "Upstream keys", reach: REACH[access], path, notes: await upstreamNotes(path, access) };
    }),
  );
}

async function upstreamNotes(path: string, access: Access): Promise<string[]> {
  if (access === "missing") return ["Not found."];
  if (access === "refused") return ["Not readable."];

  let names: string;
  try {
    names = serversOf(JSON.parse(await readFile(path, "utf8")))
      .map(({ name, env }) => `${name} (${Object.keys(env).join(", ") || "no key"})`)
      .join(", ");
  } catch {
    names = "";
  }
  return [
    `Readable${names ? `: ${names}` : "."}`,
    "The agent can call these servers itself, without asking Shotoku.",
  ];
}

async function checkPolicyAndLedger(
  options: DoctorOptions,
  hosts: HostScan,
  replaceable: typeof replaceableFolder,
): Promise<Finding[]> {
  const policies = new Set<string>();
  const ledgers = new Set<string>();
  const problems = new Set<string>();

  const flags = {
    ...(options.policy !== undefined ? { policy: resolve(options.cwd, options.policy) } : {}),
    ...(options.ledger !== undefined ? { ledger: resolve(options.cwd, options.ledger) } : {}),
  };
  const add = async (cwd: string, env: Machine["env"], isFallback: boolean): Promise<void> => {
    try {
      const { policy, ledger } = await resolveShotokuPaths({ ...flags, cwd, env });
      if (!isFallback || policy.source !== "home") policies.add(policy.path);
      if (!isFallback || ledger.source !== "home") ledgers.add(ledger.path);
    } catch (error) {
      problems.add(toUserSafeMessage(error));
    }
  };

  for (const { cwd, env } of hosts.entries) {
    // Some hosts hand the server their whole environment, some only the entry's.
    await add(cwd, { ...options.env, ...env }, false);
    await add(cwd, env, false);
  }
  // This shell too. Once a host config was found, the default home counts for
  // nothing here: only a file something points at does.
  await add(options.cwd, options.env, hosts.entries.length + hosts.servers.length > 0);

  return [
    ...[...problems].map((note): Finding => ({ subject: "Host config", reach: "unknown", notes: [note] })),
    ...(await Promise.all(
      [...policies].map((path) => checkControl("Policy", path, "The agent can change its own limits.", replaceable)),
    )),
    ...(await Promise.all(
      [...ledgers].map((path) => checkControl("Ledger", path, "The agent can approve its own requests.", replaceable)),
    )),
  ];
}

/** Whether the agent controls what is in a file: by writing it, or by replacing a folder above it. */
export async function checkControl(
  subject: Subject,
  path: string,
  consequence: string,
  replaceable: typeof replaceableFolder,
): Promise<Finding> {
  const access = await probeWrite(path);
  if (access === "granted") return { subject, reach: "reachable", path, notes: ["Writable.", consequence] };
  if (access === "missing") return { subject, reach: "unknown", path, notes: ["Not found."] };

  const folder = await replaceable(path);
  if (folder !== undefined) {
    return { subject, reach: "reachable", path, notes: [`Not writable, but ${folder} can be replaced.`, consequence] };
  }
  return { subject, reach: "out_of_reach", path, notes: ["Not writable."] };
}

function checkSecrets(options: DoctorOptions, hosts: HostScan): Finding[] {
  const notesFor = (env: Machine["env"]): string[] =>
    SECRETS.filter(([name]) => env[name]?.trim()).map(([name, consequence]) => `${name}: ${consequence}.`);

  const findings: Finding[] = [];
  const here = notesFor(options.env);
  if (here.length > 0) {
    findings.push({ subject: "Secrets", reach: "reachable", path: "this environment", notes: here });
  }
  for (const { file, env } of hosts.entries) {
    const notes = notesFor(env);
    if (notes.length > 0) findings.push({ subject: "Secrets", reach: "reachable", path: file, notes });
  }

  if (findings.length > 0) return findings;
  return [
    { subject: "Secrets", reach: "out_of_reach", notes: ["None in this environment or in a host config found here."] },
  ];
}
