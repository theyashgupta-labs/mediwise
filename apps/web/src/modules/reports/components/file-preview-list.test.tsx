/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { messages } from "@/test/messages";
import { FilePreviewList } from "./file-preview-list";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Harness() {
  const [files, setFiles] = useState(() =>
    ["first.pdf", "second.pdf", "third.pdf"].map(
      (name) => new File(["sample"], name, { type: "application/pdf" }),
    ),
  );
  return (
    <TooltipProvider>
      <FilePreviewList
        files={files}
        progress={[]}
        photoFlags={[]}
        uploading={false}
        onRemove={(index) => setFiles(files.filter((_, i) => i !== index))}
      />
    </TooltipProvider>
  );
}

test.each([
  ["second.pdf", "third.pdf"],
  ["first.pdf", "second.pdf"],
  ["third.pdf", "second.pdf"],
])("removing %s focuses the Remove button for %s", async (removed, target) => {
  const { remove } = messages.en.reports.upload;
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: remove(removed) }));
  expect(screen.queryByText(removed)).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: remove(target) }));
});
