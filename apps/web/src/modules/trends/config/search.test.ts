import { expect, test } from "vitest";
import { validateTrendsSearch } from "./search";

test("the Trends filters come from the URL, and an unknown value drops out", () => {
  expect(
    validateTrendsSearch({
      category: "lipids",
      direction: "worsening",
      status: "watch",
      sort: "name",
    }),
  ).toEqual({ category: "lipids", direction: "worsening", status: "watch", sort: "name" });
  expect(
    validateTrendsSearch({ direction: "down", status: "unknown", sort: "change", category: "" }),
  ).toEqual({ category: undefined, direction: undefined, status: undefined, sort: undefined });
});
