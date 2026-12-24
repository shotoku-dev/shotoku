import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ShotokuError, errorCode, errorMessage } from "./errors.js";

/**
 * Who is calling, when Shotoku runs as a server of its own.
 *
 * Over stdio, an agent is whoever the client says it is. A server that several
 * agents connect to needs better: each agent gets a token, and the token is the
 * identity. It lets its holder *ask*, as that agent, and nothing else. It does
 * not approve, and it opens none of Shotoku's files.
 *
 * Only a hash of each token is stored. A token is 32 random bytes, so a plain
 * SHA-256 is enough: there is nothing to guess, unlike with a password.
 *
 * I/O module: reads and writes the agents file.
 */

export interface AgentCredential {
  /** Recorded as the actor of every decision asked with this token. */
  readonly name: string;
  /** SHA-256 of the token, in hex. */
  readonly tokenHash: string;
  readonly createdAt: string;
}

/** Makes a Shotoku token recognisable, to a reader and to `shotoku doctor`. */
export const AGENT_TOKEN_PREFIX = "shk_";

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;

const hashToken = (token: string): Buffer => createHash("sha256").update(token).digest();

/** `$SHOTOKU_AGENTS`, else `agents.json` in the Shotoku home. */
export function agentsPath(
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const explicit = env["SHOTOKU_AGENTS"]?.trim();
  return explicit ? resolve(explicit) : join(home, "agents.json");
}

/** The name of the agent this token was issued to, if any. */
export function identifyAgent(
  token: string | undefined,
  agents: readonly AgentCredential[],
): string | undefined {
  if (!token) return undefined;
  const hash = hashToken(token);
  return agents.find((agent) => timingSafeEqual(hash, Buffer.from(agent.tokenHash, "hex")))?.name;
}

function isCredential(value: unknown): value is AgentCredential {
  if (typeof value !== "object" || value === null) return false;
  const { name, tokenHash, createdAt } = value as Record<string, unknown>;
  return (
    typeof name === "string" &&
    NAME.test(name) &&
    typeof tokenHash === "string" &&
    HASH.test(tokenHash) &&
    typeof createdAt === "string"
  );
}

/** The registered agents. No file means none; a damaged file is an error. */
export async function readAgents(path: string): Promise<readonly AgentCredential[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw new ShotokuError("config_invalid", `Could not read the agents file "${path}": ${errorMessage(error)}`);
  }

  try {
    const { version, agents } = JSON.parse(raw) as Record<string, unknown>;
    if (version === 1 && Array.isArray(agents) && agents.every(isCredential)) return agents;
  } catch {
    // Falls through to the same error: what matters is that it is unusable.
  }
  throw new ShotokuError("config_invalid", `The agents file "${path}" is damaged or from another version.`);
}

async function writeAgents(path: string, agents: readonly AgentCredential[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // Written aside and renamed, so a server reading it never sees half a file.
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, agents }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

/** Registers an agent and returns its token, which is not stored anywhere. */
export async function addAgent(path: string, name: string): Promise<string> {
  if (!NAME.test(name)) {
    throw new ShotokuError(
      "config_invalid",
      `"${name}" is not a valid agent name. Use up to 64 lowercase letters, digits and dashes.`,
    );
  }
  const agents = await readAgents(path);
  if (agents.some((agent) => agent.name === name)) {
    throw new ShotokuError("config_invalid", `Agent "${name}" already has a token. Remove it first to issue a new one.`);
  }

  const token = `${AGENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  await writeAgents(path, [
    ...agents,
    { name, tokenHash: hashToken(token).toString("hex"), createdAt: new Date().toISOString() },
  ]);
  return token;
}

/** Revokes an agent's token. False when there was no such agent. */
export async function removeAgent(path: string, name: string): Promise<boolean> {
  const agents = await readAgents(path);
  const kept = agents.filter((agent) => agent.name !== name);
  if (kept.length === agents.length) return false;
  await writeAgents(path, kept);
  return true;
}
