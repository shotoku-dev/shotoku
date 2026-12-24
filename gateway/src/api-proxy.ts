import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import {
  errorCode,
  grantTtlSeconds,
  identifyAgent,
  readAgents,
  readPolicyFile,
  toUserSafeMessage,
} from "@shotoku/core";
import { canonicalName, parameterNames, readApiBody } from "./api-body.js";
import { agentToken, headersForAgent, headersForApi, overridesRequest } from "./api-headers.js";
import { parseApiTarget } from "./api-path.js";
import {
  authorizeApiCall,
  hidesPolicyFields,
  type ApiCall,
  type GatewayAuthorizeOptions,
  type GatewayDecision,
} from "./authorize-request.js";
import { blockedBody } from "./blocked.js";
import type { KeylessConfig } from "./config.js";

/**
 * Keyless calls: the agent calls `http://127.0.0.1:8788/<api>/<path>` with its
 * own token, and never holds the API's key. The gateway checks the policy, adds
 * the key, and forwards the call.
 */

/** The body is held in memory: it must be read before the policy can decide. */
const MAX_BODY_BYTES = 1024 * 1024;

type ApiProxyOptions = KeylessConfig & GatewayAuthorizeOptions;

function refuse(res: http.ServerResponse, status: number, error: string, message: string): void {
  res.writeHead(status, {
    "content-type": "application/json",
    ...(status === 401 ? { "www-authenticate": "Bearer" } : {}),
  });
  res.end(`${JSON.stringify({ error, message }, null, 2)}\n`);
}

/** The whole body, or undefined when it is over the limit. */
function readBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) {
        chunks.push(chunk);
        return;
      }
      // Later chunks are dropped, not refused, so the caller can read the 413.
      chunks.length = 0;
      resolve(undefined);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** What the agent should do next. The explanation's own hint is for the human. */
async function hintFor(decision: GatewayDecision, policyPath: string): Promise<string> {
  if (decision.status !== "pending_approval") {
    return "This is a final denial. Do not retry; tell the user why.";
  }
  const { policy } = await readPolicyFile(policyPath);
  const validity = policy ? `, within ${grantTtlSeconds(policy)} seconds of the approval` : "";
  return (
    "Not done yet: nothing was sent, and you cannot approve it yourself. Tell the user it is " +
    "waiting. After a human approves, make the exact same request again (same method, URL, " +
    `content type and body)${validity}. It then goes through once.`
  );
}

async function forward(
  call: ApiCall,
  headers: ReturnType<typeof headersForApi>,
  res: http.ServerResponse,
): Promise<void> {
  const { request } = call.origin.startsWith("https:") ? https : http;
  const upstream = request(call.origin, {
    method: call.method,
    path: `${call.pathname}${call.search}`,
    headers: {
      ...headers,
      ...(call.body.length > 0 || !["GET", "HEAD"].includes(call.method)
        ? { "content-length": call.body.length }
        : {}),
    },
  });
  // `once` stops listening when the response starts, and an "error" event with no
  // listener would end the process.
  upstream.on("error", () => undefined);
  upstream.end(call.body);

  let response: http.IncomingMessage;
  try {
    [response] = (await once(upstream, "response")) as [http.IncomingMessage];
  } catch (error) {
    const code = errorCode(error);
    refuse(
      res,
      502,
      "api_unreachable",
      `Shotoku approved this call but got no answer from ${call.host}${code ? ` (${code})` : ""}.`,
    );
    return;
  }

  // Redirects are the caller's to follow, through the gateway or not at all.
  res.writeHead(response.statusCode ?? 502, headersForAgent(response.headers));
  await pipeline(response, res).catch(() => res.destroy());
}

export async function handleApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: ApiProxyOptions,
): Promise<void> {
  const token = agentToken(req.headers);
  let actor: string | undefined;
  try {
    actor = identifyAgent(token, await readAgents(options.agentsPath));
  } catch (error) {
    process.stderr.write(`${toUserSafeMessage(error)}\n`);
    refuse(res, 503, "agents_unreadable", "Shotoku cannot check agent tokens. Tell the user.");
    return;
  }
  if (token === undefined || actor === undefined) {
    refuse(res, 401, "unknown_agent", "Send your Shotoku token: Authorization: Bearer shk_...");
    return;
  }

  const method = req.method ?? "GET";
  // A server answers TRACE with the headers it received, the key among them.
  if (method === "TRACE") {
    refuse(res, 405, "method_not_allowed", "Shotoku does not forward TRACE.");
    return;
  }

  const target = parseApiTarget(req.url ?? "");
  if ("problem" in target) {
    refuse(res, 400, "ambiguous_url", `Shotoku refuses this URL: ${target.problem}.`);
    return;
  }
  const api = options.apis.get(target.api);
  if (api === undefined) {
    const known = [...options.apis.keys()].join(", ");
    refuse(res, 404, "unknown_api", `No API is configured under that name. Configured: ${known}.`);
    return;
  }

  const body = await readBody(req);
  if (body === undefined) {
    refuse(res, 413, "body_too_large", `The body is over the ${MAX_BODY_BYTES} byte limit.`);
    return;
  }

  // From here on, only the headers that will be sent count.
  const headers = headersForApi(req.headers, api.headers, token);
  const contentType = headers["content-type"]?.toString();
  const queryNames = parameterNames(target.search);
  const reading = readApiBody(
    body,
    headers["content-encoding"] === undefined ? contentType : undefined,
    queryNames,
  );
  // Rails, Laravel and Symfony take the method from a `_method` field.
  const names = [...queryNames, ...reading.fields].map(canonicalName);
  if (overridesRequest(req.headers) || names.includes("_method")) {
    refuse(res, 400, "method_override", "Shotoku refuses a call that names another method or URL.");
    return;
  }

  const call: ApiCall = {
    actor,
    api: target.api,
    method,
    origin: api.origin,
    host: api.host,
    pathname: `${api.basePath}${target.path}` || "/",
    search: target.search,
    contentType,
    body,
    queryNames,
    reading,
  };
  if (await hidesPolicyFields(call, options.policyPath)) {
    refuse(
      res,
      400,
      "unreadable_body",
      "The policy reads this call's body, and this one can be read two ways or not at all. " +
        "Send plain JSON or a form, with the matching content type and each field once.",
    );
    return;
  }
  const decision = await authorizeApiCall(call, options);

  if (decision.outcome === "block") {
    res.writeHead(403, {
      "content-type": "application/json",
      "x-shotoku-decision": decision.decisionId,
      "x-shotoku-status": decision.status,
    });
    res.end(blockedBody(decision, await hintFor(decision, options.policyPath)));
    return;
  }

  await forward(call, headers, res);
}
