import { expect, test } from "vitest";
import { alertKeys, alertLine, largestMm, writtenSizesToDigits } from "./study-alerts.js";

const gone = "The cyst of 4 cm is no longer seen.";

test.each([
  gone,
  `${gone} No free fluid.`,
  "cyst of four cm has resolved",
  "The cyst of four cm is not seen now.",
  "4 cm cyst in the right ovary has resolved.",
  "The previously seen right ovarian cyst measuring 4 x 3 cm has completely disappeared.",
  "Impression: Left renal cysts of forty millimetres are not seen now.",
  "The 4 cm cyst is no longer visible. No free fluid.",
])("a clear report gives no alert for %j", (line) => {
  expect(alertLine([line])).toBeUndefined();
  expect(alertKeys([line])).toEqual(new Set());
});

test.each([
  "has partially resolved.",
  "is no longer seen due to bowel gas.",
  "is no longer seen\ndue to bowel gas.",
  "has almost resolved.",
  "has likely resolved.",
  "has not resolved.",
  "is not seen.",
  "has resolved but a second cyst remains.",
  "has resolved. A second cyst remains.",
  "has resolved. Review advised.",
])("the report retains the alert when the cyst of 4 cm %s", (ending) => {
  const line = "The cyst of 4 cm " + ending;
  expect(alertLine([line])).toBe(line.split(/\n|(?<=\.) /)[0]);
  expect(alertKeys([line])).toEqual(new Set(["cyst"]));
});

test.each([
  "A 5 cm one is seen now.",
  "Another is seen in the liver.",
  "A similar cyst.",
  "Small cyst.",
  "It measures thirty mm.",
  "The cyst of 4 cm is no longer seen\ndue to bowel gas.",
  "The cyst of 4 cm has resolved\npartially.",
  "The cyst of 4 cm is no longer seen\nbecause the view is limited.",
])("findings keep the alert for %j", (detail) => {
  expect(alertLine([gone], detail)).toBe(gone);
  expect(alertKeys([gone], detail)).toEqual(new Set(["cyst"]));
});

test("a sized resolution stays specific to cysts", () => {
  const line = "The mass of 4 cm has resolved.";
  expect(alertLine([line])).toBe(line);
  expect(alertKeys([line])).toEqual(new Set(["mass"]));
});

test("clear findings and unrelated small measurements allow the alert to stop", () => {
  expect(alertLine([gone, "No cyst."], "No cyst. It measures 29 mm.")).toBeUndefined();
});

test.each(["four to two cm", "four or two cm", "4 to 2 cm", "2 to 4 cm"])(
  "the larger end of %s counts",
  (size) => {
    const line = "Cyst of " + size;
    expect(largestMm(writtenSizesToDigits(size))).toBe(40);
    expect(alertLine([line])).toBe(line);
  },
);

test.each(["maximum point five cm", "two decimal five cm"])(
  "the alert still reads the final size in %s",
  (size) => {
    const line = "Cyst of " + size;
    expect(alertLine([line])).toBe(line);
  },
);

test.each([
  ["before", "4 x ".repeat(5000) + "4 cm cyst has resolved"],
  ["after", "Cyst measuring " + "4 x ".repeat(5000) + "4 cm has resolved partly"],
  ["range", "Cyst of " + "4 to ".repeat(4000) + "2 cm"],
  ["findings", "9".repeat(20_000) + " to 2 cm"],
])("the %s path handles 20,000 characters in under 2 seconds", (path, text) => {
  const start = Date.now();
  if (path === "findings") alertLine([gone], text);
  else alertLine([text]);
  expect(Date.now() - start).toBeLessThan(2000);
});
