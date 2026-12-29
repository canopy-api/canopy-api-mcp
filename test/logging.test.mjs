// Tests for structured Canopy API logging, internal header forwarding,
// cancellation logging, per-request concurrency isolation, and secret redaction.
// Unit tests bundle src/*.ts directly with esbuild; end-to-end worker tests run
// the built worker-entry.ts + worker.js inside Miniflare with outboundService
// and capture real Worker stdout/stderr logs.
import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { Miniflare, Response as MfResponse, convertV4MiniflareOptions } from "miniflare";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPABASE_ISSUER = "https://tboibfpbpdexvgroofuz.supabase.co/auth/v1";
const JWKS_URL = `${SUPABASE_ISSUER}/.well-known/jwks.json`;
const SUPABASE_USERS_URL = "https://tboibfpbpdexvgroofuz.supabase.co/rest/v1/users";

const wranglerConfig = JSON.parse(
  readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
);

let apiClientMod;
let middlewareMod;
let requestContextMod;
let bundledWorkerEntry;

async function importTs(relPath) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(`../${relPath}`, import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    write: false,
  });
  const encoded = Buffer.from(result.outputFiles[0].text, "utf8").toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

before(async () => {
  [apiClientMod, middlewareMod, requestContextMod] = await Promise.all([
    importTs("src/api-client.ts"),
    importTs("src/middleware.ts"),
    importTs("src/lib/request-context.ts"),
  ]);

  const workerBuild = await build({
    entryPoints: [fileURLToPath(new URL("../worker-entry.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    target: "es2022",
    external: ["node:*", "async_hooks"],
    write: false,
  });
  bundledWorkerEntry = workerBuild.outputFiles[0].text;
});

function captureConsole() {
  const entries = [];
  const orig = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  for (const level of ["log", "warn", "error"]) {
    console[level] = (...args) => {
      entries.push({ level, args, text: args.map(String).join(" ") });
    };
  }
  return {
    entries,
    jsonEvents(eventName) {
      return entries
        .map((entry) => {
          try {
            return { level: entry.level, data: JSON.parse(entry.text), raw: entry.text };
          } catch {
            return null;
          }
        })
        .filter((item) => item && (!eventName || item.data?.event === eventName));
    },
    restore() {
      console.log = orig.log;
      console.warn = orig.warn;
      console.error = orig.error;
    },
  };
}

function setWorkerEnv(env) {
  const prev = globalThis.__CANOPY_WORKER_ENV;
  globalThis.__CANOPY_WORKER_ENV = env;
  return () => {
    if (prev === undefined) delete globalThis.__CANOPY_WORKER_ENV;
    else globalThis.__CANOPY_WORKER_ENV = prev;
  };
}

function stubFetch(handler) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = origFetch;
  };
}

async function parseRpc(res) {
  const text = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6));
    assert.ok(data.length > 0, `no SSE data lines in: ${text.slice(0, 200)}`);
    return JSON.parse(data[data.length - 1]);
  }
  return JSON.parse(text);
}

function parseJsonLogLines(rawLines, eventName) {
  const parsed = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (!eventName || obj?.event === eventName) parsed.push(obj);
    } catch {
      // Non-JSON line
    }
  }
  return parsed;
}

