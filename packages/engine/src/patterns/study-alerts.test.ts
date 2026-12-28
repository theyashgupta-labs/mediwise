import { expect, test } from "vitest";
import {
  alertKeys,
  alertLine,
  goneCyst,
  rangeAlertLine,
  writtenSizesToDigits,
} from "./study-alerts.js";

test("a sized resolution stays specific to cysts", () => {
  const line = "The mass of 4 cm has resolved.";
  expect(alertLine([line])).toBe(line);
  expect(alertKeys([line])).toEqual(new Set(["mass"]));
});

test("a range does not take the quote from a printed mass", () => {
  const mass = "Solid mass in the right ovary.";
  const texts = [`Left ovarian cyst reduced from 4 to 2 cm. ${mass}`];
  expect(alertLine(texts)).toBe(mass);
  expect(alertKeys(texts)).toEqual(new Set(["mass"]));
});

test.each([
  ["Left ovarian cyst has reduced since March 2024 to 2 cm.", false],
  ["Left ovarian cyst reduced since 12/03/2025 to 18 mm.", false],
  ["Cyst reduced since March 10 to 2 cm.", false],
  ["Cyst of .5 to 2 cm.", false],
  ["Cyst decreased from 4 to 2 cm.", true],
  ["Cyst reduced from 110 to 25 mm.", true],
  ["Cyst size:-45 to 20 mm.", true],
  ["Cyst measures 3.5 to 4 cm.", true],
  ["Cyst measures 4.5 or 2 cm.", true],
  ["Cyst may be 4 to 2 cm.", true],
])("the alert distinguishes sizes from dates in %s", (line, expected) => {
  expect(alertLine([line]) ?? rangeAlertLine([line])).toBe(expected ? line : undefined);
});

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
  if (path.startsWith("range")) rangeAlertLine(["Cyst of " + text]);
  else goneCyst.test(writtenSizesToDigits(text));
  expect(Date.now() - start).toBeLessThan(2000);
});
