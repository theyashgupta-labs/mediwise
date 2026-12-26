import { reportMimes, type ReportMime } from "@mediwise/shared";
import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { matchesReportSignature } from "./reports.signature.js";

const signatures: Record<ReportMime, Buffer> = {
  "application/pdf": Buffer.from("%PDF-"),
  "image/jpeg": Buffer.from([0xff, 0xd8, 0xff]),
  "image/png": Buffer.from("89504e470d0a1a0a", "hex"),
  "image/webp": Buffer.from("RIFF1234WEBP"),
};

test.each(reportMimes)("%s requires its full signature and rejects HEIC", async (mime) => {
  const header = signatures[mime];
  const heic = await readFile(new URL("../../../fixtures/heic/photo.heic", import.meta.url));
  expect(matchesReportSignature(mime, header)).toBe(true);
  expect(matchesReportSignature(mime, header.subarray(0, -1))).toBe(false);
  expect(matchesReportSignature(mime, heic)).toBe(false);
});

test("the PDF signature must fit within the first 1024 bytes", () => {
  const pdf = (offset: number) => Buffer.from(" ".repeat(offset) + "%PDF-");
  expect(matchesReportSignature("application/pdf", pdf(1019))).toBe(true);
  expect(matchesReportSignature("application/pdf", pdf(1020))).toBe(false);
});

test("a RIFF audio file is not WebP and unknown types never match", () => {
  expect(matchesReportSignature("image/webp", Buffer.from("RIFF1234WAVE"))).toBe(false);
  expect(matchesReportSignature("image/heic", signatures["image/jpeg"])).toBe(false);
});