describe("CanopyApiClient logging, headers, and redaction", { concurrency: 1 }, () => {
  test("logs caller fields and routes 2xx -> console.log, 4xx -> console.warn, 5xx & fetch errors -> console.error", async () => {
    const apiKey = "123e4567-e89b-12d3-a456-426614179876";
    const context = {
      authMode: "api_key",
      ip: "203.0.113.42",
      userAgent: "Claude/1.0",
      mcpMethod: "tools/call",
      tool: "get_amazon_product",
      requestId: "8a1b2c3d4e5f-SJC",
    };

    const logs = captureConsole();
    const restoreEnv = setWorkerEnv({});
    let mode = "200";
    const restoreFetch = stubFetch(async () => {
      if (mode === "200") {
        return new Response(
          JSON.stringify({ data: { amazonProduct: { asin: "B01HY0JA3G", title: "Widget" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (mode === "404") {
        return new Response("product not found", { status: 404, statusText: "Not Found" });
      }
      if (mode === "502") {
        return new Response("upstream bad gateway", { status: 502, statusText: "Bad Gateway" });
      }
      throw new TypeError("network reset by peer");
    });

    try {
      const client = apiClientMod.createApiClient(apiKey, context);

      mode = "200";
      await client.getAmazonProduct({ asin: "B01HY0JA3G" });

      mode = "404";
      await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }), /404 Not Found/);

      mode = "502";
      await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }), /502 Bad Gateway/);

      mode = "throw";
      await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }), /network reset/);

      const events = logs.jsonEvents("canopy_api");
      assert.equal(events.length, 4);

      const expectedCommon = {
        path: "/api/amazon/product",
        apiKeyLast4: "9876",
        authMode: "api_key",
        ip: "203.0.113.42",
        userAgent: "Claude/1.0",
        mcpMethod: "tools/call",
        tool: "get_amazon_product",
        requestId: "8a1b2c3d4e5f-SJC",
      };

      assert.equal(events[0].level, "log");
      assert.equal(events[0].data.status, 200);
      for (const [k, v] of Object.entries(expectedCommon)) assert.equal(events[0].data[k], v);

      assert.equal(events[1].level, "warn");
      assert.equal(events[1].data.status, 404);
      assert.equal(events[1].data.body, "product not found");
      for (const [k, v] of Object.entries(expectedCommon)) assert.equal(events[1].data[k], v);

      assert.equal(events[2].level, "error");
      assert.equal(events[2].data.status, 502);
      assert.equal(events[2].data.body, "upstream bad gateway");
      for (const [k, v] of Object.entries(expectedCommon)) assert.equal(events[2].data[k], v);

      assert.equal(events[3].level, "error");
      assert.equal(events[3].data.status, undefined);
      assert.match(events[3].data.error, /network reset by peer/);
      for (const [k, v] of Object.entries(expectedCommon)) assert.equal(events[3].data[k], v);

      for (const ev of events) {
        assert.equal(typeof ev.data.ms, "number");
        assert.ok(!ev.raw.includes(apiKey), "full API key leaked into log line");
      }
    } finally {
      restoreFetch();
      restoreEnv();
      logs.restore();
    }
  });

  test("forwards internal headers only when CANOPY_INTERNAL_SECRET is non-empty after trimming", async () => {
    const apiKey = "00000000-0000-0000-0000-00000000abcd";
    const capturedHeaders = [];
    const logs = captureConsole();
    const restoreFetch = stubFetch(async (_url, init) => {
      capturedHeaders.push(new Headers(init.headers));
      return new Response("upstream error with spaces", {
        status: 500,
        statusText: "Internal Server Error",
      });
    });

    try {
      // 1. Secret set (with surrounding whitespace trimmed) + IP present -> all four headers sent
      let restoreEnv = setWorkerEnv({ CANOPY_INTERNAL_SECRET: "  shared-secret-xyz  " });
      try {
        const client = apiClientMod.createApiClient(apiKey, {
          authMode: "oauth",
          ip: "198.51.100.7",
          requestId: "ray-12345",
          mcpMethod: "tools/call",
          tool: "get_amazon_product",
        });
        await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }));
      } finally {
        restoreEnv();
      }

      // 2. Secret set + IP absent -> secret, source, requestId sent; IP omitted
      restoreEnv = setWorkerEnv({ CANOPY_INTERNAL_SECRET: "shared-secret-xyz" });
      try {
        const client = apiClientMod.createApiClient(apiKey, {
          authMode: "api_key",
          requestId: "ray-no-ip",
        });
        await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }));
      } finally {
        restoreEnv();
      }

      // 3. Secret unset -> none of the four headers sent
      restoreEnv = setWorkerEnv({});
      try {
        const client = apiClientMod.createApiClient(apiKey, {
          authMode: "api_key",
          ip: "198.51.100.7",
          requestId: "ray-no-secret",
        });
        await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }));
      } finally {
        restoreEnv();
      }

      // 4. Whitespace-only secret -> treated as unset (no headers sent, spaces not redacted)
      restoreEnv = setWorkerEnv({ CANOPY_INTERNAL_SECRET: "   " });
      try {
        const client = apiClientMod.createApiClient(apiKey, {
          authMode: "api_key",
          ip: "198.51.100.7",
          requestId: "ray-whitespace-secret",
        });
        await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }));
      } finally {
        restoreEnv();
      }

      assert.equal(capturedHeaders.length, 4);

      assert.equal(capturedHeaders[0].get("CANOPY-INTERNAL-SECRET"), "shared-secret-xyz");
      assert.equal(capturedHeaders[0].get("CANOPY-CLIENT-IP"), "198.51.100.7");
      assert.equal(capturedHeaders[0].get("CANOPY-CLIENT-SOURCE"), "mcp");
      assert.equal(capturedHeaders[0].get("CANOPY-REQUEST-ID"), "ray-12345");
      assert.equal(capturedHeaders[0].get("API-KEY"), apiKey);

      assert.equal(capturedHeaders[1].get("CANOPY-INTERNAL-SECRET"), "shared-secret-xyz");
      assert.equal(capturedHeaders[1].get("CANOPY-CLIENT-IP"), null);
      assert.equal(capturedHeaders[1].get("CANOPY-CLIENT-SOURCE"), "mcp");
      assert.equal(capturedHeaders[1].get("CANOPY-REQUEST-ID"), "ray-no-ip");

      for (const idx of [2, 3]) {
        assert.equal(capturedHeaders[idx].get("CANOPY-INTERNAL-SECRET"), null);
        assert.equal(capturedHeaders[idx].get("CANOPY-CLIENT-IP"), null);
        assert.equal(capturedHeaders[idx].get("CANOPY-CLIENT-SOURCE"), null);
        assert.equal(capturedHeaders[idx].get("CANOPY-REQUEST-ID"), null);
        assert.equal(capturedHeaders[idx].get("API-KEY"), apiKey);
      }

      const events = logs.jsonEvents("canopy_api");
      assert.equal(events[3].data.body, "upstream error with spaces");
    } finally {
      restoreFetch();
      logs.restore();
    }
  });

  test("redacts API keys, internal secrets, and JWTs across body, query, userAgent, errors, and strips echoed internal secret from thrown errors", async () => {
    const apiKey = "super-secret-api-key-9f8e7d6c";
    const internalSecret = "canopy-internal-secret-top-secret";
    const serviceRoleKey = "supabase-service-role-secret-value";
    const fakeJwt = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.sig-tail_123-";

    const logs = captureConsole();
    const restoreEnv = setWorkerEnv({
      CANOPY_INTERNAL_SECRET: internalSecret,
      SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey,
    });

    const responses = [
      // 1. Error body echoing raw API key, internal secret, service role key, and JWT
      () =>
        new Response(
          `Key ${apiKey} is invalid (secret=${internalSecret}, role=${serviceRoleKey}, jwt=${fakeJwt})`,
          { status: 401, statusText: "Unauthorized" },
        ),
      // 2. Error body where API key straddles the 500-char slice boundary
      () =>
        new Response(`${"x".repeat(490)}${apiKey} trailing`, {
          status: 500,
          statusText: "Internal Server Error",
        }),
      // 3. 200 GraphQL response with errors echoing the API key, plus key/JWT in query & userAgent
      () =>
        new Response(
          JSON.stringify({ data: null, errors: [{ message: `bad key ${apiKey}` }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      // 4. Fetch error containing URL-encoded API key
      () => {
        throw new Error(`request failed for key=${encodeURIComponent("key with/slash+9999")}`);
      },
    ];
    let idx = 0;
    const restoreFetch = stubFetch(async () => responses[idx++]());

    try {
      const client = apiClientMod.createApiClient(apiKey, {
        authMode: "api_key",
        userAgent: `LeakyAgent/${apiKey} Bearer ${fakeJwt}`,
        requestId: "req-redact",
      });

      // 1. Thrown error keeps upstream API-key message but strips CANOPY_INTERNAL_SECRET
      await assert.rejects(
        () => client.getAmazonProduct({ asin: apiKey, url: fakeJwt }),
        (err) => {
          assert.match(err.message, /401 Unauthorized/);
          assert.ok(err.message.includes(apiKey), "thrown error should keep customer-facing upstream message");
          assert.ok(!err.message.includes(internalSecret), "CANOPY_INTERNAL_SECRET must not leak to client error");
          return true;
        },
      );

      // 2. Straddling 500-char boundary
      await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }), /500/);

      // 3. 200 with GraphQL errors + key in query & userAgent
      await client.getAmazonProduct({ asin: apiKey, gtin: fakeJwt });

      // 4. URL-encoded API key in fetch error
      const slashKey = "key with/slash+9999";
      const client2 = apiClientMod.createApiClient(slashKey, { requestId: "req-redact-2" });
      await assert.rejects(() => client2.getAmazonProduct({ asin: "B01HY0JA3G" }), /request failed/);

      const allRawLogs = logs.entries.map((e) => e.text).join("\n");
      for (const forbidden of [
        apiKey,
        internalSecret,
        serviceRoleKey,
        fakeJwt,
        slashKey,
        encodeURIComponent(slashKey),
      ]) {
        assert.ok(!allRawLogs.includes(forbidden), `sensitive value leaked into logs: ${forbidden}`);
      }

      const events = logs.jsonEvents("canopy_api");
      assert.equal(events.length, 4);
      assert.equal(events[0].data.apiKeyLast4, "7d6c");
      assert.equal(events[0].data.query.asin, "[REDACTED]");
      assert.equal(events[0].data.query.url, "[REDACTED]");
      assert.equal(events[0].data.userAgent, "LeakyAgent/[REDACTED] Bearer [REDACTED]");
      assert.match(events[0].data.body, /\[REDACTED\]/);
      assert.ok(!events[1].data.body.includes(apiKey.slice(0, 12)), "partial API key leaked at 500-char boundary");
      assert.match(events[2].data.errors, /\[REDACTED\]/);
      assert.equal(events[2].data.query.asin, "[REDACTED]");
      assert.equal(events[2].data.query.gtin, "[REDACTED]");
      assert.match(events[3].data.error, /\[REDACTED\]/);
    } finally {
      restoreFetch();
      restoreEnv();
      logs.restore();
    }
  });

  test("short API keys (<= 4 chars) omit apiKeyLast4 so the full key is never logged", () => {
    assert.equal(requestContextMod.getApiKeyLast4("abcd"), undefined);
    assert.equal(requestContextMod.getApiKeyLast4("a"), undefined);
    assert.equal(requestContextMod.getApiKeyLast4("abcde"), "bcde");
  });
});

