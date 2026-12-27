/** @vitest-environment jsdom */
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "@/test/messages";
import { renderInApp, resetApp } from "@/test/render-app";
import { SharedFilesPrompt } from "./shared-files-prompt";

afterEach(resetApp);

const upload = messages.en.reports.upload;

async function showPrompt(names: string[]) {
  const files = names.map((name) => new File(["report"], name));
  const onAdd = vi.fn();
  const onRemove = vi.fn();
  await renderInApp(
    <SharedFilesPrompt files={files} uploading={false} onAdd={onAdd} onRemove={onRemove} />,
  );
  return { onAdd, onRemove };
}

test("the prompt shows each file name and waits for Add", async () => {
  const longName = `${"a".repeat(240)}.pdf`;
  const { onAdd, onRemove } = await showPrompt([longName, "second.pdf"]);
  expect(screen.getByText(upload.sharedPrompt(2))).toBeTruthy();
  expect(
    screen.getByText(upload.sharedPrompt(2)).closest("section")?.hasAttribute("data-card"),
  ).toBe(true);
  expect(screen.getByText(longName)).toBeTruthy();
  expect(screen.getByText("second.pdf")).toBeTruthy();
  expect(onAdd).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: upload.addShared }));
  expect(onAdd).toHaveBeenCalledTimes(1);
  expect(onRemove).not.toHaveBeenCalled();
});

test("Remove discards a single file without adding it", async () => {
  const { onAdd, onRemove } = await showPrompt(["one.pdf"]);
  expect(screen.getByText(upload.sharedPrompt(1))).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: upload.removeShared }));
  expect(onRemove).toHaveBeenCalledTimes(1);
  expect(onAdd).not.toHaveBeenCalled();
});

test("an empty share shows no prompt", async () => {
  await showPrompt([]);
  expect(screen.queryByText(upload.sharedPrompt(0))).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});
