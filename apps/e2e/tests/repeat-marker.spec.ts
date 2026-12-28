import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { createMember, readReport } from "./report-setup";

/** Keep the text layer above the PDF reader's 100 non-space character threshold. */
function labPdf() {
  const lines = [
    "Made-up Labs",
    "Lab ID : CBC/2031",
    "Collection Date : 01/Mar/2025",
    "Complete blood count - differential white cell count",
    "Test name   Result   Unit",
    "Neutrophils 0.8 10^3/uL",
    "Absolute neutrophil count 12 10^3/uL",
  ];
  const stream = [
    "BT /F1 12 Tf 50 750 Td 20 TL",
    ...lines.map((line) => `(${line}) Tj T*`),
    "ET",
    "",
  ].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] " +
      "/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f "];
  for (const [index, object] of objects.entries()) {
    offsets.push(String(pdf.length).padStart(10, "0") + " 00000 n ");
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const start = pdf.length;
  pdf += `xref\n0 ${offsets.length}\n${offsets.join("\n")}\n`;
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}

test("both risk counts appear and the more distant value leads Move first", async ({ page }) => {
  const { token, profileId } = await createMember(page, 1, {
    name: "Repeat Member",
    dateOfBirth: "1990-04-12",
    sex: "male",
  });
  const path = test.info().outputPath("repeat-marker.pdf");
  await writeFile(path, labPdf());
  const reportId = await readReport(token, profileId, path);
  await page.evaluate((id) => localStorage.setItem("activeProfileId", id), profileId);

  const duplicateKeys: string[] = [];
  page.on("console", (message) => {
    if (/same key|duplicate key|unique ["']?key/i.test(message.text())) {
      duplicateKeys.push(message.text());
    }
  });
  await page.goto(`/reports/${reportId}`);
  await expect(page.getByTestId("report-done")).toBeVisible();
  await expect(page.locator("#verdict")).toContainText(
    "Absolute neutrophil count is the one to move first",
  );
  const value = (reading: number) => page.getByText(`${reading}10^3/µL`, { exact: true });
  const first = page.locator('section[aria-labelledby="move-first"]').getByRole("link").first();
  await expect(first).toContainText("Absolute neutrophil count");
  await expect(first.locator(value(12))).toBeVisible();
  await expect(first).not.toContainText("0.8");

  await page.locator("details#markers > summary").click();
  await page.getByTestId("marker-filter-risk").click();
  const rows = page.getByTestId("marker-row-neutrophils_abs");
  await expect(rows).toHaveCount(2);
  for (const reading of [0.8, 12]) {
    const row = rows.filter({ has: value(reading) });
    await expect(row).toBeVisible();
    await expect(row.getByText("Risk", { exact: true })).toBeVisible();
  }
  expect(duplicateKeys).toEqual([]);
});