describe("Middleware request context, requestId, cancellation, and redaction", { concurrency: 1 }, () => {
  test("populates authInfo.extra with cf-ray or UUID requestId and redacts API keys, JWTs, secrets, and cookies from tool_call logs", async () => {
    const apiKey = "123e4567-e89b-12d3-a456-426614174000";
    const fakeJwt = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyLTk5In0.sig_abc-123";
    const cookie = "session=super-secret-cookie-value";
    const logs = captureConsole();

    try {
      // With cf-ray and secrets stuffed into tool args + User-Agent
      const ctx1 = { auth: undefined, setAuth(a) { this.auth = a; } };
      const req1 = new Request("https://mcp.canopyapi.co/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CANOPY-API-KEY": apiKey,
          "CF-Connecting-IP": "198.51.100.10",
          "User-Agent": `Cursor/0.50 ${apiKey}`,
          "cf-ray": "9988776655-IAD",
          Cookie: cookie,
          "CANOPY-INTERNAL-SECRET": "spoofed-secret",
          "CANOPY-CLIENT-IP": "1.2.3.4",
          "CANOPY-CLIENT-SOURCE": "spoofed-source",
          "CANOPY-REQUEST-ID": "spoofed-req-id",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_amazon_product",
            arguments: { asin: apiKey, apiKey, token: fakeJwt },
          },
        }),
      });
      const res1 = await middlewareMod.default(req1, ctx1);
      assert.equal(res1, undefined);
      assert.equal(ctx1.auth.token, apiKey);
      assert.deepEqual(ctx1.auth.extra, {
        authMode: "api_key",
        ip: "198.51.100.10",
        userAgent: `Cursor/0.50 ${apiKey}`,
        mcpMethod: "tools/call",
        tool: "get_amazon_product",
        requestId: "9988776655-IAD",
      });

      const toolCalls = logs.jsonEvents("tool_call");
      assert.equal(toolCalls.length, 1);
      assert.equal(toolCalls[0].data.apiKeyLast4, "4000");
      assert.equal(toolCalls[0].data.authMode, "api_key");
      assert.equal(toolCalls[0].data.ip, "198.51.100.10");
      assert.equal(toolCalls[0].data.requestId, "9988776655-IAD");
      assert.equal(toolCalls[0].data.userAgent, "Cursor/0.50 [REDACTED]");
      assert.deepEqual(toolCalls[0].data.args, {
        asin: "[REDACTED]",
        apiKey: "[REDACTED]",
        token: "[REDACTED]",
      });

      // Without cf-ray -> UUID fallback
      const ctx2 = { auth: undefined, setAuth(a) { this.auth = a; } };
      const req2 = new Request("https://mcp.canopyapi.co/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": apiKey,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        }),
      });
      const res2 = await middlewareMod.default(req2, ctx2);
      assert.equal(res2, undefined);
      assert.match(ctx2.auth.extra.requestId, UUID_RE);
      assert.equal(ctx2.auth.extra.mcpMethod, "tools/list");
      assert.equal(ctx2.auth.extra.tool, undefined);

      const allLogs = logs.entries.map((e) => e.text).join("\n");
      for (const forbidden of [apiKey, fakeJwt, cookie, "spoofed-secret"]) {
        assert.ok(!allLogs.includes(forbidden), `sensitive value leaked in middleware logs: ${forbidden}`);
      }
    } finally {
      logs.restore();
    }
  });

  test("logs one structured mcp_request_canceled line with caller fields when request.signal aborts, and skips after early 401", async () => {
    const apiKey = "test-api-key-5555";
    const logs = captureConsole();
    try {
      // 1. Authenticated request aborted mid-flight
      const ac1 = new AbortController();
      const ctx1 = { auth: undefined, setAuth(a) { this.auth = a; } };
      const req1 = new Request("https://mcp.canopyapi.co/mcp", {
        method: "POST",
        signal: ac1.signal,
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": apiKey,
          "CF-Connecting-IP": "198.51.100.55",
          "User-Agent": `TestClient/2.0 ${apiKey}`,
          "cf-ray": "cancel-ray-1",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "search_amazon_products", arguments: { searchTerm: "headphones" } },
        }),
      });
      await middlewareMod.default(req1, ctx1);
      ac1.abort();

      // 2. Unauthenticated 401 request: aborting after rejection should NOT log canceled
      const ac2 = new AbortController();
      const ctx2 = { auth: undefined, setAuth(a) { this.auth = a; } };
      const req2 = new Request("https://mcp.canopyapi.co/mcp", {
        method: "POST",
        signal: ac2.signal,
        headers: { "Content-Type": "application/json", "cf-ray": "unauth-ray-2" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize" }),
      });
      const res2 = await middlewareMod.default(req2, ctx2);
      assert.equal(res2.status, 401);
      ac2.abort();

      const canceled = logs.jsonEvents("mcp_request_canceled");
      assert.equal(canceled.length, 1);
      assert.equal(canceled[0].data.event, "mcp_request_canceled");
      assert.equal(canceled[0].data.httpMethod, "POST");
      assert.equal(canceled[0].data.mcpMethod, "tools/call");
      assert.equal(canceled[0].data.tool, "search_amazon_products");
      assert.equal(canceled[0].data.apiKeyLast4, "5555");
      assert.equal(canceled[0].data.authMode, "api_key");
      assert.equal(canceled[0].data.ip, "198.51.100.55");
      assert.equal(canceled[0].data.userAgent, "TestClient/2.0 [REDACTED]");
      assert.equal(canceled[0].data.requestId, "cancel-ray-1");
      assert.equal(typeof canceled[0].data.ms, "number");
      assert.ok(!canceled[0].raw.includes(apiKey), "API key leaked in cancel log");
    } finally {
      logs.restore();
    }
  });
});

