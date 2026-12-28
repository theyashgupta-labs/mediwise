import { expect, test } from "vitest";
import { alertKeys, alertLine, goneCyst, largestMm, writtenSizesToDigits } from "./study-alerts.js";

test("a sized resolution stays specific to cysts", () => {
  const line = "The mass of 4 cm has resolved.";
  expect(alertLine([line])).toBe(line);
  expect(alertKeys([line])).toEqual(new Set(["mass"]));
});

test("a range does not take the quote from a printed mass", () => {
  const mass = "Solid mass in the right ovary.";
  expect(alertLine([`Left ovarian cyst reduced from 4 to 2 cm. ${mass}`])).toBe(mass);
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
  ["range", "4 to ".repeat(4000) + "2 cm"],
  ["range digits", "9".repeat(20_000) + " to 2 cm"],
])("the %s path handles 20,000 characters in under 2 seconds", (path, text) => {
  const start = Date.now();
  if (path.startsWith("range")) alertLine(["Cyst of " + text]);
  else goneCyst.test(writtenSizesToDigits(text));
  expect(Date.now() - start).toBeLessThan(2000);
});
