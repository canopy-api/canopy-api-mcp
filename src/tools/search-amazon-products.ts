import { z } from "zod";
import { type InferSchema, type ToolMetadata, type ToolExtraArguments } from "xmcp";
import { createApiClient } from "../api-client";
import { getApiKey } from "../lib/api-key";
import { getRequestContext } from "../lib/request-context";
import { domainParam } from "../lib/domains";
import { sortParam } from "../lib/sort";
import { widgetToolMeta } from "../lib/widget-meta";

export const schema = {
  searchTerm: z.string().describe("The search term for fetching search results"),
  domain: domainParam("The domain for fetching search results data, defaults to US"),
  categoryId: z.string().optional().describe("An optional category ID used to filter search results"),
  page: z.number().optional().describe("The page number requested for product results"),
  limit: z.number().optional().describe("Optionally limit the products results, typically between 20-40 results"),
  minPrice: z.number().optional().describe("Minimum price filter"),
  maxPrice: z.number().optional().describe("Maximum price filter"),
  conditions: z.string().optional().describe("Product conditions (NEW, USED, RENEWED) - comma separated"),
  sort: sortParam(),
};

export const metadata: ToolMetadata = {
  name: "search_amazon_products",
  description: "Search for Amazon products with filters and sorting options.",
  annotations: {
    title: "Search Amazon Products",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
  _meta: widgetToolMeta("search", "Searching Amazon…", "Found Amazon products"),
};

export default async function searchAmazonProducts(params: InferSchema<typeof schema>, extra: ToolExtraArguments) {
  const client = createApiClient(getApiKey(extra), getRequestContext(extra, metadata.name));
  const data = await client.searchAmazonProducts(params);
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

import { productResultSchema, pageInfoSchema, couponSchema } from "../lib/output-schemas";

export const outputSchema = {
  data: z.looseObject({
    amazonProductSearchResults: z
      .looseObject({
        availableRefinements: z
          .array(
            z.looseObject({
              name: z.string().optional(),
              options: z.array(z.looseObject({ name: z.string().optional() })).optional(),
            }),
          )
          .optional(),
        productResults: z
          .looseObject({
            results: z
              .array(
                productResultSchema.extend({
                  coupon: couponSchema.optional(),
                }),
              )
              .optional(),
            pageInfo: pageInfoSchema.optional(),
          })
          .optional(),
      })
      .optional(),
  }),
};
