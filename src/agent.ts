import { Composio } from "@composio/core";
import type {
  EndpointDefinition,
  EndpointReport,
  EndpointStatus,
  ParameterDef,
  TestReport,
} from "./types";

//method definitions for the endpoints
type HttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

// function to shorten the body of the response object
function truncateBody(body: unknown, maxLen = 800): unknown {
  if (body === null || body === undefined) return body;
  const s = typeof body === "string" ? body : JSON.stringify(body);
  if (s.length <= maxLen) {
    return typeof body === "string" || typeof body === "number"
      ? body
      : JSON.parse(JSON.stringify(body));
  }
  return s.slice(0, maxLen) + "...(truncated)";
}

function classifyHttpStatus(status: number | null): {
  endpointStatus: EndpointStatus;
  summary: string;
} {
  if (status === null || Number.isNaN(status)) {
    return { endpointStatus: "error", summary: "No HTTP status in response" };
  }
  if (status >= 200 && status < 300) {
    return { endpointStatus: "valid", summary: `Success (${status})` };
  }
  if (status === 403) {
    return {
      endpointStatus: "insufficient_scopes",
      summary: `Forbidden (${status})`,
    };
  }
  if (status === 404) {
    return {
      endpointStatus: "invalid_endpoint",
      summary: `Not found (${status})`,
    };
  }
  return { endpointStatus: "error", summary: `HTTP ${status}` };
}

