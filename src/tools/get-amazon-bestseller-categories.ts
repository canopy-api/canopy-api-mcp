import { z } from "zod";
import { type InferSchema, type ToolMetadata, type ToolExtraArguments } from "xmcp";
import { createApiClient } from "../api-client";
import { getApiKey } from "../lib/api-key";
import { getRequestContext } from "../lib/request-context";
import { domainParam } from "../lib/domains";

export const schema = {
  domain: domainParam("The domain for fetching best seller categories, defaults to US"),
};

export const metadata: ToolMetadata = {
  name: "get_amazon_bestseller_categories",
  description: "Get the list of Amazon best seller categories. Useful for discovering categoryIds to pass to get_amazon_bestsellers.",
  annotations: {
    title: "Get Amazon Best Seller Categories",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
};

export default async function getAmazonBestSellerCategories(params: InferSchema<typeof schema>, extra: ToolExtraArguments) {
  const client = createApiClient(getApiKey(extra), getRequestContext(extra, metadata.name));
  const data = await client.getAmazonBestSellerCategories(params);
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

export const outputSchema = {
  data: z.looseObject({
    amazonBestSellerCategories: z
      .looseObject({
        categories: z
          .array(
            z.looseObject({
              id: z.string().nullable().optional().describe("Category ID for get_amazon_bestsellers"),
              name: z.string().nullable().optional(),
              url: z.string().nullable().optional(),
            }),
          )
          .optional(),
      })
      .optional(),
  }),
};
