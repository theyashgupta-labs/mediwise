import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { assertReportPageLimit } from "./reports.page-limit.js";

vi.mock("../../lib/storage.js", () => ({
  download: async () => readFile(new URL("../../../fixtures/two-pages.pdf", import.meta.url)),
}));

test("the page limit includes photos and active PDF pages", async () => {
  const photo = { mime: "image/jpeg", storagePath: "photo.jpg", skipReason: null };
  const pdf = { ...photo, mime: "application/pdf", storagePath: "two.pdf" };
  const photos = Array.from({ length: 98 }, () => photo);
  const files = [{ ...pdf, skipReason: "duplicate" }, pdf, ...photos];
  await expect(assertReportPageLimit("owner", "report", files)).resolves.toBeUndefined();
  await expect(assertReportPageLimit("owner", "report", [...files, photo])).rejects.toMatchObject({
    status: 422,
    message: "This report has more than 100 pages. Upload 100 pages or fewer.",
  });
});
