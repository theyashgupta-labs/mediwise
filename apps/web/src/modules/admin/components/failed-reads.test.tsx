import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { FailedReport } from "../types";
import { FailedReads } from "./failed-reads";

const retryable = {
  id: "retryable",
  createdAt: "2026-10-14T05:00:00.000Z",
  errorClass: "unexpected",
  canRetry: true,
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
  expect(html).toContain("No read failed.");
  expect(html).not.toContain("<button");
  expect(html).not.toContain(notice);
});

test("a retryable report offers a re-read without an upload instruction", () => {
  const html = renderReads([retryable]);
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