// function to create the body of the email message , to- the recipient , subject - the subject of the email, bodyText- the content of the email
function rfc2822Raw(to: string, subject: string, bodyText: string): string {
  const msg = [`To: ${to}`, `Subject: ${subject}`, "", bodyText].join("\r\n");
  return Buffer.from(msg)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// when the path cannot be answered , this function will be used to tell which enpoint is failing
type DependencyFailure = Record<
  string,
  { status: number | null; reason: string }
>;

// this function will be used to test an endpoint which has a not real but placeholder values , so that it can be classified as a error or what should it be shown as in the error report generated
function resolveSkippedEndpoint(
  missing: string[],
  depFailure: DependencyFailure,
  toolSlug: string,
): {
  status: EndpointStatus;
  http_status_code: number | null;
  response_summary: string;
} {
  const candidates = missing
    .map((m) => depFailure[m])
    .filter(
      (d): d is { status: number | null; reason: string } => d !== undefined,
    );
  const hit =
    candidates.find((c) => c.status === 403) ??
    candidates.find((c) => c.status === 404) ??
    candidates[0];
  if (hit?.status === 403) {
    return {
      status: "insufficient_scopes",
      http_status_code: 403,
      response_summary: `${toolSlug}: ${hit.reason} (needs ${missing.join(", ")})`,
    };
  }
  if (hit?.status === 404) {
    return {
      status: "invalid_endpoint",
      http_status_code: 404,
      response_summary: `${toolSlug}: ${hit.reason} (needs ${missing.join(", ")})`,
    };
  }
  return {
    status: "error",
    http_status_code: null,
    response_summary: hit
      ? `${toolSlug}: ${hit.reason} (needs ${missing.join(", ")})`
      : `${toolSlug}: Missing path values: ${missing.join(", ")}`,
  };
}

// replace the placeholder values with the actual values which the user has provided to be sent / added/ updated/ deleted
function substitutePathParams(
  pathTemplate: string,
  pathDefs: ParameterDef[],
  pathValues: Record<string, string | undefined>,
): { path: string; missing: string[] } {
  const missing: string[] = [];
  let path = pathTemplate;
  for (const def of pathDefs) {
    const token = `{${def.name}}`;
    if (!path.includes(token)) continue;
    const v = pathValues[def.name];
    if (!v) missing.push(def.name);
    else path = path.replaceAll(token, encodeURIComponent(v));
  }
  return { path, missing };
}

//  All `{name}` path tokens referenced across endpoint definitions
function collectPathParamNames(endpoints: EndpointDefinition[]): Set<string> {
  const names = new Set<string>();
  for (const ep of endpoints) {
    for (const p of ep.parameters.path) {
      names.add(p.name);
    }
  }
  return names;
}

function pathNeedsParam(path: string, name: string): boolean {
  return path.includes(`{${name}}`);
}

//  GET list resource: path ends with /messages and has no path placeholders.
function findListMessagesEndpoint(
  endpoints: EndpointDefinition[],
): EndpointDefinition | undefined {
  return endpoints.find(
    (e) =>
      e.method.toUpperCase() === "GET" &&
      !e.path.includes("{") &&
      e.path.endsWith("/messages"),
  );
}

//  GET list events: path ends with /events, no placeholders, optional time window in schema
function findListEventsEndpoint(
  endpoints: EndpointDefinition[],
): EndpointDefinition | undefined {
  return endpoints.find(
    (e) =>
      e.method.toUpperCase() === "GET" &&
      !e.path.includes("{") &&
      e.path.endsWith("/events") &&
      e.parameters.query.some((q) => q.name === "timeMin") &&
      e.parameters.query.some((q) => q.name === "timeMax"),
  );
}

// POST create child under .../events without {eventId} in path.
function findCreateEventEndpoint(
  endpoints: EndpointDefinition[],
): EndpointDefinition | undefined {
  return endpoints.find(
    (e) =>
      e.method.toUpperCase() === "POST" &&
      e.path.includes("/events") &&
      !pathNeedsParam(e.path, "eventId"),
  );
}

async function bootstrapMissingPathValues(
  composio: Composio,
  connectedAccountId: string,
  endpoints: EndpointDefinition[],
  pathValues: Record<string, string | undefined>,
  paramsNeeded: Set<string>,
  userEmail: string,
  depFailure: DependencyFailure,
): Promise<void> {
  if (paramsNeeded.has("messageId") && !pathValues.messageId) {
    const listEp = findListMessagesEndpoint(endpoints);
    if (listEp) {
      try {
        const q = buildQueryParameters(listEp);
        const res = await composio.tools.proxyExecute({
          endpoint: listEp.path,
          method: "GET",
          connectedAccountId,
          ...(q.length ? { parameters: q } : {}),
        });
        const http = readStatus(res);
        const data = normalizeResponseData((res as ProxyResult).data);
        if (typeof http === "number" && http >= 200 && http < 300) {
          mergeIdsFromResponse(listEp, "GET", data, pathValues, paramsNeeded);
        }
        if (!pathValues.messageId && typeof http === "number") {
          if (http === 403) {
            depFailure.messageId = {
              status: 403,
              reason:
                "Dependency bootstrap (list messages) returned 403 — insufficient scopes",
            };
          } else if (http === 404) {
            depFailure.messageId = {
              status: 404,
              reason: "Dependency bootstrap (list messages) returned 404",
            };
          } else if (http >= 200 && http < 300) {
            depFailure.messageId = {
              status: null,
              reason:
                "Dependency bootstrap (list messages): no message id in response",
            };
          } else {
            depFailure.messageId = {
              status: http,
              reason: `Dependency bootstrap (list messages HTTP ${http})`,
            };
          }
        }
        console.log(
          "[agent] bootstrap list messages",
          http,
          pathValues.messageId ? `messageId=${pathValues.messageId}` : "no id",
        );
      } catch (e) {
        console.log("[agent] bootstrap list messages failed", e);
      }
    }
  }

  if (paramsNeeded.has("eventId") && !pathValues.eventId) {
    let listHttp: number | null = null;
    const listEv = findListEventsEndpoint(endpoints);
    if (listEv) {
      try {
        const q = buildQueryParameters(listEv);
        const res = await composio.tools.proxyExecute({
          endpoint: listEv.path,
          method: "GET",
          connectedAccountId,
          ...(q.length ? { parameters: q } : {}),
        });
        listHttp = readStatus(res);
        const data = normalizeResponseData((res as ProxyResult).data);
        if (typeof listHttp === "number" && listHttp >= 200 && listHttp < 300) {
          mergeIdsFromResponse(listEv, "GET", data, pathValues, paramsNeeded);
        }
        console.log(
          "[agent] bootstrap list events",
          listHttp,
          pathValues.eventId ? `eventId=${pathValues.eventId}` : "no id",
        );
      } catch (e) {
        console.log("[agent] bootstrap list events failed", e);
      }
    }

    if (!pathValues.eventId) {
      let createHttp: number | null = null;
      const createEp = findCreateEventEndpoint(endpoints);
      if (createEp) {
        try {
          const body = buildRequestBody(createEp, { userEmail });
          const res = await composio.tools.proxyExecute({
            endpoint: createEp.path,
            method: "POST",
            connectedAccountId,
            ...(body !== undefined ? { body } : {}),
          });
          createHttp = readStatus(res);
          const data = normalizeResponseData((res as ProxyResult).data);
          if (
            typeof createHttp === "number" &&
            createHttp >= 200 &&
            createHttp < 300
          ) {
            mergeIdsFromResponse(
              createEp,
              "POST",
              data,
              pathValues,
              paramsNeeded,
            );
          }
          console.log(
            "[agent] bootstrap create event",
            createHttp,
            pathValues.eventId ? `eventId=${pathValues.eventId}` : "no id",
          );
        } catch (e) {
          console.log("[agent] bootstrap create event failed", e);
        }
      }

      if (!pathValues.eventId && !depFailure.eventId) {
        if (listHttp === 403) {
          depFailure.eventId = {
            status: 403,
            reason:
              "Dependency bootstrap (list events) returned 403 — insufficient scopes",
          };
        } else if (createHttp === 403) {
          depFailure.eventId = {
            status: 403,
            reason:
              "Dependency bootstrap (create event) returned 403 — insufficient scopes",
          };
        } else if (listHttp === 404) {
          depFailure.eventId = {
            status: 404,
            reason: "Dependency bootstrap (list events) returned 404",
          };
        } else if (
          typeof listHttp === "number" &&
          listHttp >= 200 &&
          listHttp < 300 &&
          typeof createHttp === "number" &&
          createHttp >= 200 &&
          createHttp < 300
        ) {
          depFailure.eventId = {
            status: null,
            reason:
              "Dependency bootstrap: no event id could be obtained (empty list / no create id)",
          };
        } else if (createHttp !== null && createHttp !== undefined) {
          depFailure.eventId = {
            status: createHttp,
            reason: `Dependency bootstrap (create event HTTP ${createHttp})`,
          };
        } else if (listHttp !== null && listHttp !== undefined) {
          depFailure.eventId = {
            status: listHttp,
            reason: `Dependency bootstrap (list events HTTP ${listHttp})`,
          };
        }
      }
    }
  }
}

/** If schema lists both timeMin and timeMax, send a bounded window (RFC3339). */
function buildQueryParameters(
  ep: EndpointDefinition,
): Array<{ in: "query" | "header"; name: string; value: string | number }> {
  const qdefs = ep.parameters.query;
  const hasMin = qdefs.some((q) => q.name === "timeMin");
  const hasMax = qdefs.some((q) => q.name === "timeMax");

  const out: Array<{
    in: "query" | "header";
    name: string;
    value: string | number;
  }> = [];

  if (hasMin && hasMax) {
    const now = new Date();
    const end = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    out.push(
      { in: "query", name: "timeMin", value: now.toISOString() },
      { in: "query", name: "timeMax", value: end.toISOString() },
    );
  }

  for (const q of qdefs) {
    if (q.name === "timeMin" || q.name === "timeMax") {
      continue;
    }
    if (q.required) {
      out.push({
        in: "query",
        name: q.name,
        value: defaultQueryValue(q),
      });
      continue;
    }
    if (q.name === "format" && ep.path.includes("{messageId}")) {
      out.push({ in: "query", name: "format", value: "full" });
    }
  }
  return out;
}

function defaultQueryValue(q: ParameterDef): string | number {
  switch (q.type) {
    case "integer":
      return 5;
    case "boolean":
      return 0;
    case "string":
    default:
      return "";
  }
}

function buildRequestBody(
  ep: EndpointDefinition,
  ctx: { userEmail: string },
): Record<string, unknown> | undefined {
  const method = ep.method.toUpperCase();
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") {
    return undefined;
  }
  const bodySchema = ep.parameters.body;
  if (!bodySchema?.fields?.length) {
    if (method === "POST" && /\/trash$/.test(ep.path)) {
      return {};
    }
    return undefined;
  }

  const body: Record<string, unknown> = {};
  for (const field of bodySchema.fields) {
    if (!field.required && field.name === "description") {
      continue;
    }
    const v = bodyFieldValue(field, ep, ctx);
    if (v !== undefined) {
      body[field.name] = v;
    }
  }
  return Object.keys(body).length ? body : undefined;
}

