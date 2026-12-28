# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Structured caller metadata (`apiKeyLast4`, `authMode`, `ip`, `userAgent`, `mcpMethod`, `tool`, `requestId`) on every `canopy_api` log line, plus `requestId` on `tool_call` logs, carried per request through `authInfo.extra`.
- Internal tracing headers (`CANOPY-INTERNAL-SECRET`, `CANOPY-CLIENT-IP`, `CANOPY-CLIENT-SOURCE: mcp`, `CANOPY-REQUEST-ID`) on outbound calls to `rest.canopyapi.co` when the `CANOPY_INTERNAL_SECRET` Worker secret is configured; omitted when unset, and never copied from incoming client headers.
- Structured `mcp_request_canceled` log lines on `request.signal` abort (with `enable_request_signal` enabled in `wrangler.jsonc`) recording `httpMethod`, `mcpMethod`, `tool`, `userAgent`, `ms`, and `requestId`.

### Changed

- `canopy_api` logs now route 5xx responses and fetch/parse errors to `console.error`, 4xx responses to `console.warn`, and 2xx responses to `console.log`, and strip the request's API key, internal secrets, and JWTs from logged error bodies and messages without changing tool responses.

## [3.3.0] - 2026-12-23

### Added

- `BEST_SELLERS` sort option in `search_amazon_products` and `get_amazon_category`, corresponding to Amazon's "Best Sellers" sort (`exact-aware-popularity-rank`).

### Changed

- The `sort` parameter of `search_amazon_products` and `get_amazon_category` is now an enum in the tool input schemas (`FEATURED`, `MOST_RECENT`, `PRICE_ASCENDING`, `PRICE_DESCENDING`, `AVERAGE_CUSTOMER_REVIEW`, `BEST_SELLERS`). Any other value is now rejected before the Canopy API is called; before, it was passed through. An empty string still means the default, `FEATURED`.

## [3.2.0] - 2026-12-15

### Added

- `BE`, `CN`, `EG`, `IE`, `SA`, `TR`, and `ZA` marketplaces (Belgium, China, Egypt, Ireland, Saudi Arabia, Turkey, and South Africa) in the `domain` enum for every tool that takes one. The server now covers all 24 marketplaces the Canopy API supports.

### Changed

- Updated xmcp and `@xmcp-dev/compiler` from 1.13.4 to 1.15.0. The tool roster, tool input schemas, and authentication are unchanged.
- xmcp 1.14.0 records one OpenTelemetry span per MCP message when the app registers a tracer provider. This server does not register one, and the Cloudflare worker bundle does not include the tracer.
- xmcp 1.15.0 reads `src/events` for MCP Events. This project has no `src/events` directory, so the build publishes no events: `initialize` does not advertise the events extension, and `events/list` stays unsupported.
- xmcp 1.15.0 serves an MCP server card at `/mcp/server-card` (and `/.well-known/mcp/server-card.json`) from its Node HTTP server, with the CORS headers that card requires. This deployment is the Cloudflare Worker, and those paths still answer 404.
- Updated `@modelcontextprotocol/server` from 2.4.0 to 2.5.0, which also updates `@modelcontextprotocol/core` to 2.5.0. That release can route SDK diagnostics to a custom logger and can emit OpenTelemetry spans when a server turns those options on. This server leaves both off, so tool calls, auth, and responses are unchanged. The SDK now depends on `@opentelemetry/api` 1.9.1, which records nothing until an OpenTelemetry SDK is registered and the option is on.

### Security

