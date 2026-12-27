import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { FailedReport } from "../types";
import { FailedReads } from "./failed-reads";

const retryable = {
  id: "retryable",
  createdAt: "2026-10-14T05:00:00.000Z",
  errorClass: "unexpected",
  canRetry: true,
  failedSteps: [],
};
const deleted = { ...retryable, id: "deleted", canRetry: false };
const notice = "Files deleted. The owner must upload the report again.";

function renderReads(failed: FailedReport[]) {
  return renderToStaticMarkup(
    <FailedReads failed={failed} retryingId={undefined} onRetry={vi.fn()} />,
  );
}

test("an empty list shows no retry or upload instruction", () => {
  const html = renderReads([]);
  expect(html).toContain("No reads or steps failed.");
  expect(html).not.toContain("<button");
  expect(html).not.toContain(notice);
});

test("a retryable report offers a re-read without an upload instruction", () => {
  const html = renderReads([retryable]);
  expect(html).toContain(
    "The 50 newest failed reads and the 50 newest reports with a failed step. Re-read uses the credit of the owner.",
  );
  expect(html).toContain("admin-retry-retryable");
  expect(html).not.toContain(notice);
});

test("a deleted report asks for another upload and has no button", () => {
  const html = renderReads([deleted]);
  expect(html).toContain(notice);
  expect(html).not.toContain("<button");
});

test("only the retryable report in a mixed list offers a re-read", () => {
  const html = renderReads([deleted, retryable]);
  expect(html).toContain(notice);
  expect(html).not.toContain("admin-retry-deleted");
  expect(html).toContain("admin-retry-retryable");
});

test.each<{ failedSteps: FailedReport["failedSteps"] }>([
  { failedSteps: ["narrative"] },
  { failedSteps: ["findings"] },
  { failedSteps: ["narrative", "findings"] },
])("a completed report shows only its failed steps $failedSteps", ({ failedSteps }) => {
  const html = renderReads([{ ...deleted, failedSteps }]);
  expect(html.includes("Narrative step failed")).toBe(failedSteps.includes("narrative"));
  expect(html.includes("Findings step failed")).toBe(failedSteps.includes("findings"));
  expect(html).not.toContain("Unexpected error");
  expect(html).not.toContain("Files deleted");
  expect(html).not.toContain("<button");
});
