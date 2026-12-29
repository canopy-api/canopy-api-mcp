import type { ToolExtraArguments } from "xmcp";
import { getWorkerEnv } from "./worker-env";

export type AuthMode = "api_key" | "oauth";
export type LogLevel = "log" | "warn" | "error";

export interface RequestContext {
  authMode?: AuthMode;
  ip?: string;
  userAgent?: string;
  mcpMethod?: string;
  tool?: string;
  requestId: string;
}

const JWT_PATTERN =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g;

const SKIP_REDACT_KEYS = new Set(["apiKeyLast4"]);

/**
 * Read a trimmed Worker secret from the stashed env. Whitespace-only values
 * are treated as unset.
 */
export function readEnvSecret(name: string): string | undefined {
  const value = getWorkerEnv()[name];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Derive a per-request correlation ID from Cloudflare's `cf-ray` header,
 * falling back to a fresh UUID when absent (e.g. local dev or tests).
 */
export function resolveRequestId(headers: Headers): string {
  const cfRay = headers.get("cf-ray")?.trim();
  return cfRay || crypto.randomUUID();
}

/**
 * Return the last 4 characters of an API key for log correlation without
 * exposing the full key. Returns undefined for keys of 4 characters or fewer
 * so a short key is never logged in full.
 */
export function getApiKeyLast4(apiKey: string): string | undefined {
  return apiKey.length > 4 ? apiKey.slice(-4) : undefined;
}

function expandSecretCandidates(
  secrets: ReadonlyArray<string | undefined>,
): string[] {
  const candidates = new Set<string>();
  for (const secret of secrets) {
    if (!secret || !secret.trim()) continue;
    candidates.add(secret);
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded && encoded !== secret) candidates.add(encoded);
    } catch {
      // Ignore malformed surrogate sequences.
    }
  }
  return [...candidates].sort((a, b) => b.length - a.length);
}

/**
 * Strip only the given literal secret values (raw and URL-encoded) from text,
 * without touching JWT patterns or normal response text.
 */
export function redactLiteralSecrets(
  text: string,
  secrets: ReadonlyArray<string | undefined>,
): string {
  if (!text) return text;
  let redacted = text;
  for (const candidate of expandSecretCandidates(secrets)) {
    redacted = redacted.replaceAll(candidate, "[REDACTED]");
  }
  return redacted;
}

/**
 * Strip sensitive values (the request's API key, Worker secrets, and any
 * JWT-shaped tokens) from text before writing it to logs.
 */
export function redactSecrets(
  text: string,
  secrets: ReadonlyArray<string | undefined>,
): string {
  if (!text) return text;
  return redactLiteralSecrets(text, secrets).replace(JWT_PATTERN, "[REDACTED]");
}

function redactValue(
  value: unknown,
  secrets: ReadonlyArray<string | undefined>,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return redactSecrets(value, secrets);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    return value.map((item) => redactValue(item, secrets, seen));
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      out[key] = SKIP_REDACT_KEYS.has(key)
        ? entry
        : redactValue(entry, secrets, seen);
    }
    return out;
  }
  return value;
}

/**
 * Emit one structured JSON log line with every string value redacted against
 * the given request secrets, configured Worker secrets, and JWT patterns.
 */
export function logStructured(
  level: LogLevel,
  fields: Record<string, unknown>,
  extraSecrets: ReadonlyArray<string | undefined> = [],
): void {
  const allSecrets = [
    ...extraSecrets,
    readEnvSecret("CANOPY_INTERNAL_SECRET"),
    readEnvSecret("SUPABASE_SERVICE_ROLE_KEY"),
  ];
  const sanitized = redactValue(fields, allSecrets, new WeakSet());
  console[level](JSON.stringify(sanitized));
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Read the per-request logging/tracing context populated by `src/middleware.ts`
 * on `authInfo.extra`. Optionally overrides `tool` with the executing tool's
 * name (so batched JSON-RPC `tools/call` requests always log the right tool).
 */
export function getRequestContext(
  extra: ToolExtraArguments,
  tool?: string,
): RequestContext | undefined {
  const raw = extra.authInfo?.extra;
  if (!raw || typeof raw !== "object") {
    return tool
      ? { mcpMethod: "tools/call", tool, requestId: crypto.randomUUID() }
      : undefined;
  }

  const authMode =
    raw["authMode"] === "api_key" || raw["authMode"] === "oauth"
      ? raw["authMode"]
      : undefined;
  const resolvedTool = tool ?? asNonEmptyString(raw["tool"]);
  const mcpMethod =
    asNonEmptyString(raw["mcpMethod"]) ??
    (resolvedTool ? "tools/call" : undefined);

  return {
    authMode,
    ip: asNonEmptyString(raw["ip"]),
    userAgent: asNonEmptyString(raw["userAgent"]),
    mcpMethod,
    tool: resolvedTool,
    requestId: asNonEmptyString(raw["requestId"]) ?? crypto.randomUUID(),
  };
}