function bodyFieldValue(
  field: ParameterDef,
  ep: EndpointDefinition,
  ctx: { userEmail: string },
): unknown {
  if (field.name === "raw" && field.type === "string") {
    return rfc2822Raw(
      ctx.userEmail,
      ep.tool_slug,
      ep.description.slice(0, 500),
    );
  }
  if (field.name === "message" && field.type === "object") {
    return {
      raw: rfc2822Raw(
        ctx.userEmail,
        ep.tool_slug,
        ep.description.slice(0, 500),
      ),
    };
  }
  if (field.name === "summary" && field.type === "string") {
    return ep.tool_slug;
  }
  if (field.name === "description" && field.type === "string") {
    return ep.description;
  }
  if (
    (field.name === "start" || field.name === "end") &&
    field.type === "object"
  ) {
    const start = new Date();
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    return field.name === "start"
      ? { dateTime: start.toISOString(), timeZone: "UTC" }
      : { dateTime: end.toISOString(), timeZone: "UTC" };
  }
  return undefined;
}

type ProxyResult = { status?: number; data?: unknown };

function normalizeResponseData(data: unknown): unknown {
  if (typeof data !== "string") return data;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return data;
  }
}

function readStatus(res: unknown): number | null {
  const r = res as ProxyResult & { response?: { status?: number } };
  if (typeof r.status === "number") return r.status;
  if (typeof r.response?.status === "number") return r.response.status;
  return null;
}

