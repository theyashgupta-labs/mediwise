/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { RemoveProfileDialog } from "./remove-profile-dialog";

afterEach(cleanup);

function Harness({ pending, error }: { pending: boolean; error?: string }) {
  const [open, setOpen] = useState(true);
  return (
    <RemoveProfileDialog
      name={open ? "Sam" : undefined}
      removing={pending}
      error={error}
      onConfirm={vi.fn()}
      onOpenChange={setOpen}
    />
  );
}

test("Cancel is disabled during profile removal", () => {
  render(<Harness pending />);

  expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
});

test("Escape keeps the dialog open during profile removal", async () => {
  const user = userEvent.setup();
  render(<Harness pending />);

  await user.keyboard("{Escape}");

  expect(screen.queryByRole("dialog")).not.toBeNull();
});

test("an outside click keeps the dialog open during profile removal", async () => {
  const user = userEvent.setup();
  render(<Harness pending />);
  const overlay = document.querySelector('[data-slot="dialog-overlay"]');
  if (!overlay) throw new Error("Missing dialog overlay");

  await user.click(overlay);

  expect(screen.queryByRole("dialog")).not.toBeNull();
});

test("the close button keeps the dialog open during profile removal", async () => {
  const user = userEvent.setup();
  render(<Harness pending />);

  await user.click(screen.getByRole("button", { name: "Close" }));

  expect(screen.queryByRole("dialog")).not.toBeNull();
});

test("the dialog shows the error and Cancel closes it after profile removal fails", async () => {
  const user = userEvent.setup();
  const { rerender } = render(<Harness pending />);

  rerender(<Harness pending={false} error="Request failed" />);

  expect(screen.getByRole("alert").textContent).toBe("Request failed");
  const cancel = screen.getByRole("button", { name: "Cancel" });
  expect(cancel.hasAttribute("disabled")).toBe(false);
  await user.click(cancel);
  expect(screen.queryByRole("dialog")).toBeNull();
});
