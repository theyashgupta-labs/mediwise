import type { Catalog } from ".";
import { yearReview } from "./en/year-review";

export function yearReviewMessages(catalog: Catalog) {
  return "yearReview" in catalog ? catalog.yearReview : yearReview;
}