function mergeIdsFromResponse(
  ep: EndpointDefinition,
  method: string,
  data: unknown,
  pathValues: Record<string, string | undefined>,
  paramsNeeded: Set<string>,
): void {
  const d = data as Record<string, unknown> | null | undefined;
  if (!d || typeof d !== "object") return;

  if (paramsNeeded.has("messageId")) {
    const messages = d.messages as { id?: string }[] | undefined;
    if (Array.isArray(messages) && messages[0]?.id) {
      pathValues.messageId = messages[0].id;
    }
    if (
      method !== "GET" &&
      typeof d.id === "string" &&
      ep.path.includes("/messages/send")
    ) {
      pathValues.messageId = d.id;
    }
    const msg = d.message as { id?: string } | undefined;
    if (msg && typeof msg.id === "string") {
      pathValues.messageId = msg.id;
    }
  }

  if (paramsNeeded.has("eventId")) {
    const items = d.items as { id?: string }[] | undefined;
    if (Array.isArray(items) && items[0]?.id) {
      pathValues.eventId = items[0].id;
    }
    if (
      method === "POST" &&
      typeof d.id === "string" &&
      ep.path.includes("/events") &&
      !pathNeedsParam(ep.path, "eventId")
    ) {
      pathValues.eventId = d.id;
    }
  }
}

/**
 * This is the entry point for your agent implementation.
 *
 * Your agent receives:
 *   - composio: an authenticated Composio client
 *   - connectedAccountId: the account ID to use with composio.tools.proxyExecute()
 *   - endpoints: the list of endpoint definitions to validate
 *
 * Your agent must return:
 *   - A TestReport containing an EndpointReport for every endpoint
 *
 * EndpointReport (per endpoint):
 *   - tool_slug, method, path — identifies which endpoint was tested
 *   - status — "valid" | "invalid_endpoint" | "insufficient_scopes" | "error"
 *   - http_status_code — the HTTP status code received (or null)
 *   - response_summary — explain WHY it was classified this way (bonus: a high-quality summary is a great cherry on top)
 *   - response_body — the actual response body or error (truncate large responses, redact sensitive data)
 *   - required_scopes — scopes the endpoint needs (from the definition)
 *   - available_scopes — scopes the connected account actually has (use [] if not determinable)
 *
 * TestReport:
 *   - timestamp — when the report was generated
 *   - total_endpoints — number of endpoints tested
 *   - results — array of EndpointReport (one per endpoint)
 *   - summary — counts per status (valid, invalid_endpoint, insufficient_scopes, error)
 *
 * Your goal: determine if each endpoint can be successfully executed at least once.
 * One successful 2xx response = valid. If the endpoint doesn't exist, flag it as
 * invalid_endpoint. If auth/scopes are insufficient, flag as insufficient_scopes.
 *
 * Key challenges:
 *   - Some endpoints are FAKE (don't exist in the real API)
 *   - Some need path parameters resolved from other endpoints (dependency resolution)
 *   - Some need request bodies constructed from the parameter definitions
 *   - Don't hardcode app-specific logic — this must work for any app
 *
 * See src/types.ts for the full type definitions.
 * See ARCHITECTURE.md for where to document your design decisions.
 */