- Updated xmcp to 1.15.0, which includes the 1.13.5 fix: `apiKeyAuthMiddleware` compares the static API key in constant time (`crypto.timingSafeEqual` on Node, and SHA-256 digests with Web Crypto in `xmcp/cloudflare`). This server authenticates in its own middleware and does not call `apiKeyAuthMiddleware`.
- The schema validator bundled with `@modelcontextprotocol/server` 2.5.0 uses fast-uri 3.1.9 (was 3.1.8). That release fixes URI scheme spoofing ([GHSA-w74x-v6f9-j3xg](https://github.com/fastify/fast-uri/security/advisories/GHSA-w74x-v6f9-j3xg), CVE-2026-110306), host confusion ([GHSA-wjr9-j795-jxcr](https://github.com/fastify/fast-uri/security/advisories/GHSA-wjr9-j795-jxcr), CVE-2026-110180), incorrect relative-reference normalization ([GHSA-xhq7-xmqj-769h](https://github.com/fastify/fast-uri/security/advisories/GHSA-xhq7-xmqj-769h), CVE-2026-110095), and scheme injection in suffix references ([GHSA-333x-w4r6-6crp](https://github.com/fastify/fast-uri/security/advisories/GHSA-333x-w4r6-6crp), CVE-2026-110725). Tool schemas are unchanged.
- A `tools/call` argument declared with `x-mcp-header` is now rejected with HTTP 400 and JSON-RPC error `-32020` when the argument is an object or array, or an integer outside the safe range sent with its `Mcp-Param-*` header. Before, those values skipped the header check and reached the tool. None of this server's tools declare `x-mcp-header`, so calls that succeed today still succeed.
- Updated jose, which verifies OAuth sign-in tokens, from 6.3.0 to 6.3.1. It passes key lookups a copy of the token and its headers, so a lookup cannot change the data being verified. Sign-in behaves the same.

## [3.1.3] - 2026-12-08

### Fixed

- The product, search, offers, and best sellers widgets now reformat the numbers they already show (rating counts, the search result count, and seller rating counts) when the host changes its locale after the widget has rendered. Before, numbers kept the format of the locale in effect at render time until the tool ran again. This applies on MCP Apps hosts (such as Claude), which announce the change with `ui/notifications/host-context-changed`, and in ChatGPT. Only the numbers change: a search carousel keeps its scroll position and the product card keeps its expanded highlights.

## [3.1.2] - 2026-12-07

### Fixed

- Cmd-click, Ctrl-click, Shift-click, and middle-click on a link in the product, search, offers, best sellers, and deals widgets now always open the link. In ChatGPT, and in MCP Apps hosts that open links for the widget (such as Claude), these clicks open the link the same way a plain click does; the host decides where it opens, so it may not be a background tab. Before, a middle-click there skipped the host and did nothing where the widget's frame isn't allowed to open tabs itself.
- In hosts that leave link opening to the browser, Cmd-click, Ctrl-click, and Shift-click on a widget link now do what the browser normally does with them, such as opening a background tab or a new window. Before, they opened the link like a plain click.

## [3.1.1] - 2026-12-07

### Changed

- Updated jose, which verifies OAuth sign-in tokens, to 6.3.0. Sign-in behaves the same. A timeout while reading the Supabase signing keys is now reported as a timeout instead of a parse error; either way the server answers 503 and clients keep their token.
- Updated xmcp and `@xmcp-dev/compiler` to 1.13.4. Building the server requires Node.js 22.12 or later.

### Fixed

- The product, search, offers, best sellers, and deals widgets no longer stay on the loading skeleton forever when the tool call fails. In MCP Apps hosts (such as Claude), a tool error now shows the widget's "Couldn't load … Try again in a moment." message, and a cancelled call shows "Cancelled.".
- The same widgets show the load error, instead of the skeleton, when the host rejects the widget's `ui/initialize` handshake or the result can't be rendered.
- The search, deals, best sellers, and offers widgets skip empty (`null`) entries in a result list and render the rest, and the product widget skips empty highlight bullets. Before, one empty entry left the whole widget on the skeleton.

### Security

- Updated xmcp to 1.13.4. That release validates the forwarded protocol and host before building discovery URLs for the Node HTTP server card and NestJS OAuth metadata: only `http` or `https` and a plain host are accepted, and other values fall back to the request URL. This deployment is the Cloudflare Worker, and its OAuth metadata is built from the request URL in the worker entry.

## [3.1.0] - 2026-12-07

### Changed

- The five widgets (product, search, offers, best sellers, deals) now take their look from the host on MCP Apps clients, where the host describes one. They use the host's text, background and border colors, its sans-serif font and its focus-ring color, and they update when the host changes them. A host font that has to be downloaded only applies if the host allows its font origin in the widget's content security policy; otherwise the widgets keep the system font. A host that sends no styling gets the same built-in light and dark palettes as before.
- Rating and result counts in the widgets are formatted for the host's locale (for example `49.280` in German) on MCP Apps clients and ChatGPT. Prices are unchanged: they are shown as Amazon formats them.
- The widgets keep their content clear of the host's safe-area insets, such as a phone's home indicator.

## [3.0.2] - 2026-12-07

### Changed

- Updated `@cloudflare/workers-types` to 5.20261203.1 so the installed types satisfy wrangler 4.171.1.

### Fixed

- Links in the five widgets (product, search, offers, best sellers, deals) now open through the host on MCP Apps clients such as Claude. The widgets send a `ui/open-link` request when the host advertises support for it. Before, they called `window.open` everywhere except ChatGPT, which fails silently when the host's iframe sandbox blocks popups.

### Security

- Updated wrangler to 4.171.1. Its miniflare runtime now uses ws 8.23.1, which fixes a memory-exhaustion denial of service in automatic pong responses ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)). This affects local development and tests (`wrangler dev`, miniflare), not the deployed Worker.

## [3.0.1] - 2026-12-06

### Changed

- The search results and deals widgets (`search_amazon_products`, `get_amazon_deals`) show swipeable cards on phone-width screens. One card is in focus, the next one peeks in from the right, and each swipe moves one card. The edge fades are gone at that width.
- On touch screens the same two widgets no longer show the ‹ › scroll buttons, and the search widget drops its header row when there is no result count to show.
- Product images in the search results widget load at twice the displayed size, so they stay sharp on high-density screens. They used to load at a fixed 320px.
- Updated wrangler to 4.166.0 for local development, tests, and deploys. It requires Node.js 22.12 or later, so `engines` is `>=22.12.0` and `.nvmrc` is `v22.23.5`.
- Updated `@cloudflare/workers-types` to 5.20261123.1, the current 5.x release, so the installed types satisfy wrangler 4.166.0.
- Wrangler no longer copies large multipart upload bodies when debug logs are off, so uploads of large static-asset batches use less memory.

