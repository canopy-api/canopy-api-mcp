import { z } from "zod";

/** Sort orders for Amazon search and category product results (mirrors the `sort` enum in the OpenAPI spec). */
export const AMAZON_PRODUCT_RESULTS_SORTS = [
  "FEATURED",
  "MOST_RECENT",
  "PRICE_ASCENDING",
  "PRICE_DESCENDING",
  "AVERAGE_CUSTOMER_REVIEW",
  "BEST_SELLERS",
] as const;

const DEFAULT_SORT_DESCRIPTION =
  'Sort order (FEATURED, MOST_RECENT, PRICE_ASCENDING, PRICE_DESCENDING, AVERAGE_CUSTOMER_REVIEW, BEST_SELLERS). Defaults to FEATURED. BEST_SELLERS corresponds to Amazon\'s "Best Sellers" sort (`exact-aware-popularity-rank`).';

/**
 * The shared `sort` tool parameter for search and category results. Enumerated so clients see the valid sort orders.
 * Some clients send "" for a parameter they leave unset, so an empty string means the default.
 */
export const sortParam = (description = DEFAULT_SORT_DESCRIPTION) =>
  z
    .preprocess(
      (value) => (value === "" ? undefined : value),
      // The default stays inside preprocess: outside it, zod omits it from the published input schema.
      z.enum(AMAZON_PRODUCT_RESULTS_SORTS).optional().default("FEATURED"),
    )
    .describe(description);
