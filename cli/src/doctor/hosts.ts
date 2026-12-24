import { readFile } from "node:fs/promises";
import { join, parse } from "node:path";
import { AGENT_TOKEN_PREFIX, errorCode } from "@shotoku/core";

/**
 * Finds the Shotoku MCP servers registered with the agent hosts on this machine.
 *
 * The host's config sets the environment of the server it starts, so that is
 * where the policy, ledger and upstreams file in real use are named. A shell
 * usually resolves to different ones.
 */

export interface Machine {
  readonly home: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface ServerEntry {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Set when the server is reached at an address instead of started. */
  readonly url?: string;
  readonly authorization?: string;
}

/** A Shotoku that runs on its own (`shotoku-mcp serve`), and the token this agent has for it. */
export interface ShotokuServer {
  readonly url: string;
  readonly token: string;
}

export interface ShotokuEntry {
  /** The host config it was found in. */
  readonly file: string;
  /** The directory relative paths in it start from. */
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface HostScan {
  /** Shotoku started by the host, as the agent's own user. */
  readonly entries: readonly ShotokuEntry[];
  /** Shotoku running on its own. */
  readonly servers: readonly ShotokuServer[];
  /** Host configs that exist and are not valid JSON. */
  readonly unreadable: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The servers of a `{ "mcpServers": { name: { command, args, env } } }` object. */
export function serversOf(config: unknown): ServerEntry[] {
  const servers = isRecord(config) ? config["mcpServers"] : undefined;
  if (!isRecord(servers)) return [];

  return Object.entries(servers).flatMap(([name, server]) => {
    if (!isRecord(server)) return [];
    const { command, args, env, url, headers } = server;
    const authorization = isRecord(headers)
      ? Object.entries(headers).find(([header]) => header.toLowerCase() === "authorization")?.[1]
      : undefined;
    return [
      {
        name,
        command: typeof command === "string" ? command : "",
        args: Array.isArray(args) ? args.filter((arg) => typeof arg === "string") : [],
        env: isRecord(env)
          ? Object.fromEntries(
              Object.entries(env).filter((pair): pair is [string, string] => typeof pair[1] === "string"),
            )
          : {},
        ...(typeof url === "string" ? { url } : {}),
        ...(typeof authorization === "string" ? { authorization } : {}),
      },
    ];
  });
}

function isShotoku(server: ServerEntry): boolean {
  return (
    [server.command, ...server.args].some((part) => part.includes("shotoku-mcp")) ||
    Object.keys(server.env).some((name) => name.startsWith("SHOTOKU_"))
  );
}

/** The address `shotoku-mcp connect` uses when SHOTOKU_URL is not set. */
const DEFAULT_URL = "http://127.0.0.1:8787/mcp";

/**
 * The running Shotoku an entry points at, if it does: by address with an agent
 * token, or through `shotoku-mcp connect`. Hosts allow `${NAME}` in place of a
 * value, so a token need not be written in the file.
 */
function runningServer(server: ServerEntry, env: Machine["env"]): ShotokuServer | undefined {
  const expand = (value: string): string => value.replace(/\$\{(\w+)\}/g, (_, name: string) => env[name] ?? "");
  const url = expand(server.url ?? server.env["SHOTOKU_URL"] ?? DEFAULT_URL);
  const token = expand(
    server.url === undefined ? (server.env["SHOTOKU_TOKEN"] ?? "") : (server.authorization ?? "").replace(/^Bearer /i, ""),
  );
  return token.startsWith(AGENT_TOKEN_PREFIX) && URL.canParse(url) ? { url, token } : undefined;
}

/**
 * Claude Desktop, Claude Code and Cursor: for this user, then for this project.
 *
 * `cwd` is where the host starts the server, because a Shotoku config or policy
 * there wins over SHOTOKU_HOME. Claude Code and Cursor start it in the project.
 * Claude Desktop has no project; the filesystem root stands for "nowhere".
 */
function hostConfigs(machine: Machine): { readonly file: string; readonly cwd: string }[] {
  const { home, cwd, env } = machine;
  const desktop = [
    join(env["APPDATA"] ?? join(home, "AppData", "Roaming"), "Claude"),
    join(home, "Library", "Application Support", "Claude"),
    join(home, ".config", "Claude"),
  ].map((folder) => join(folder, "claude_desktop_config.json"));

  const inProject = [
    join(home, ".claude.json"),
    join(home, ".cursor", "mcp.json"),
    join(cwd, ".mcp.json"),
    join(cwd, ".cursor", "mcp.json"),
  ];

  return [
    ...desktop.map((file) => ({ file, cwd: parse(home).root })),
    ...inProject.map((file) => ({ file, cwd })),
  ];
}

export async function findShotokuEntries(machine: Machine): Promise<HostScan> {
  const entries: ShotokuEntry[] = [];
  const servers = new Map<string, ShotokuServer>();
  const unreadable: string[] = [];

  for (const { file, cwd } of hostConfigs(machine)) {
    let config: unknown;
    try {
      config = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) unreadable.push(file);
      else if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(errorCode(error) ?? "")) throw error;
      continue;
    }

    const add = (from: unknown, directory: string): void => {
      for (const server of serversOf(from)) {
        const running = runningServer(server, machine.env);
        if (running) servers.set(`${running.url} ${running.token}`, running);
        else if (isShotoku(server)) entries.push({ file, cwd: directory, env: server.env });
      }
    };
    add(config, cwd);
    // Claude Code keeps servers added for one project under `projects`.
    const projects = isRecord(config) ? config["projects"] : undefined;
    if (isRecord(projects)) {
      for (const [directory, project] of Object.entries(projects)) add(project, directory);
    }
  }

  return { entries, servers: [...servers.values()], unreadable };
}
