import { z } from "zod";
import { type InferSchema, type ToolMetadata, type ToolExtraArguments } from "xmcp";
import { createApiClient } from "../api-client";
import { getApiKey } from "../lib/api-key";
import { getRequestContext } from "../lib/request-context";
import { domainParam } from "../lib/domains";

export const schema = {
  asin: z.string().optional().describe("The ASIN for a product (e.g. B01HY0JA3G)"),
  url: z.string().optional().describe("The Amazon URL for a product"),
  gtin: z.string().optional().describe("The GTIN (ISBN, UPC or EAN code) for a product"),
  domain: domainParam("The domain for fetching product data, defaults to US"),
};

export const metadata: ToolMetadata = {
  name: "get_amazon_product_sales",
  description: "Fetch sales estimates for an Amazon product by ASIN, URL, or GTIN.",
  annotations: {
    title: "Get Amazon Product Sales Estimates",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
};

export default async function getAmazonProductSales(params: InferSchema<typeof schema>, extra: ToolExtraArguments) {
  const client = createApiClient(getApiKey(extra), getRequestContext(extra, metadata.name));
  const data = await client.getAmazonProductSales(params);
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

export const outputSchema = {
  data: z.looseObject({
    amazonProduct: z
      .looseObject({
        salesEstimate: z
          .looseObject({
            weeklyUnitSales: z.number().optional(),
            monthlyUnitSales: z.number().optional(),
            annualUnitSales: z.number().optional(),
          })
          .optional(),
      })
      .optional(),
  }),
};
