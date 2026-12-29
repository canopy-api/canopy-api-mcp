import { z } from "zod";
import { type InferSchema, type ToolMetadata, type ToolExtraArguments } from "xmcp";
import { createApiClient } from "../api-client";
import { getApiKey } from "../lib/api-key";
import { getRequestContext } from "../lib/request-context";
import { domainParam } from "../lib/domains";
import { sortParam } from "../lib/sort";

export const schema = {
  categoryId: z.string().describe("The category ID, typically a number but may also be a string in certain cases"),
  domain: domainParam("The domain for fetching product category data, defaults to US"),
  page: z.number().optional().describe("The page number requested for product results"),
  sort: sortParam(),
};

export const metadata: ToolMetadata = {
  name: "get_amazon_category",
  description: "Get detailed information about a specific Amazon category including products and subcategories.",
  annotations: {
    title: "Get Amazon Category Information",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
};

export default async function getAmazonCategory(params: InferSchema<typeof schema>, extra: ToolExtraArguments) {
  const client = createApiClient(getApiKey(extra), getRequestContext(extra, metadata.name));
  const data = await client.getAmazonCategory(params);
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

import { categoryRefSchema, productResultSchema, pageInfoSchema } from "../lib/output-schemas";

export const outputSchema = {
  data: z.looseObject({
    amazonProductCategory: z
      .looseObject({
        id: z.string().optional(),
        name: z.string().optional(),
        url: z.string().optional(),
        breadcrumbPath: z.string().optional(),
        subcategories: z.array(categoryRefSchema).optional(),
        productResults: z
          .looseObject({
            results: z.array(productResultSchema).optional(),
            pageInfo: pageInfoSchema.optional(),
          })
          .optional(),
      })
      .optional(),
  }),
};
