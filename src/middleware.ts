import { type WebMiddleware } from "xmcp";
import { wwwAuthenticate } from "./lib/oauth-metadata";
import {
  getApiKeyLast4,
  logStructured,
  resolveRequestId,
  type AuthMode,
} from "./lib/request-context";
import {
  looksLikeJwt,
  resolveApiKeyForUser,
  verifySupabaseJwt,
} from "./lib/supabase-auth";

type Credential = {
  value: string;
  /** Which header carried it — only bearer credentials can be OAuth JWTs. */
  source: "bearer" | "api-key-header";
};

function extractCredential(headers: Headers): Credential | null {
  for (const name of ["CANOPY-API-KEY", "API-KEY", "X-API-KEY"]) {
    const value = headers.get(name);
    if (value) return { value, source: "api-key-header" };
  }

  const auth = headers.get("Authorization");
  if (auth?.startsWith("Bearer ")) {
    return { value: auth.slice(7), source: "bearer" };
  }

  return null;
}

function jsonRpcError(
  status: number,
  code: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
    {
      status,
      headers: { "Content-Type": "application/json", ...extraHeaders },
    },
  );
}

function unauthorized(
  requestUrl: string,
  message: string,
  error?: "invalid_token",
): Response {
  return jsonRpcError(401, -32001, message, {
    "WWW-Authenticate": wwwAuthenticate(requestUrl, error),
  });
}

type JsonRpcLike = {
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown } | null;
};

interface ParsedMcpRequest {
  mcpMethod?: string;
  tool?: string;
  toolCalls: Array<{ tool?: string; args?: unknown }>;
}

/**
 * Inspect the MCP request headers and (for POST) a cloned JSON body to extract
 * the MCP method, tool name, and any `tools/call` entries for structured logs.
 * Never reads or logs credentials or cookies.
 */
async function inspectMcpRequest(request: Request): Promise<ParsedMcpRequest> {
  const headerMethod = request.headers.get("mcp-method")?.trim() || undefined;
  const headerName = request.headers.get("mcp-name")?.trim() || undefined;
  const toolCalls: Array<{ tool?: string; args?: unknown }> = [];

  if (request.method !== "POST") {
    return {
      mcpMethod: headerMethod,
      tool: headerMethod === "tools/call" ? headerName : undefined,
      toolCalls,
    };
  }

  let firstMethod: string | undefined;
  let firstToolCallTool: string | undefined;
  let hasToolCall = false;

  try {
    const body: unknown = await request.clone().json();
    for (const message of Array.isArray(body) ? body : [body]) {
      if (!message || typeof message !== "object") continue;
      const msg = message as JsonRpcLike;
      if (typeof msg.method === "string") {
        firstMethod ??= msg.method;
        if (msg.method === "tools/call") {
          const toolName =
            typeof msg.params?.name === "string" ? msg.params.name : undefined;
          if (!hasToolCall) {
            hasToolCall = true;
            firstToolCallTool = toolName;
          }
          toolCalls.push({ tool: toolName, args: msg.params?.arguments });
        }
      }
    }
  } catch {
    // Not JSON (or empty); fall back to headers if present.
  }

  const mcpMethod = hasToolCall ? "tools/call" : (firstMethod ?? headerMethod);
  const tool =
    mcpMethod === "tools/call" ? (firstToolCallTool ?? headerName) : undefined;

  return { mcpMethod, tool, toolCalls };
}