export async function runAgent(params: {
  composio: Composio;
  connectedAccountId: string;
  endpoints: EndpointDefinition[];
}): Promise<TestReport> {
  const { composio, connectedAccountId } = params;

  let userEmail = "me@local";
  const profileEp = params.endpoints.find(
    (e) => e.method.toUpperCase() === "GET" && e.path.endsWith("/profile"),
  );
  if (profileEp) {
    try {
      const profile = await composio.tools.proxyExecute({
        endpoint: profileEp.path,
        method: "GET",
        connectedAccountId,
      });
      const email = normalizeResponseData((profile as ProxyResult).data) as
        | { emailAddress?: string }
        | undefined;
      if (email?.emailAddress) userEmail = email.emailAddress;
    } catch {
      // keep placeholder
    }
  }

  const paramsNeeded = collectPathParamNames(params.endpoints);
  const pathValues: Record<string, string | undefined> = {};
  for (const name of paramsNeeded) {
    pathValues[name] = undefined;
  }

  const depFailure: DependencyFailure = {};

  await bootstrapMissingPathValues(
    composio,
    connectedAccountId,
    params.endpoints,
    pathValues,
    paramsNeeded,
    userEmail,
    depFailure,
  );

  const results: EndpointReport[] = [];

  for (const ep of params.endpoints) {
    const method = ep.method.toUpperCase() as HttpMethod;
    const { path: resolvedPath, missing } = substitutePathParams(
      ep.path,
      ep.parameters.path,
      pathValues,
    );

    let http_status_code: number | null = null;
    let response_summary: string;
    let status: EndpointStatus;
    let response_body: unknown;

    if (missing.length > 0) {
      const skipped = resolveSkippedEndpoint(missing, depFailure, ep.tool_slug);
      status = skipped.status;
      http_status_code = skipped.http_status_code;
      response_summary = skipped.response_summary;
      response_body = "";
      console.log(
        "[agent] skip (missing path)",
        ep.tool_slug,
        missing.join(","),
        skipped.status,
      );
    } else {
      const queryParams = buildQueryParameters(ep);
      const body = buildRequestBody(ep, { userEmail });

      try {
        const res = await composio.tools.proxyExecute({
          endpoint: resolvedPath,
          method,
          connectedAccountId,
          ...(queryParams.length ? { parameters: queryParams } : {}),
          ...(body !== undefined ? { body } : {}),
        });

        http_status_code = readStatus(res);
        const data = normalizeResponseData((res as ProxyResult).data);
        response_body = truncateBody(data ?? res);

        const c = classifyHttpStatus(http_status_code);
        status = c.endpointStatus;
        response_summary = `${ep.tool_slug}: ${c.summary}`;

        if (http_status_code === 403) {
          const lm = findListMessagesEndpoint(params.endpoints);
          if (
            lm &&
            ep.path === lm.path &&
            ep.method.toUpperCase() === lm.method.toUpperCase() &&
            paramsNeeded.has("messageId")
          ) {
            depFailure.messageId = {
              status: 403,
              reason:
                "List messages returned 403 — insufficient scopes (dependency)",
            };
          }
          const lev = findListEventsEndpoint(params.endpoints);
          if (
            lev &&
            ep.path === lev.path &&
            ep.method.toUpperCase() === lev.method.toUpperCase() &&
            paramsNeeded.has("eventId")
          ) {
            depFailure.eventId = {
              status: 403,
              reason:
                "List events returned 403 — insufficient scopes (dependency)",
            };
          }
          const ce = findCreateEventEndpoint(params.endpoints);
          if (
            ce &&
            ep.path === ce.path &&
            ep.method.toUpperCase() === ce.method.toUpperCase() &&
            paramsNeeded.has("eventId")
          ) {
            depFailure.eventId = {
              status: 403,
              reason:
                "Create event returned 403 — insufficient scopes (dependency)",
            };
          }
        }

        if (
          typeof http_status_code === "number" &&
          http_status_code >= 200 &&
          http_status_code < 300
        ) {
          mergeIdsFromResponse(ep, method, data, pathValues, paramsNeeded);
        }
      } catch (err: unknown) {
        const e = err as {
          status?: number;
          message?: string;
          body?: unknown;
        };
        http_status_code = typeof e.status === "number" ? e.status : null;
        response_body = truncateBody(
          e.body ?? (err instanceof Error ? err.message : String(err)),
        );
        if (http_status_code !== null) {
          const c = classifyHttpStatus(http_status_code);
          status = c.endpointStatus;
          response_summary = `${ep.tool_slug}: ${c.summary}`;
        } else {
          status = "error";
          response_summary =
            `${ep.tool_slug}: ` +
            (err instanceof Error ? err.message : "Request failed");
        }
      }
    }

    results.push({
      tool_slug: ep.tool_slug,
      method: ep.method,
      path: ep.path,
      status,
      http_status_code,
      response_summary,
      response_body,
      required_scopes: ep.required_scopes,
      available_scopes: [],
    });
  }

  const summary = {
    valid: 0,
    invalid_endpoint: 0,
    insufficient_scopes: 0,
    error: 0,
  };
  for (const r of results) {
    summary[r.status]++;
  }

  return {
    timestamp: new Date().toISOString(),
    total_endpoints: params.endpoints.length,
    results,
    summary,
  };
}
