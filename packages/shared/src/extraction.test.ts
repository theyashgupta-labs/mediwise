import { expect, test } from "vitest";
import { extractedReportSchema } from "./extraction";

const marker = { rawName: "Sample", value: 1, pageIndex: 0 };
const markers = [marker];

test.each(["ageYears", "ageMonths", "ageDays"])(
  "patient %s accepts zero and fractions but refuses negative ages",
  (field) => {
    const parseAge = (age: number) =>
      extractedReportSchema.safeParse({ markers, patient: { [field]: age } });

    expect(parseAge(0).data?.patient).toEqual({ [field]: 0 });
    expect(parseAge(0.5).data?.patient).toEqual({ [field]: 0.5 });
    expect(parseAge(-1).success).toBe(false);
  },
);

test("a page index starts at zero and must be an integer", () => {
  const parsePage = (pageIndex: number) =>
    extractedReportSchema.safeParse({ markers: [{ ...marker, pageIndex }] });

  expect(parsePage(0).success).toBe(true);
  expect(parsePage(-1).success).toBe(false);
  expect(parsePage(0.5).success).toBe(false);
});

test("a marker keeps negative results and negative reference bounds", () => {
  const result = { ...marker, value: -2, referenceLow: -3, referenceHigh: -1 };
  expect(extractedReportSchema.parse({ markers: [result] }).markers).toEqual([result]);
});

test("a marker value accepts printed text or a number and refuses a boolean", () => {
  const printed = { ...marker, value: " <5 " };
  expect(extractedReportSchema.parse({ markers: [printed, marker] }).markers).toEqual([
    { ...marker, value: "<5" },
    marker,
  ]);
  const invalid = { markers: [{ ...marker, value: false }] };
  expect(extractedReportSchema.safeParse(invalid).success).toBe(false);
});

test.each(["collectedAt", "reportedAt"])("%s requires a valid ISO date", (field) => {
  const parseDate = (date: string) => extractedReportSchema.safeParse({ markers, [field]: date });

  expect(parseDate("2024-02-29").success).toBe(true);
  expect(parseDate("2024-02-30").success).toBe(false);
  expect(parseDate("29/02/2024").success).toBe(false);
});

test("an extracted report requires markers", () => {
  expect(extractedReportSchema.safeParse({}).success).toBe(false);
});

test.each(["rawName", "value", "pageIndex"])("each marker requires %s", (field) => {
  const input = { markers: [{ ...marker, [field]: undefined }] };
  expect(extractedReportSchema.safeParse(input).success).toBe(false);
});

test.each([
  ["H", false],
  ["", false],
  ["  ", false],
  ["high", true],
  ["low", true],
  ["abnormal", true],
] as const)("the marker flag %j has validation success %s", (flag, valid) => {
  expect(extractedReportSchema.safeParse({ markers: [{ ...marker, flag }] }).success).toBe(valid);
});

test.each(["rawName", "panel", "value", "unit", "referenceText"])(
  "marker %s needs at least one character after trimming",
  (field) => {
    const input = (text: string) => ({ markers: [{ ...marker, [field]: text }] });
    expect(extractedReportSchema.parse(input(" X "))).toEqual(input("X"));
    expect(extractedReportSchema.safeParse(input("  ")).success).toBe(false);
  },
);

test.each([
  ["lab", "name"],
  ["lab", "location"],
  ["patient", "name"],
  ["patient", "sex"],
])("%s %s needs at least one character after trimming", (group, field) => {
  const input = (text: string) => ({ markers, [group]: { [field]: text } });
  expect(extractedReportSchema.parse(input(" X "))).toEqual(input("X"));
  expect(extractedReportSchema.safeParse(input("  ")).success).toBe(false);
});

test("report notes need at least one character after trimming", () => {
  expect(extractedReportSchema.parse({ markers, notes: " X " }).notes).toBe("X");
  expect(extractedReportSchema.safeParse({ markers, notes: "  " }).success).toBe(false);
});
