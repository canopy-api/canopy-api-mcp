import type { paths } from "./types/api";
import {
  getApiKeyLast4,
  logStructured,
  readEnvSecret,
  redactLiteralSecrets,
  redactSecrets,
  type LogLevel,
  type RequestContext,
} from "./lib/request-context";

// Base API configuration
const API_BASE_URL = "https://rest.canopyapi.co";

// Canopy's REST API passes through GraphQL responses, which use explicit null
// for unavailable fields (rating, price, coupon, …). Tool outputSchemas declare
// those fields optional, and strict MCP hosts validate structuredContent, so
// null-valued object properties are dropped here for every endpoint at once.
// Array elements are kept (even null) to preserve indices.
function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== null) result[key] = stripNulls(entry);
    }
    return result;
  }
  return value;
}

// One structured log line per Canopy call (Workers observability indexes
// JSON fields). Never includes the full API key, JWTs, or internal secrets.
function logApiCall(
  level: LogLevel,
  fields: Record<string, unknown>,
  secrets: ReadonlyArray<string | undefined>,
): void {
  logStructured(level, { event: "canopy_api", ...fields }, secrets);
}

// Shape of a 200 response, enough to tell an empty result from an upstream
// failure: which data roots came back null, GraphQL-style `errors`, and the
// result count for paginated endpoints.
function summarize(
  json: unknown,
  secrets: ReadonlyArray<string | undefined>,
): Record<string, unknown> {
  const body = json as { data?: Record<string, unknown> | null; errors?: unknown[] } | null;
  const data = body?.data;
  const summary: Record<string, unknown> = {};
  if (data == null) summary.dataNull = true;
  else {
    const nullRoots = Object.keys(data).filter((key) => data[key] == null);
    if (nullRoots.length) summary.nullRoots = nullRoots;
    for (const root of Object.values(data)) {
      const results = (root as { productResults?: { results?: unknown[] } } | null)?.productResults?.results;
      if (Array.isArray(results)) summary.results = results.length;
    }
  }
  if (Array.isArray(body?.errors) && body.errors.length) {
    summary.errors = redactSecrets(JSON.stringify(body.errors), secrets).slice(0, 500);
  }
  return summary;
}

// Type helpers to extract path info
type PathKeys = keyof paths;
type PathInfo<P extends PathKeys> = paths[P];
type GetOperation<P extends PathKeys> = PathInfo<P>["get"];
type QueryParams<P extends PathKeys> = GetOperation<P> extends {
  parameters: { query?: infer Q };
}
  ? Q
  : never;
type ResponseData<P extends PathKeys> = GetOperation<P> extends {
  responses: { 200: { content: { "application/json": infer R } } };
}
  ? R
  : never;

// API Client class
export class CanopyApiClient {
  private apiKey: string;
  private context: Partial<RequestContext>;

  constructor(apiKey: string, context: Partial<RequestContext> = {}) {
    this.apiKey = apiKey;
    this.context = context;
  }

