// Tests for structured Canopy API logging, internal header forwarding,
// cancellation logging, per-request concurrency isolation, and secret redaction.
// Unit tests bundle src/*.ts directly with esbuild; end-to-end worker tests run
// the built worker-entry.ts + worker.js inside Miniflare with outboundService.
import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { Miniflare, Response as MfResponse, convertV4MiniflareOptions } from "miniflare";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPABASE_ISSUER = "https://tboibfpbpdexvgroofuz.supabase.co/auth/v1";
const JWKS_URL = `${SUPABASE_ISSUER}/.well-known/jwks.json`;
const SUPABASE_USERS_URL = "https://tboibfpbpdexvgroofuz.supabase.co/rest/v1/users";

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

      // 200 -> console.log
      mode = "200";
      await client.getAmazonProduct({ asin: "B01HY0JA3G" });

      // 404 -> console.warn
      mode = "404";
      await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }), /404 Not Found/);

      // 502 -> console.error
      mode = "502";
      await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }), /502 Bad Gateway/);

      // fetch error -> console.error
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

  test("forwards internal headers only when CANOPY_INTERNAL_SECRET is set", async () => {
    const apiKey = "00000000-0000-0000-0000-00000000abcd";
    const capturedHeaders = [];
    const logs = captureConsole();
    const restoreFetch = stubFetch(async (_url, init) => {
      capturedHeaders.push(new Headers(init.headers));
      return new Response(JSON.stringify({ data: { amazonProduct: { asin: "B01HY0JA3G" } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    try {
      // 1. Secret set + IP present -> all four headers sent
      let restoreEnv = setWorkerEnv({ CANOPY_INTERNAL_SECRET: "shared-secret-xyz" });
      try {
        const client = apiClientMod.createApiClient(apiKey, {
          authMode: "oauth",
          ip: "198.51.100.7",
          requestId: "ray-12345",
          mcpMethod: "tools/call",
          tool: "get_amazon_product",
        });
        await client.getAmazonProduct({ asin: "B01HY0JA3G" });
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
        await client.getAmazonProduct({ asin: "B01HY0JA3G" });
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
        await client.getAmazonProduct({ asin: "B01HY0JA3G" });
      } finally {
        restoreEnv();
      }

      assert.equal(capturedHeaders.length, 3);

      // Case 1
      assert.equal(capturedHeaders[0].get("CANOPY-INTERNAL-SECRET"), "shared-secret-xyz");
      assert.equal(capturedHeaders[0].get("CANOPY-CLIENT-IP"), "198.51.100.7");
      assert.equal(capturedHeaders[0].get("CANOPY-CLIENT-SOURCE"), "mcp");
      assert.equal(capturedHeaders[0].get("CANOPY-REQUEST-ID"), "ray-12345");
      assert.equal(capturedHeaders[0].get("API-KEY"), apiKey);

      // Case 2
      assert.equal(capturedHeaders[1].get("CANOPY-INTERNAL-SECRET"), "shared-secret-xyz");
      assert.equal(capturedHeaders[1].get("CANOPY-CLIENT-IP"), null);
      assert.equal(capturedHeaders[1].get("CANOPY-CLIENT-SOURCE"), "mcp");
      assert.equal(capturedHeaders[1].get("CANOPY-REQUEST-ID"), "ray-no-ip");

      // Case 3
      assert.equal(capturedHeaders[2].get("CANOPY-INTERNAL-SECRET"), null);
      assert.equal(capturedHeaders[2].get("CANOPY-CLIENT-IP"), null);
      assert.equal(capturedHeaders[2].get("CANOPY-CLIENT-SOURCE"), null);
      assert.equal(capturedHeaders[2].get("CANOPY-REQUEST-ID"), null);
      assert.equal(capturedHeaders[2].get("API-KEY"), apiKey);
    } finally {
      restoreFetch();
      logs.restore();
    }
  });

  test("redacts full API key (including across 500-char boundary), internal secrets, and JWTs from logs without changing thrown errors", async () => {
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
      // Error body echoing raw API key, internal secret, service role key, and JWT
      () =>
        new Response(
          `Key ${apiKey} is invalid (secret=${internalSecret}, role=${serviceRoleKey}, jwt=${fakeJwt})`,
          { status: 401, statusText: "Unauthorized" },
        ),
      // Error body where API key straddles the 500-char slice boundary
      () =>
        new Response(`${"x".repeat(490)}${apiKey} trailing`, {
          status: 500,
          statusText: "Internal Server Error",
        }),
      // 200 GraphQL response with errors echoing the API key
      () =>
        new Response(
          JSON.stringify({ data: null, errors: [{ message: `bad key ${apiKey}` }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      // Fetch error containing API key
      () => {
        throw new Error(`request failed for key=${encodeURIComponent("key with/slash+9999")}`);
      },
    ];
    let idx = 0;
    const restoreFetch = stubFetch(async () => responses[idx++]());

    try {
      const client = apiClientMod.createApiClient(apiKey, {
        authMode: "api_key",
        requestId: "req-redact",
      });

      // 1. Thrown error still contains the original upstream response body (unchanged tool response)
      await assert.rejects(
        () => client.getAmazonProduct({ asin: "B01HY0JA3G" }),
        (err) => {
          assert.match(err.message, /401 Unauthorized/);
          assert.ok(err.message.includes(apiKey), "thrown error should keep original response text");
          return true;
        },
      );

      // 2. Straddling 500-char boundary
      await assert.rejects(() => client.getAmazonProduct({ asin: "B01HY0JA3G" }), /500/);

      // 3. 200 with GraphQL errors
      await client.getAmazonProduct({ asin: "B01HY0JA3G" });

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
      assert.match(events[0].data.body, /\[REDACTED\]/);
      assert.ok(!events[1].data.body.includes(apiKey.slice(0, 12)), "partial API key leaked at 500-char boundary");
      assert.match(events[2].data.errors, /\[REDACTED\]/);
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
  test("populates authInfo.extra with cf-ray or UUID requestId and never leaks credentials or cookies", async () => {
    const apiKey = "123e4567-e89b-12d3-a456-426614174000";
    const cookie = "session=super-secret-cookie-value";
    const logs = captureConsole();

    try {
      // With cf-ray
      const ctx1 = { auth: undefined, setAuth(a) { this.auth = a; } };
      const req1 = new Request("https://mcp.canopyapi.co/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CANOPY-API-KEY": apiKey,
          "CF-Connecting-IP": "198.51.100.10",
          "User-Agent": "Cursor/0.50",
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
          params: { name: "get_amazon_product", arguments: { asin: "B01HY0JA3G" } },
        }),
      });
      const res1 = await middlewareMod.default(req1, ctx1);
      assert.equal(res1, undefined);
      assert.equal(ctx1.auth.token, apiKey);
      assert.deepEqual(ctx1.auth.extra, {
        authMode: "api_key",
        ip: "198.51.100.10",
        userAgent: "Cursor/0.50",
        mcpMethod: "tools/call",
        tool: "get_amazon_product",
        requestId: "9988776655-IAD",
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
      assert.ok(!allLogs.includes(apiKey), "API key leaked in middleware logs");
      assert.ok(!allLogs.includes(cookie), "Cookie leaked in middleware logs");
      assert.ok(!allLogs.includes("spoofed-secret"), "Incoming secret leaked in middleware logs");
    } finally {
      logs.restore();
    }
  });

  test("logs one structured mcp_request_canceled line when request.signal aborts, and skips after early 401", async () => {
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
          "X-API-KEY": "test-api-key-5555",
          "User-Agent": "TestClient/2.0",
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
      assert.equal(canceled[0].data.userAgent, "TestClient/2.0");
      assert.equal(canceled[0].data.requestId, "cancel-ray-1");
      assert.equal(typeof canceled[0].data.ms, "number");
    } finally {
      logs.restore();
    }
  });
});

describe("End-to-end Worker header forwarding, OAuth context, and concurrency isolation", { concurrency: 1 }, () => {
  function createWorker({ bindings = {}, outboundService }) {
    return new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: bundledWorkerEntry,
        compatibilityDate: "2025-06-17",
        compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
        cf: false,
        bindings,
        outboundService,
      }),
    );
  }

  function toolCall(worker, { name, arguments: args }, headers = {}) {
    return worker.dispatchFetch("http://localhost/mcp", {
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
    const workerWithSecret = createWorker({
      bindings: { CANOPY_INTERNAL_SECRET: "prod-shared-secret" },
      outboundService: outbound,
    });
    try {
      const res = await toolCall(
        workerWithSecret,
        { name: "get_amazon_product", arguments: { asin: "B01HY0JA3G" } },
        {
          "CANOPY-API-KEY": "customer-api-key-1111",
          "CF-Connecting-IP": "198.51.100.88",
          "cf-ray": "ray-edge-111",
          "User-Agent": "MCPClient/1.0",
          // Spoofed headers that must NEVER be copied
          "CANOPY-INTERNAL-SECRET": "attacker-secret",
          "CANOPY-CLIENT-IP": "10.0.0.1",
          "CANOPY-CLIENT-SOURCE": "attacker",
          "CANOPY-REQUEST-ID": "attacker-req-id",
        },
      );
      assert.equal(res.status, 200);
      const rpc = await parseRpc(res);
      assert.equal(rpc.result.structuredContent.data.amazonProduct.asin, "B01HY0JA3G");

      // Without cf-ray -> generates UUID
      const resNoRay = await toolCall(
        workerWithSecret,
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
    } finally {
      await workerWithSecret.dispose();
    }

    // B. Without CANOPY_INTERNAL_SECRET configured
    const workerWithoutSecret = createWorker({
      bindings: {},
      outboundService: outbound,
    });
    try {
      const res = await toolCall(
        workerWithoutSecret,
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
      await workerWithoutSecret.dispose();
    }

    assert.equal(outboundCalls.length, 3);

    // Call 1: with secret + cf-ray, spoofed headers overwritten/ignored
    assert.equal(outboundCalls[0].headers["api-key"], "customer-api-key-1111");
    assert.equal(outboundCalls[0].headers["canopy-internal-secret"], "prod-shared-secret");
    assert.equal(outboundCalls[0].headers["canopy-client-ip"], "198.51.100.88");
    assert.equal(outboundCalls[0].headers["canopy-client-source"], "mcp");
    assert.equal(outboundCalls[0].headers["canopy-request-id"], "ray-edge-111");

    // Call 2: with secret + no cf-ray -> UUID generated (not spoofed-id)
    assert.equal(outboundCalls[1].headers["canopy-internal-secret"], "prod-shared-secret");
    assert.equal(outboundCalls[1].headers["canopy-client-ip"], "198.51.100.89");
    assert.equal(outboundCalls[1].headers["canopy-client-source"], "mcp");
    assert.match(outboundCalls[1].headers["canopy-request-id"], UUID_RE);
    assert.notEqual(outboundCalls[1].headers["canopy-request-id"], "spoofed-id");

    // Call 3: without secret -> none of the 4 headers sent
    assert.equal(outboundCalls[2].headers["api-key"], "customer-api-key-3333");
    assert.equal(outboundCalls[2].headers["canopy-internal-secret"], undefined);
    assert.equal(outboundCalls[2].headers["canopy-client-ip"], undefined);
    assert.equal(outboundCalls[2].headers["canopy-client-source"], undefined);
    assert.equal(outboundCalls[2].headers["canopy-request-id"], undefined);
  });

  test("OAuth JWT requests resolve user API key and forward internal headers to Canopy", async () => {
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

    let canopyCall;
    const worker = createWorker({
      bindings: {
        SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
        CANOPY_INTERNAL_SECRET: "oauth-internal-secret",
      },
      outboundService(request) {
        if (request.url === JWKS_URL) {
          return MfResponse.json({ keys: [jwk] });
        }
        if (request.url.startsWith(SUPABASE_USERS_URL)) {
          return MfResponse.json([{ api_key: "resolved-oauth-api-key-7777" }]);
        }
        if (request.url.startsWith("https://rest.canopyapi.co/")) {
          canopyCall = {
            url: request.url,
            headers: Object.fromEntries(request.headers.entries()),
          };
          return MfResponse.json({ data: { amazonProduct: { asin: "B01HY0JA3G" } } });
        }
        throw new Error(`unexpected outbound URL: ${request.url}`);
      },
    });

    try {
      const res = await toolCall(
        worker,
        { name: "get_amazon_product", arguments: { asin: "B01HY0JA3G" } },
        {
          Authorization: `Bearer ${jwt}`,
          "CF-Connecting-IP": "203.0.113.99",
          "cf-ray": "oauth-ray-777",
        },
      );
      assert.equal(res.status, 200);
      const rpc = await parseRpc(res);
      assert.equal(rpc.result.structuredContent.data.amazonProduct.asin, "B01HY0JA3G");
      assert.ok(canopyCall, "Canopy API was not called");
      assert.equal(canopyCall.headers["api-key"], "resolved-oauth-api-key-7777");
      assert.equal(canopyCall.headers["canopy-internal-secret"], "oauth-internal-secret");
      assert.equal(canopyCall.headers["canopy-client-ip"], "203.0.113.99");
      assert.equal(canopyCall.headers["canopy-client-source"], "mcp");
      assert.equal(canopyCall.headers["canopy-request-id"], "oauth-ray-777");
    } finally {
      await worker.dispose();
    }
  });

  test("concurrent requests in the same isolate keep per-request key, IP, and requestId isolated", async () => {
    const seen = new Map();
    const worker = createWorker({
      bindings: { CANOPY_INTERNAL_SECRET: "concurrent-secret" },
      async outboundService(request) {
        const url = new URL(request.url);
        const asin = url.searchParams.get("asin");
        // Delay the first request so the second request runs while the first is in flight
        if (asin === "ASIN_FIRST") {
          await new Promise((r) => setTimeout(r, 80));
        }
        seen.set(asin, Object.fromEntries(request.headers.entries()));
        return MfResponse.json({ data: { amazonProduct: { asin } } });
      },
    });

    try {
      const [res1, res2] = await Promise.all([
        toolCall(
          worker,
          { name: "get_amazon_product", arguments: { asin: "ASIN_FIRST" } },
          {
            "CANOPY-API-KEY": "customer-one-key-1111",
            "CF-Connecting-IP": "198.51.100.1",
            "cf-ray": "ray-first-111",
          },
        ),
        toolCall(
          worker,
          { name: "get_amazon_product", arguments: { asin: "ASIN_SECOND" } },
          {
            "CANOPY-API-KEY": "customer-two-key-2222",
            "CF-Connecting-IP": "198.51.100.2",
            "cf-ray": "ray-second-222",
          },
        ),
      ]);

      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);
      const [rpc1, rpc2] = await Promise.all([parseRpc(res1), parseRpc(res2)]);
      assert.equal(rpc1.result.structuredContent.data.amazonProduct.asin, "ASIN_FIRST");
      assert.equal(rpc2.result.structuredContent.data.amazonProduct.asin, "ASIN_SECOND");

      assert.equal(seen.get("ASIN_FIRST")["api-key"], "customer-one-key-1111");
      assert.equal(seen.get("ASIN_FIRST")["canopy-client-ip"], "198.51.100.1");
      assert.equal(seen.get("ASIN_FIRST")["canopy-request-id"], "ray-first-111");

      assert.equal(seen.get("ASIN_SECOND")["api-key"], "customer-two-key-2222");
      assert.equal(seen.get("ASIN_SECOND")["canopy-client-ip"], "198.51.100.2");
      assert.equal(seen.get("ASIN_SECOND")["canopy-request-id"], "ray-second-222");
    } finally {
      await worker.dispose();
    }
  });
});
