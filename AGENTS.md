# AGENTS.md

This file provides guidance to coding agents (Claude Code, Codex, Cursor, and others) when working with code in this repository.

## Development Commands

- `npm run dev` — xmcp watcher + `wrangler dev` (local Workers runtime, port 8787)
- `npm run build` — widget bundling + `xmcp build --cf` (emits `worker.js` at the project root)
- `npm run build:widgets` — bundle `widgets/*.ts` into generated string modules under `src/widgets/` (gitignored; runs automatically as part of `build`)
- `npm run deploy` — build + `wrangler deploy --env production`
- `npm run delete` — remove deployed Worker and resources
- `npm run generate` — regenerate `src/types/api.d.ts` from `https://rest.canopyapi.co/api/v1/openapi.json`

This repository is the server only. The agent plugin (marketplace manifests and skills for Claude, Cursor, and Grok) lives in [canopy-api/canopy-plugin](https://github.com/canopy-api/canopy-plugin) and has its own version. Do not add plugin manifests, `.mcp.json`, or skills here.

## Project Architecture

MCP server providing Amazon product data through the Canopy API. Built with [xmcp](https://xmcp.dev) and deployed on Cloudflare Workers.

### Layout

- **src/tools/** — one file per tool, auto-discovered by xmcp. Each file exports `schema`, `metadata`, and a default async function.
- **widgets/** — vanilla-TS widget sources (ChatGPT Apps / MCP Apps UI): `bridge.ts` (host bridge: `window.openai` with a JSON-RPC postMessage fallback; maps host messages to lifecycle events and applies the host's theme, style variables, fonts, locale, and safe-area insets), `lifecycle.ts` (the widget lifecycle as one explicit state machine: `loading` → `shown` | `failed`, pure `transition()`), `lifecycle.model.ts` (model of it, see Testing), `format.ts` (HTML escaping + render helpers; locale-formatted numbers go through `numHtml()` so `relocalizeNumbers()` can reformat them in place when the host's locale changes after the render), `base.css` (surface colors and the font read the MCP Apps host style variables first and fall back to the built-in `--p-*` palette), and one entry per widget (`product`, `search`, `offers`, `bestsellers`, `deals`).
- **scripts/build-widgets.mjs** — esbuild-bundles each widget into a self-contained HTML document and emits it as a string module in `src/widgets/` (gitignored) for the resource files to import.
- **src/resources/(ui)/widget/** — one xmcp resource per widget, served as `ui://widget/<name>.html` with mimeType `text/html;profile=mcp-app`. Handlers return a full `ReadResourceResult` via `widgetResourceResult(...)` — a bare string return would drop the mimeType and CSP `_meta`.
- **src/lib/widget-meta.ts** — `_meta` builders. Tools use the flat `"ui/resourceUri"` key + `"openai/outputTemplate"` alias. Never use xmcp's nested `_meta.ui` object on tools: it triggers xmcp's built-in widget mode, which auto-registers a `ui://app/<tool>.html` resource backed by the tool handler itself (reading it would call Canopy without an API key and throw). Also lists the Amazon image CDNs allowed by the widget CSP.
- **worker-entry.ts** — wrapper around the generated `worker.js` (wrangler `main`). Serves `/.well-known/oauth-protected-resource[/mcp]` and stashes Worker env on `globalThis` for the middleware and API client (xmcp's CF runtime 404s unknown paths and never passes env to middleware).
- **src/middleware.ts** — `WebMiddleware` handling both auth modes: header API keys, and Supabase OAuth bearer JWTs (verified against JWKS, mapped to the user's `api_key`). Stores the resolved key and per-request logging/tracing metadata (`authMode`, `ip`, `userAgent`, `mcpMethod`, `tool`, `requestId` from `cf-ray` or UUID) via `context.setAuth({ token, extra })` — never via globals, since concurrent requests share the isolate. Also logs `tool_call` (with `apiKeyLast4`, `authMode`, `ip`, `userAgent`, `requestId`) and (on `request.signal` abort, enabled via `enable_request_signal` in `wrangler.jsonc`) `mcp_request_canceled`, redacting credentials and secrets from every logged field. Returns 401 with a `WWW-Authenticate` discovery header if no/invalid credentials.
- **src/lib/worker-env.ts** — `getWorkerEnv()` helper reading the Worker env bindings stashed by `worker-entry.ts`.
- **src/lib/request-context.ts** — per-request context, trimmed secret reading, and structured log redaction helpers (`resolveRequestId`, `getApiKeyLast4`, `readEnvSecret`, `redactSecrets`, `logStructured`, `getRequestContext`).
- **src/lib/supabase-auth.ts** — JWT detection/verification (jose), `sub` → `api_key` lookup via Supabase REST (service role key, 5-min in-isolate cache).
- **src/lib/oauth-metadata.ts** — protected-resource metadata + `WWW-Authenticate` helper.
- **src/lib/api-key.ts** — `getApiKey(extra)` helper that reads `extra.authInfo.token` inside tool handlers.
- **src/api-client.ts** — type-safe Canopy REST client (uses generated `paths` types). Strips null object properties from every response (GraphQL returns explicit nulls for unavailable fields like `rating`; strict MCP hosts reject them against the declared `outputSchema`). Logs structured `canopy_api` events with caller fields (`apiKeyLast4`, `authMode`, `ip`, `userAgent`, `mcpMethod`, `tool`, `requestId`) at `console.error` (5xx / fetch errors), `console.warn` (4xx), or `console.log` (2xx) with secret redaction, and forwards internal tracing headers (`CANOPY-INTERNAL-SECRET`, `CANOPY-CLIENT-IP`, `CANOPY-CLIENT-SOURCE: mcp`, `CANOPY-REQUEST-ID`) when `CANOPY_INTERNAL_SECRET` is set.
- **src/types/api.d.ts** — auto-generated from the Canopy OpenAPI spec.
- **xmcp.config.ts** — endpoint (`/mcp`), CORS, paths.
- **wrangler.jsonc** — Cloudflare Workers config (custom domain `mcp.canopyapi.co` in `production` env).

### Tools

All tools are read-only (`readOnlyHint: true`) and carry an annotation `title` (required for the Claude connectors directory).

1. `get_amazon_product` — product details by ASIN/URL/GTIN
2. `get_amazon_product_variants` — product variants
3. `get_amazon_product_offers` — seller offers + Buy Box
4. `get_amazon_product_stock` — stock estimates
5. `get_amazon_product_sales` — sales estimates
6. `search_amazon_products` — product search with filters
7. `get_amazon_autocomplete` — search suggestions
8. `get_amazon_categories` — root categories
9. `get_amazon_category` — category details and products
10. `get_amazon_bestsellers` — best sellers for a category
11. `get_amazon_bestseller_categories` — best seller category list
12. `get_amazon_seller` — seller information
13. `get_amazon_author` — author information and books
14. `get_amazon_deals` — current Amazon deals, optionally filtered by category
15. `get_amazon_asin_from_gtin` — ASIN by ISBN/UPC/EAN
16. `get_amazon_gtin_from_asin` — GTIN by ASIN

Five tools render widgets in hosts that support MCP Apps / ChatGPT Apps UI: `get_amazon_product` (card), `search_amazon_products` (carousel), `get_amazon_product_offers` (offers list), `get_amazon_bestsellers` (ranked list), `get_amazon_deals` (deals carousel). Widgets are display-only: they render the tool's `structuredContent` (no network calls, links open on Amazon), so tools keep working unchanged in non-UI clients.

### Adding a tool

1. Create `src/tools/<tool-name>.ts` exporting `schema`, `metadata: ToolMetadata`, and a default async function.
2. The handler signature is `(params: InferSchema<typeof schema>, extra: ToolExtraArguments)`.
3. Call `getApiKey(extra)` and `getRequestContext(extra, metadata.name)` to get the request's API key and per-request logging/tracing context, pass them to `createApiClient(...)`, then call the corresponding API method.
4. Return `{ content: [{ type: "text", text: ... }], structuredContent: data }`.

## Authentication

Auth runs in `src/middleware.ts` before any tool handler. Two modes:

1. **API key headers** (unchanged): `CANOPY-API-KEY`, `API-KEY`, `X-API-KEY`, or `Authorization: Bearer <key>` (non-JWT).
2. **Supabase OAuth**: `Authorization: Bearer <jwt>` (three dot-separated segments — Canopy keys are UUIDs, so shape disambiguates). The JWT is verified against the Supabase JWKS (issuer `https://tboibfpbpdexvgroofuz.supabase.co/auth/v1`); the `sub` claim is mapped to `public.users.api_key` via the Supabase REST API using `SUPABASE_SERVICE_ROLE_KEY`. A failed verification is a hard 401 — it never falls through to the API-key path. Two non-401 carve-outs: a JWKS fetch failure (our side) returns 503 so clients keep their valid token, and a verified user with no `api_key` row gets 403 without a `WWW-Authenticate` challenge so clients don't loop through re-consent.

Either way the resolved Canopy key lands on `authInfo.token`, so `getApiKey(extra)` and all tools are auth-mode agnostic.

401 responses carry `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource"` so MCP clients can discover the OAuth flow (Supabase is the authorization server; consent lives at canopyapi.co — nothing in this repo).

Secrets: `SUPABASE_SERVICE_ROLE_KEY` and `CANOPY_INTERNAL_SECRET` via `wrangler secret put` (and `--env production`); locally in `.dev.vars` (gitignored, see `.dev.vars.example`). `CANOPY_INTERNAL_SECRET` must match the Canopy REST and GraphQL workers; when unset, outbound REST requests omit all four internal tracing headers (`CANOPY-INTERNAL-SECRET`, `CANOPY-CLIENT-IP`, `CANOPY-CLIENT-SOURCE`, `CANOPY-REQUEST-ID`) and keep working.

## CORS

CORS is configured in `xmcp.config.ts` under `http.cors`:
- `origin: "*"` for development (restrict in production)
- Allowed methods: `POST`, `OPTIONS`
- Allowed headers include `Content-Type`, `Accept`, `Authorization`, plus the API key headers above

## MCP Protocol

- Streamable HTTP transport at `/mcp`, fully stateless (fresh server per request, no `mcp-session-id` needed)
- xmcp 1.x / MCP SDK v2: serves both protocol revision 2026-07-28 (envelope requests, `server/discover`) and 2025-era clients
- CORS must allow the `mcp-method`, `mcp-name`, `mcp-protocol-version` headers that 2026-07-28 clients send
- Accepts JSON-RPC POST requests with `Accept: application/json, text/event-stream`
- Returns `structuredContent` plus a JSON text fallback for backwards compatibility

## Testing

`npm test` builds `worker.js` and runs `test/regression.test.mjs` (node:test + wrangler `unstable_dev`) against the built worker. It covers the client-facing contract: 401 without a key, all four API key header formats, stateless `tools/list` (no `mcp-session-id`), the full tool roster, input-schema conversion, per-request key forwarding to Canopy (skips if offline), CORS preflight headers, and notification handling.

`test/widget-lifecycle.test.mjs` bundles the real widgets with esbuild and drives them through host event orderings (errors, cancellation, init failure, render failure, ChatGPT broadcasts) in a fake DOM.

`npm run check:states` model-checks the widget lifecycle: `widgets/lifecycle.model.ts` imports the real `transition()` from `widgets/lifecycle.ts` and explores every host event ordering with the [`tla`](https://github.com/aidenybai/tla-ts) checker (run through `npx`; don't add it as a dependency, it replaces the project's `tsc`). Rerun it after any change to `transition()`, a new lifecycle event or state, a change in how `bridge.ts` maps host messages to events, or a host that can send something new. Exit 0 means every property holds and every probe is reachable.

`test/widget-bridge.test.mjs` unit-tests the widget host bridge (`widgets/bridge.ts`) against a stubbed iframe environment: a fake parent frame records what the widget posts and replays host messages to it. `test/widget-format.test.mjs` covers the locale-aware number helpers in `widgets/format.ts`. `test/logging.test.mjs` covers `canopy_api` caller fields and log levels, `mcp_request_canceled` logging, secret redaction, internal header forwarding (and ignoring spoofed client headers), and per-request concurrency isolation in the built Worker.

For interactive testing:

```bash
npx -y @modelcontextprotocol/inspector@latest
```

Connect to `http://localhost:8787/mcp` (development) or the deployed URL. Provide the API key as a request header.

## Versioning and changelog

Every PR updates `CHANGELOG.md`. Every PR that changes what users get also bumps the version. Merging to `main` is a release.

### Changelog

- The changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Put each entry under `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, or `Security`.
- Write for someone who uses the server, not for someone reading the diff. Name the tool, parameter, or client it affects. Leave out refactors, test-only changes, and CI changes unless they change behavior.
- A PR that bumps the version adds a dated section, `## [X.Y.Z] - YYYY-MM-DD`, below `## [Unreleased]`. Move everything already under `Unreleased` into the new section, and leave `Unreleased` empty. Add a compare link for the new version at the bottom of the file, and point the `[Unreleased]` link at the new tag.
- A PR that doesn't bump the version (docs, tests, internal tooling) adds its entry under `## [Unreleased]`, if the change is worth an entry. The next version bump releases it.

### Version bump

The project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The contract is the tool roster, tool input and output schemas, and auth behavior.

- **Major**: anything that can break an existing client or prompt. Examples are removing or renaming a tool, removing or renaming a parameter, making an optional parameter required, removing a field from `outputSchema`, or dropping an auth mode.
- **Minor**: a backward-compatible addition. Examples are a new tool, a new optional parameter or enum value (such as a new `domain`), or a new widget.
- **Patch**: a fix or change that adds nothing new. Examples are bug fixes, dependency updates, and wording changes to descriptions.

A version lives in two files, and the bump must change both to the same value: `package.json` and `server.json`. Also update the two `version` fields at the top of `package-lock.json`. Running `npm version X.Y.Z --no-git-tag-version` updates both package files. Then edit `server.json` by hand.

If another PR takes your version number first, rebase onto `main` and use the next free number. Then fold your changelog section into the right place.

### After merge

- Tag the merge commit `vX.Y.Z` and push the tag, so the changelog compare links work.
- If `server.json` changed, republish it to the MCP registry. The registry entry is `co.canopyapi/mcp`.

## Build output

`xmcp build --cf` emits a single `worker.js` at the project root. `wrangler.jsonc` points `main` at `worker-entry.ts`, which wraps `worker.js` (so `worker.js` must be built before `wrangler dev`/`deploy` runs). The intermediate `.xmcp/` directory contains the import map and per-runtime stubs.
