import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { errorMessage } from "@shotoku/core";
import { prepareUpstream, type PreparedUpstream } from "./paypal-credentials.js";
import { pricerFor, type PriceQuote, type Pricer } from "./pricing.js";
import {
  callUpstream,
  connectUpstream,
  type UpstreamConnection,
  type UpstreamServerConfig,
} from "./upstream.js";

/**
 * One upstream server, kept usable for as long as Shotoku runs.
 *
 * Under an agent host, Shotoku lives as long as a session and a dead upstream
 * is fixed by restarting the host. `shotoku-mcp serve` runs for weeks: an
 * upstream crashes, or its nine-hour PayPal token runs out. A link reconnects,
 * and it does so before a call is authorized, never after. A call that was
 * already sent is never sent again: it may have paid.
 */
export interface UpstreamLink {
  readonly name: string;
  /** Runs `use` on the connected server. Undefined, without running it, if there is none. */
  with<T>(use: (upstream: LiveUpstream) => Promise<T>): Promise<T | undefined>;
  close(): Promise<void>;
}

export interface LiveUpstream {
  readonly tools: readonly Tool[];
  price(tool: string, args: Record<string, unknown>): Promise<PriceQuote | undefined>;
  call(tool: string, args: Record<string, unknown>, meta?: Record<string, string>): Promise<CallToolResult>;
}

/** What a link does to the outside world. Replaced in tests. */
export interface LinkEffects {
  readonly prepare: (config: UpstreamServerConfig) => Promise<PreparedUpstream | undefined>;
  readonly connect: (config: UpstreamServerConfig) => Promise<UpstreamConnection>;
  readonly warn: (message: string) => void;
  readonly now: () => number;
}

const warn = (message: string): void => void process.stderr.write(`shotoku: ${message}\n`);

const REAL: LinkEffects = {
  prepare: (config) => prepareUpstream(config, warn),
  connect: connectUpstream,
  warn,
  now: Date.now,
};

/** A server that just failed to start is left alone this long. */
const RETRY_AFTER_MS = 30_000;
/** Credentials are renewed with this share of their life still left. */
const RENEW_AT = 0.9;

interface Session {
  readonly connection: UpstreamConnection;
  readonly pricer: Pricer | undefined;
  readonly renewAt: number;
  inUse: number;
  replaced: boolean;
  closed: boolean;
}

export function createUpstreamLink(config: UpstreamServerConfig, effects: LinkEffects = REAL): UpstreamLink {
  let session: Session | undefined;
  let connecting: Promise<void> | undefined;
  let retryAt = 0;

  async function connect(): Promise<void> {
    try {
      const prepared = await effects.prepare(config);
      if (!prepared) throw new Error("its credentials could not be prepared");
      const connection = await effects.connect(prepared.config);
      const next: Session = {
        connection,
        pricer: pricerFor(prepared.config),
        renewAt:
          prepared.expiresInSeconds === undefined
            ? Infinity
            : effects.now() + prepared.expiresInSeconds * 1000 * RENEW_AT,
        inUse: 0,
        replaced: false,
        closed: false,
      };
      connection.client.onclose = () => {
        next.closed = true;
      };

      const previous = session;
      session = next;
      if (previous) {
        previous.replaced = true;
        await closeIfDone(previous);
      }
    } catch (error) {
      retryAt = effects.now() + RETRY_AFTER_MS;
      effects.warn(`could not connect upstream "${config.name}": ${errorMessage(error)}`);
    }
  }

  /** A replaced session is closed once the calls running on it have ended. */
  async function closeIfDone(old: Session): Promise<void> {
    if (old.replaced && old.inUse === 0 && !old.closed) await old.connection.client.close();
  }

  /** The session to use now. One due for renewal that fails is used until it closes. */
  async function current(): Promise<Session | undefined> {
    const usable = session !== undefined && !session.closed;
    const due = !usable || effects.now() >= (session?.renewAt ?? 0);
    if (due && (connecting !== undefined || effects.now() >= retryAt)) {
      connecting ??= connect().finally(() => {
        connecting = undefined;
      });
      await connecting;
    }
    return session?.closed ? undefined : session;
  }

  return {
    name: config.name,

    async with(use) {
      const held = await current();
      if (!held) return undefined;
      held.inUse += 1;
      try {
        return await use({
          tools: held.connection.tools,
          price: async (tool, args) => held.pricer?.price(tool, args),
          call: (tool, args, meta) => callUpstream(held.connection, tool, args, meta),
        });
      } finally {
        held.inUse -= 1;
        await closeIfDone(held);
      }
    },

    async close() {
      if (session && !session.closed) await session.connection.client.close();
    },
  };
}