const middleware: WebMiddleware = async (request, context) => {
  const started = Date.now();
  const requestId = resolveRequestId(request.headers);
  const userAgent = request.headers.get("User-Agent") || undefined;
  const ip = request.headers.get("CF-Connecting-IP")?.trim() || undefined;
  const credential = extractCredential(request.headers);

  // Per-request secrets used only for log redaction (never logged).
  const requestSecrets: Array<string | undefined> = [credential?.value];

  const initialMethod = request.headers.get("mcp-method")?.trim() || undefined;
  const requestMeta: {
    mcpMethod?: string;
    tool?: string;
    authMode?: AuthMode;
    apiKeyLast4?: string;
  } = {
    mcpMethod: initialMethod,
    tool:
      initialMethod === "tools/call"
        ? request.headers.get("mcp-name")?.trim() || undefined
        : undefined,
  };

  let cancelLogged = false;
  const logCanceled = () => {
    if (cancelLogged) return;
    cancelLogged = true;
    logStructured(
      "log",
      {
        event: "mcp_request_canceled",
        httpMethod: request.method,
        mcpMethod: requestMeta.mcpMethod,
        tool: requestMeta.tool,
        apiKeyLast4: requestMeta.apiKeyLast4,
        authMode: requestMeta.authMode,
        ip,
        userAgent,
        ms: Date.now() - started,
        requestId,
      },
      requestSecrets,
    );
  };

  if (request.signal?.aborted) {
    logCanceled();
  } else {
    request.signal?.addEventListener("abort", logCanceled, { once: true });
  }

  const reject = (response: Response): Response => {
    request.signal?.removeEventListener("abort", logCanceled);
    return response;
  };

  const parsed = await inspectMcpRequest(request);
  requestMeta.mcpMethod = parsed.mcpMethod;
  requestMeta.tool = parsed.tool;

  if (!credential) {
    return reject(
      unauthorized(
        request.url,
        "Authentication required. Sign in via OAuth, or provide a Canopy API key via CANOPY-API-KEY, API-KEY, X-API-KEY, or Authorization: Bearer <key> header. Sign up for an API key at https://www.canopyapi.co/.",
      ),
    );
  }

  let apiKey = credential.value;
  let authMode: AuthMode = "api_key";

  // A bearer credential shaped like a JWT is a Supabase OAuth access token
  // (Canopy API keys are plain UUIDs and never contain dots). Verify it and
  // map the user to their Canopy API key. A failed verification is a hard
  // 401 — it must never fall through to the API-key path.
  if (credential.source === "bearer" && looksLikeJwt(credential.value)) {
    const verification = await verifySupabaseJwt(credential.value);
    if (!verification.ok) {
      if (verification.reason === "unavailable") {
        // Our JWKS fetch failed, not their token. A 401 here would make
        // clients discard a valid token and re-run the consent flow.
        return reject(
          jsonRpcError(
            503,
            -32603,
            "Unable to verify OAuth access tokens right now. Please try again.",
          ),
        );
      }
      return reject(
        unauthorized(
          request.url,
          "Invalid or expired OAuth access token. Re-authenticate, or provide a Canopy API key header instead.",
          "invalid_token",
        ),
      );
    }
    if (typeof verification.payload.sub !== "string") {
      return reject(
        unauthorized(
          request.url,
          "Invalid or expired OAuth access token. Re-authenticate, or provide a Canopy API key header instead.",
          "invalid_token",
        ),
      );
    }
    const lookup = await resolveApiKeyForUser(verification.payload.sub);
    if (!lookup.ok) {
      if (lookup.reason === "no-api-key") {
        // Authentication succeeded; the account just isn't provisioned. 403
        // without a WWW-Authenticate challenge, so clients surface the
        // message instead of looping through a fresh (equally keyless)
        // OAuth consent flow.
        return reject(
          jsonRpcError(
            403,
            -32001,
            "Your account has no Canopy API key yet. Finish signing up at https://www.canopyapi.co/.",
          ),
        );
      }
      return reject(
        jsonRpcError(
          500,
          -32603,
          "Failed to resolve your API key. Please try again.",
        ),
      );
    }
    apiKey = lookup.apiKey;
    authMode = "oauth";
    requestSecrets.push(apiKey);
  }

  const apiKeyLast4 = getApiKeyLast4(apiKey);
  requestMeta.authMode = authMode;
  requestMeta.apiKeyLast4 = apiKeyLast4;

  for (const call of parsed.toolCalls) {
    logStructured(
      "log",
      {
        event: "tool_call",
        tool: call.tool,
        args: call.args,
        apiKeyLast4,
        authMode,
        ip,
        userAgent,
        requestId,
      },
      requestSecrets,
    );
  }

  context.setAuth({
    token: apiKey,
    clientId: "canopy-api-mcp",
    scopes: [],
    extra: {
      authMode,
      ip,
      userAgent,
      mcpMethod: requestMeta.mcpMethod,
      tool: requestMeta.tool,
      requestId,
    },
  });
};

export default middleware;
