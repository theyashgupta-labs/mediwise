import { expect, test, vi } from "vitest";
import { listRawCountUnits } from "./list-raw-count-units.js";

test("the dry run selects only ids and stored units in one read", async () => {
  const execute = vi.fn().mockResolvedValue([]);
  expect(await listRawCountUnits({ execute })).toEqual([]);
  expect(execute).toHaveBeenCalledTimes(1);
  const query = execute.mock.calls[0]![0];
  expect(query).toMatch(/^SELECT id, report_id AS "reportId", unit\s+FROM public.report_markers/);
  expect(query).not.toMatch(/;|\b(delete|insert|update|drop|truncate|value|raw_name|email)\b/i);
  expect(query).not.toMatch(/\b(printed_unit|status)\b/i);
});