### Security

- Wrangler's HTTP client and the local Workers runtime now use undici 7.30.2. That release fixes cache poisoning, redirect credential handling, and Subresource Integrity checks in undici 7.30.1.

## [3.0.0] - 2026-11-09

The major version marks two removals: the top reviews tool, and the plugin files leaving this repository. The other 16 tools and auth are unchanged.

### Removed

- The `get_amazon_product_top_reviews` tool and its reviews widget (`ui://widget/reviews.html`). Amazon now requires a signed-in session cookie to return top reviews on the US domain, and the server does not accept Amazon cookies. The server now has 16 tools. Prompts and clients that call the tool need to drop it; `get_amazon_product` still returns the average `rating` and `ratingsTotal`.
- The plugin manifests (`.claude-plugin/`, `.cursor-plugin/`, `.grok-plugin/`, `.mcp.json`, `plugin.json`, `mcp.json`) and both skills. They moved to [canopy-api/canopy-plugin](https://github.com/canopy-api/canopy-plugin). If you added this repository as a Claude Code marketplace, run `claude plugin marketplace remove canopy-api`, then `claude plugin marketplace add canopy-api/canopy-plugin` and `claude plugin install canopy@canopy-api`.

### Changed

- Updated the MCP server SDK to 2.4.0.

## [2.2.0] - 2026-11-08

### Added

- Marketplace manifests for Claude Code (`.claude-plugin/`), Cursor (`.cursor-plugin/`), and Grok (`.grok-plugin/`), plus the xAI catalog entry.
- `get_amazon_deals` accepts an optional `categoryId` to filter deals to one category.
- `SG`, `NL`, and `SE` marketplaces in the `domain` enum for every tool.
- `license` field in `plugin.json`.

### Changed

- Updated the MCP server SDK to 2.3.1, xmcp to 1.9.0, and wrangler to 4.152.
- Renamed `CLAUDE.md` to `AGENTS.md` so any coding agent picks it up.

### Fixed

- An expired Supabase JWT returns 401 `invalid_token` instead of 503, so clients refresh the token.
- Dependency security advisories.

## [2.1.0] - 2026-10-09

### Added

- Agent Plugins 1.0.0 packaging: `plugin.json`, `mcp.json`, and the `amazon-product-research` and `amazon-price-and-deals` skills.
- MCP Apps and ChatGPT Apps widgets for six tools: product card, search carousel, offers, reviews, best sellers, and deals.
- `outputSchema` on all 17 tools.
- `get_amazon_product_top_reviews`, which replaces the reviews tool.
- Logging of tool calls and Canopy API outcomes.
- MIT license and `glama.json`.

### Changed

- Every tool is annotated with `destructiveHint: false`.

### Fixed

- Null fields are stripped from Canopy responses, so strict hosts no longer reject results against `outputSchema`.

### Removed

- The reviews tool, replaced by `get_amazon_product_top_reviews`.

## [2.0.1] - 2026-08-31

### Added

- Supabase OAuth sign-in alongside header API keys, with `offline_access` for refresh tokens.
- Listing in the official MCP registry as `co.canopyapi/mcp`.
- Regression tests against the built Worker.

### Changed

- Upgraded to xmcp 1.x (MCP SDK v2) with a fully stateless HTTP transport.
- Upgraded zod to v4 for clean tool input schemas.
- 401 responses flag `invalid_token` in the `WWW-Authenticate` challenge.
- Enabled Worker observability.

## [2.0.0] - 2026-05-12

### Changed

- Rebuilt the server on xmcp and deployed it on Cloudflare Workers.

## [0.0.1] - 2025-08-04

### Added

- First MCP server, with API-key authentication.

[Unreleased]: https://github.com/canopy-api/canopy-api-mcp/compare/v3.3.0...HEAD
[3.3.0]: https://github.com/canopy-api/canopy-api-mcp/compare/v3.2.0...v3.3.0
[3.2.0]: https://github.com/canopy-api/canopy-api-mcp/compare/v3.1.3...v3.2.0
[3.1.3]: https://github.com/canopy-api/canopy-api-mcp/compare/v3.1.2...v3.1.3
[3.1.2]: https://github.com/canopy-api/canopy-api-mcp/compare/v3.1.1...v3.1.2
[3.1.1]: https://github.com/canopy-api/canopy-api-mcp/compare/v3.1.0...v3.1.1
[3.1.0]: https://github.com/canopy-api/canopy-api-mcp/compare/v3.0.2...v3.1.0
[3.0.2]: https://github.com/canopy-api/canopy-api-mcp/compare/v3.0.1...v3.0.2
[3.0.1]: https://github.com/canopy-api/canopy-api-mcp/compare/v3.0.0...v3.0.1
[3.0.0]: https://github.com/canopy-api/canopy-api-mcp/compare/v2.2.0...v3.0.0
[2.2.0]: https://github.com/canopy-api/canopy-api-mcp/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/canopy-api/canopy-api-mcp/releases/tag/v2.1.0
