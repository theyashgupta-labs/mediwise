import { expect, test } from "vitest";
import { errorClassLabels, formatCreditChange, formatCredits } from "./admin";

test.each([
  ["replaced", "Replaced by another upload"],
  ["page_too_long", "Page text too long"],
  ["page_limit", "Report exceeds 100 pages"],
  ["month_limit", "30-day read limit reached"],
  ["claude_on_hold", "Claude put the organization on hold"],
  ["claude_key", "Claude refused the API key or its access"],
  ["claude_billing", "Claude billing or usage limit problem"],
])("failed reads show the %s error as '%s'", (errorClass, label) => {
  expect(errorClassLabels[errorClass]).toBe(label);
});

test("a credit change shows its sign, and a credit total shows its unit", () => {
  expect(formatCreditChange(5)).toBe("+5");
  expect(formatCreditChange(-1)).toBe("-1");
  expect(formatCredits(-1)).toBe("1 credit");
  expect(formatCredits(25)).toBe("25 credits");
});
