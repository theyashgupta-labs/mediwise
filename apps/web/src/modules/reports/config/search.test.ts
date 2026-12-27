import { expect, test } from "vitest";
import { validateReportSearch } from "./search";

test("only supported marker filters survive the search params", () => {
  expect(validateReportSearch({ show: "risk" })).toEqual({ show: "risk" });
  expect(validateReportSearch({ show: "optimal" })).toEqual({ show: "optimal" });
  expect(validateReportSearch({ show: "all" })).toEqual({});
  expect(validateReportSearch({ show: "attention" })).toEqual({});
  expect(validateReportSearch({})).toEqual({});
});