describe("End-to-end built Worker logs, header forwarding, OAuth, cancellation, and concurrency", { concurrency: 1 }, () => {
  test("wrangler.jsonc enables enable_request_signal", () => {
    assert.ok(
      Array.isArray(wranglerConfig.compatibility_flags) &&
        wranglerConfig.compatibility_flags.includes("enable_request_signal"),
      "wrangler.jsonc must include enable_request_signal in compatibility_flags",
    );
  });

  function createWorker({ bindings = {}, outboundService, extraWorkers = [] }) {
    const rawLogs = [];

    const mf = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        handleStructuredLogs(log) {
          rawLogs.push(log);
        },
        workers: [
          {
            name: "canopy-mcp",
            modules: true,
            script: bundledWorkerEntry,
            compatibilityDate: wranglerConfig.compatibility_date,
            compatibilityFlags: wranglerConfig.compatibility_flags,
            bindings,
            outboundService,
          },
          ...extraWorkers,
        ],
      }),
    );

    return {
      mf,
      async readLogs(eventName) {
        await new Promise((r) => setTimeout(r, 40));
        return parseJsonLogLines(
          rawLogs.map((l) => l.message),
          eventName,
        );
      },
      rawText() {
        return rawLogs.map((l) => l.message).join("\n");
      },
    };
  }

  function toolCall(mf, { name, arguments: args }, headers = {}) {
    return mf.dispatchFetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
  }

  test("forwards internal headers from worker env, ignores spoofed client headers, and omits all 4 when secret is unset", async () => {
    const outboundCalls = [];
    const outbound = (request) => {
      outboundCalls.push({
        url: request.url,
        headers: Object.fromEntries(request.headers.entries()),
      });
      return MfResponse.json({
        data: { amazonProduct: { asin: "B01HY0JA3G", title: "Test Product" } },
      });
    };

    // A. With CANOPY_INTERNAL_SECRET configured
    const w1 = createWorker({
      bindings: { CANOPY_INTERNAL_SECRET: "prod-shared-secret" },
      outboundService: outbound,
    });
    try {
      const res = await toolCall(
        w1.mf,
        { name: "get_amazon_product", arguments: { asin: "B01HY0JA3G" } },
        {
          "CANOPY-API-KEY": "customer-api-key-1111",
          "CF-Connecting-IP": "198.51.100.88",
          "cf-ray": "ray-edge-111",
          "User-Agent": "MCPClient/1.0",
          "CANOPY-INTERNAL-SECRET": "attacker-secret",
          "CANOPY-CLIENT-IP": "10.0.0.1",
          "CANOPY-CLIENT-SOURCE": "attacker",
          "CANOPY-REQUEST-ID": "attacker-req-id",
        },
      );
      assert.equal(res.status, 200);
      const rpc = await parseRpc(res);
      assert.equal(rpc.result.structuredContent.data.amazonProduct.asin, "B01HY0JA3G");

      const resNoRay = await toolCall(
        w1.mf,
        { name: "get_amazon_product", arguments: { asin: "B01HY0JA3G" } },
        {
          "CANOPY-API-KEY": "customer-api-key-2222",
          "CF-Connecting-IP": "198.51.100.89",
          "CANOPY-REQUEST-ID": "spoofed-id",
        },
      );
      assert.equal(resNoRay.status, 200);
      const rpcNoRay = await parseRpc(resNoRay);
      assert.equal(rpcNoRay.result.structuredContent.data.amazonProduct.asin, "B01HY0JA3G");

      const apiLogs = await w1.readLogs("canopy_api");
      assert.equal(apiLogs.length, 2);
      assert.equal(apiLogs[0].apiKeyLast4, "1111");
      assert.equal(apiLogs[0].authMode, "api_key");
      assert.equal(apiLogs[0].ip, "198.51.100.88");
      assert.equal(apiLogs[0].userAgent, "MCPClient/1.0");
      assert.equal(apiLogs[0].mcpMethod, "tools/call");
      assert.equal(apiLogs[0].tool, "get_amazon_product");
      assert.equal(apiLogs[0].requestId, "ray-edge-111");
      assert.ok(!w1.rawText().includes("customer-api-key-1111"));
      assert.ok(!w1.rawText().includes("prod-shared-secret"));
    } finally {
      await w1.mf.dispose();
    }

    // B. Without CANOPY_INTERNAL_SECRET configured
    const w2 = createWorker({
      bindings: {},
      outboundService: outbound,
    });
    try {
      const res = await toolCall(
        w2.mf,
        { name: "get_amazon_product", arguments: { asin: "B01HY0JA3G" } },
        {
          "CANOPY-API-KEY": "customer-api-key-3333",
          "CF-Connecting-IP": "198.51.100.90",
          "cf-ray": "ray-edge-333",
          "CANOPY-INTERNAL-SECRET": "attacker-secret",
          "CANOPY-CLIENT-IP": "10.0.0.1",
          "CANOPY-CLIENT-SOURCE": "attacker",
          "CANOPY-REQUEST-ID": "attacker-req-id",
        },
      );
      assert.equal(res.status, 200);
      const rpc = await parseRpc(res);
      assert.equal(rpc.result.structuredContent.data.amazonProduct.asin, "B01HY0JA3G");
    } finally {
      await w2.mf.dispose();
    }

    assert.equal(outboundCalls.length, 3);

    assert.equal(outboundCalls[0].headers["api-key"], "customer-api-key-1111");
    assert.equal(outboundCalls[0].headers["canopy-internal-secret"], "prod-shared-secret");
    assert.equal(outboundCalls[0].headers["canopy-client-ip"], "198.51.100.88");
    assert.equal(outboundCalls[0].headers["canopy-client-source"], "mcp");
    assert.equal(outboundCalls[0].headers["canopy-request-id"], "ray-edge-111");

    assert.equal(outboundCalls[1].headers["canopy-internal-secret"], "prod-shared-secret");
    assert.equal(outboundCalls[1].headers["canopy-client-ip"], "198.51.100.89");
    assert.equal(outboundCalls[1].headers["canopy-client-source"], "mcp");
    assert.match(outboundCalls[1].headers["canopy-request-id"], UUID_RE);
    assert.notEqual(outboundCalls[1].headers["canopy-request-id"], "spoofed-id");

    assert.equal(outboundCalls[2].headers["api-key"], "customer-api-key-3333");
    assert.equal(outboundCalls[2].headers["canopy-internal-secret"], undefined);
    assert.equal(outboundCalls[2].headers["canopy-client-ip"], undefined);
    assert.equal(outboundCalls[2].headers["canopy-client-source"], undefined);
    assert.equal(outboundCalls[2].headers["canopy-request-id"], undefined);
  });

  test("OAuth JWT and concurrent API-key request overlapping mid-middleware keep headers and Worker logs isolated", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    const jwk = await exportJWK(publicKey);
    jwk.kid = "oauth-test-kid";
    jwk.alg = "ES256";
    jwk.use = "sig";

    const jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "oauth-test-kid", typ: "JWT" })
      .setIssuer(SUPABASE_ISSUER)
      .setSubject("oauth-user-42")
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(privateKey);

    // Barrier: hold the OAuth request inside Supabase user lookup until the
    // second (API-key) request has finished end-to-end in the same isolate.
    let oauthEnteredLookup;
    const oauthLookupStarted = new Promise((r) => { oauthEnteredLookup = r; });
    let releaseOauthLookup;
    const oauthLookupReleased = new Promise((r) => { releaseOauthLookup = r; });

    const seenByAsin = new Map();
    const w = createWorker({
      bindings: {
        SUPABASE_SERVICE_ROLE_KEY: "test-service-role-secret",
        CANOPY_INTERNAL_SECRET: "oauth-internal-secret",
      },
      async outboundService(request) {
        if (request.url === JWKS_URL) {
          return MfResponse.json({ keys: [jwk] });
        }
        if (request.url.startsWith(SUPABASE_USERS_URL)) {
          oauthEnteredLookup();
          await oauthLookupReleased;
          return MfResponse.json([{ api_key: "resolved-oauth-api-key-7777" }]);
        }
        if (request.url.startsWith("https://rest.canopyapi.co/")) {
          const asin = new URL(request.url).searchParams.get("asin");
          seenByAsin.set(asin, Object.fromEntries(request.headers.entries()));
          return MfResponse.json({ data: { amazonProduct: { asin } } });
        }
        throw new Error(`unexpected outbound URL: ${request.url}`);
      },
    });

    try {
      // Start OAuth request first; wait until it is paused mid-middleware.
      const oauthPromise = toolCall(
        w.mf,
        { name: "get_amazon_product", arguments: { asin: "ASIN_OAUTH" } },
        {
          Authorization: `Bearer ${jwt}`,
          "CF-Connecting-IP": "203.0.113.99",
          "User-Agent": "OAuthClient/1.0",
          "cf-ray": "oauth-ray-777",
        },
      ).then(async (res) => {
        assert.equal(res.status, 200);
        return parseRpc(res);
      });

      await oauthLookupStarted;

      // While OAuth request is paused in middleware, run API-key request to completion.
      const apiKeyRes = await toolCall(
        w.mf,
        { name: "get_amazon_product", arguments: { asin: "ASIN_APIKEY" } },
        {
          "CANOPY-API-KEY": "customer-two-key-2222",
          "CF-Connecting-IP": "198.51.100.2",
          "User-Agent": "ApiKeyClient/2.0",
          "cf-ray": "apikey-ray-222",
        },
      );
      assert.equal(apiKeyRes.status, 200);
      const apiKeyRpc = await parseRpc(apiKeyRes);
      assert.equal(apiKeyRpc.result.structuredContent.data.amazonProduct.asin, "ASIN_APIKEY");

      // Now let the OAuth request resume and finish.
      releaseOauthLookup();
      const oauthRpc = await oauthPromise;
      assert.equal(oauthRpc.result.structuredContent.data.amazonProduct.asin, "ASIN_OAUTH");

      // Verify outbound headers for both requests
      assert.equal(seenByAsin.get("ASIN_OAUTH")["api-key"], "resolved-oauth-api-key-7777");
      assert.equal(seenByAsin.get("ASIN_OAUTH")["canopy-internal-secret"], "oauth-internal-secret");
      assert.equal(seenByAsin.get("ASIN_OAUTH")["canopy-client-ip"], "203.0.113.99");
      assert.equal(seenByAsin.get("ASIN_OAUTH")["canopy-client-source"], "mcp");
      assert.equal(seenByAsin.get("ASIN_OAUTH")["canopy-request-id"], "oauth-ray-777");

      assert.equal(seenByAsin.get("ASIN_APIKEY")["api-key"], "customer-two-key-2222");
      assert.equal(seenByAsin.get("ASIN_APIKEY")["canopy-client-ip"], "198.51.100.2");
      assert.equal(seenByAsin.get("ASIN_APIKEY")["canopy-request-id"], "apikey-ray-222");

      // Verify actual built Worker canopy_api log lines (including authMode: "oauth")
      const apiLogs = await w.readLogs("canopy_api");
      const oauthLog = apiLogs.find((l) => l.query?.asin === "ASIN_OAUTH");
      const apiKeyLog = apiLogs.find((l) => l.query?.asin === "ASIN_APIKEY");
      assert.ok(oauthLog, "missing canopy_api log for OAuth request");
      assert.ok(apiKeyLog, "missing canopy_api log for API-key request");

      assert.equal(oauthLog.authMode, "oauth");
      assert.equal(oauthLog.apiKeyLast4, "7777");
      assert.equal(oauthLog.ip, "203.0.113.99");
      assert.equal(oauthLog.userAgent, "OAuthClient/1.0");
      assert.equal(oauthLog.mcpMethod, "tools/call");
      assert.equal(oauthLog.tool, "get_amazon_product");
      assert.equal(oauthLog.requestId, "oauth-ray-777");

      assert.equal(apiKeyLog.authMode, "api_key");
      assert.equal(apiKeyLog.apiKeyLast4, "2222");
      assert.equal(apiKeyLog.ip, "198.51.100.2");
      assert.equal(apiKeyLog.userAgent, "ApiKeyClient/2.0");
      assert.equal(apiKeyLog.mcpMethod, "tools/call");
      assert.equal(apiKeyLog.tool, "get_amazon_product");
      assert.equal(apiKeyLog.requestId, "apikey-ray-222");

      // Never leak secrets or JWT into Worker logs
      const raw = w.rawText();
      for (const secret of [
        jwt,
        "resolved-oauth-api-key-7777",
        "customer-two-key-2222",
        "test-service-role-secret",
        "oauth-internal-secret",
      ]) {
        assert.ok(!raw.includes(secret), `sensitive value leaked into built Worker logs: ${secret}`);
      }
    } finally {
      await w.mf.dispose();
    }
  });

  test("aborting an in-flight tool call via a Worker service binding emits one mcp_request_canceled line with caller fields", async () => {
    let releaseUpstream;
    const upstreamStarted = new Promise((resolve) => {
      releaseUpstream = resolve;
    });

    const callerScript = `
      export default {
        async fetch(_request, env) {
          const ac = new AbortController();
          setTimeout(() => ac.abort("client-cancel"), 60);
          try {
            const res = await env.MCP.fetch("http://localhost/mcp", {
              method: "POST",
              signal: ac.signal,
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                "mcp-protocol-version": "2025-06-18",
                "CANOPY-API-KEY": "cancel-customer-key-8888",
                "CF-Connecting-IP": "198.51.100.77",
                "User-Agent": "CancelBot/1.0",
                "cf-ray": "cancel-worker-ray-888",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "get_amazon_product", arguments: { asin: "B01HY0JA3G" } },
              }),
            });
            await res.text();
            return new Response("completed");
          } catch {
            return new Response("aborted");
          }
        },
      };
    `;

    const w = createWorker({
      bindings: {},
      async outboundService() {
        await new Promise((r) => setTimeout(r, 300));
        releaseUpstream();
        return MfResponse.json({ data: { amazonProduct: { asin: "B01HY0JA3G" } } });
      },
      extraWorkers: [
        {
          name: "caller",
          modules: true,
          script: callerScript,
          compatibilityDate: wranglerConfig.compatibility_date,
          compatibilityFlags: wranglerConfig.compatibility_flags,
          serviceBindings: { MCP: "canopy-mcp" },
        },
      ],
    });

    try {
      const caller = await w.mf.getWorker("caller");
      const res = await caller.fetch("http://localhost/");
      assert.equal(await res.text(), "aborted");

      const canceled = await w.readLogs("mcp_request_canceled");
      assert.equal(canceled.length, 1);
      assert.equal(canceled[0].httpMethod, "POST");
      assert.equal(canceled[0].mcpMethod, "tools/call");
      assert.equal(canceled[0].tool, "get_amazon_product");
      assert.equal(canceled[0].apiKeyLast4, "8888");
      assert.equal(canceled[0].authMode, "api_key");
      assert.equal(canceled[0].ip, "198.51.100.77");
      assert.equal(canceled[0].userAgent, "CancelBot/1.0");
      assert.equal(canceled[0].requestId, "cancel-worker-ray-888");
      assert.equal(typeof canceled[0].ms, "number");
      assert.ok(!w.rawText().includes("cancel-customer-key-8888"));
    } finally {
      await w.mf.dispose();
    }
  });
});