  // Generic method to make API calls using path from generated types
  async get<P extends PathKeys>(
    path: P,
    params?: QueryParams<P>
  ): Promise<ResponseData<P>> {
    const url = new URL(path as string, API_BASE_URL);

    // Add query parameters if provided
    if (params) {
      Object.entries(params).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== "") {
          url.searchParams.append(key, String(value));
        }
      });
    }

    const started = Date.now();
    const query = Object.fromEntries(url.searchParams);
    const requestId = this.context.requestId ?? crypto.randomUUID();
    const internalSecret = readEnvSecret("CANOPY_INTERNAL_SECRET");
    const serviceRoleKey = readEnvSecret("SUPABASE_SERVICE_ROLE_KEY");
    const secretsToRedact = [this.apiKey, internalSecret, serviceRoleKey];

    const headers: Record<string, string> = {
      "API-KEY": this.apiKey,
      "Content-Type": "application/json",
    };

    if (internalSecret) {
      headers["CANOPY-INTERNAL-SECRET"] = internalSecret;
      if (this.context.ip) {
        headers["CANOPY-CLIENT-IP"] = this.context.ip;
      }
      headers["CANOPY-CLIENT-SOURCE"] = "mcp";
      headers["CANOPY-REQUEST-ID"] = requestId;
    }

    const baseLogFields = {
      path,
      query,
      apiKeyLast4: getApiKeyLast4(this.apiKey),
      authMode: this.context.authMode,
      ip: this.context.ip,
      userAgent: this.context.userAgent,
      mcpMethod: this.context.mcpMethod,
      tool: this.context.tool,
      requestId,
    };

    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: "GET",
        headers,
      });
    } catch (error) {
      logApiCall(
        "error",
        {
          ...baseLogFields,
          ms: Date.now() - started,
          error: redactSecrets(String(error), secretsToRedact).slice(0, 500),
        },
        secretsToRedact,
      );
      throw error;
    }

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const level: LogLevel =
        response.status >= 500 ? "error" : response.status >= 400 ? "warn" : "log";
      logApiCall(
        level,
        {
          ...baseLogFields,
          status: response.status,
          ms: Date.now() - started,
          body: redactSecrets(body, secretsToRedact).slice(0, 500),
        },
        secretsToRedact,
      );
      const safeBodyForClient = internalSecret
        ? redactLiteralSecrets(body, [internalSecret])
        : body;
      throw new Error(
        `API request failed: ${response.status} ${response.statusText}${
          safeBodyForClient ? ` — ${safeBodyForClient}` : ""
        }`
      );
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch (error) {
      logApiCall(
        "error",
        {
          ...baseLogFields,
          status: response.status,
          ms: Date.now() - started,
          error: redactSecrets(String(error), secretsToRedact).slice(0, 500),
        },
        secretsToRedact,
      );
      throw error;
    }

    logApiCall(
      "log",
      {
        ...baseLogFields,
        status: response.status,
        ms: Date.now() - started,
        ...summarize(json, secretsToRedact),
      },
      secretsToRedact,
    );
    return stripNulls(json) as ResponseData<P>;
  }

  // Convenience methods for specific endpoints
  async getAmazonProduct(params?: QueryParams<"/api/amazon/product">) {
    return this.get("/api/amazon/product", params);
  }

  async getAmazonProductVariants(
    params?: QueryParams<"/api/amazon/product/variants">
  ) {
    return this.get("/api/amazon/product/variants", params);
  }

  async getAmazonProductStock(
    params?: QueryParams<"/api/amazon/product/stock">
  ) {
    return this.get("/api/amazon/product/stock", params);
  }

  async getAmazonProductSales(
    params?: QueryParams<"/api/amazon/product/sales">
  ) {
    return this.get("/api/amazon/product/sales", params);
  }

  async searchAmazonProducts(params: QueryParams<"/api/amazon/search">) {
    return this.get("/api/amazon/search", params);
  }

  async getAmazonAutocomplete(params: QueryParams<"/api/amazon/autocomplete">) {
    return this.get("/api/amazon/autocomplete", params);
  }

  async getAmazonCategories(params?: QueryParams<"/api/amazon/categories">) {
    return this.get("/api/amazon/categories", params);
  }

  async getAmazonCategory(params: QueryParams<"/api/amazon/category">) {
    return this.get("/api/amazon/category", params);
  }

  async getAmazonSeller(params: QueryParams<"/api/amazon/seller">) {
    return this.get("/api/amazon/seller", params);
  }

  async getAmazonAuthor(params: QueryParams<"/api/amazon/author">) {
    return this.get("/api/amazon/author", params);
  }

  async getAmazonDeals(params?: QueryParams<"/api/amazon/deals">) {
    return this.get("/api/amazon/deals", params);
  }

  async getAmazonGtinFromAsin(
    params: QueryParams<"/api/amazon/product/gtin-from-asin">
  ) {
    return this.get("/api/amazon/product/gtin-from-asin", params);
  }

  async getAmazonAsinFromGtin(
    params: QueryParams<"/api/amazon/product/asin-from-gtin">
  ) {
    return this.get("/api/amazon/product/asin-from-gtin", params);
  }

  async getAmazonProductOffers(
    params?: QueryParams<"/api/amazon/product/offers">
  ) {
    return this.get("/api/amazon/product/offers", params);
  }

  async getAmazonBestSellers(params?: QueryParams<"/api/amazon/bestsellers">) {
    return this.get("/api/amazon/bestsellers", params);
  }

  async getAmazonBestSellerCategories(
    params?: QueryParams<"/api/amazon/bestseller-categories">
  ) {
    return this.get("/api/amazon/bestseller-categories", params);
  }
}

// Factory function to create client with current API key and request context
export function createApiClient(
  apiKey: string,
  context?: Partial<RequestContext>
): CanopyApiClient {
  return new CanopyApiClient(apiKey, context);
}
