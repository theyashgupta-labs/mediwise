/** @vitest-environment jsdom */
import { cleanup, isInaccessible, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { setLocale } from "@/common/hooks/use-locale";
import { messages } from "@/test/messages";
import { DeleteReportDialog } from "./delete-report-dialog";

afterEach(async () => {
  cleanup();
  await setLocale("en");
});

const notice = {
  en: "Saved assistant questions and answers stay until you clear the chat.",
  hi: "जब तक आप चैट साफ़ नहीं करते, सहायक के सहेजे गए सवाल और उत्तर बने रहते हैं।",
};

for (const locale of ["en", "hi"] as const) {
  test.each([
    { state: "idle", deleting: false, error: undefined },
    { state: "deleting", deleting: true, error: undefined },
    { state: "error", deleting: false, error: "Delete failed" },
  ])(`the $state dialog explains saved answers in ${locale}`, async ({ deleting, error }) => {
    await setLocale(locale);
    render(
      <DeleteReportDialog
        open
        assistantOn
        deleting={deleting}
        error={error}
        onConfirm={vi.fn()}
        onOpenChange={vi.fn()}
      />,
    );

    const { title, description } = messages[locale].report.deleteDialog;
    const dialog = screen.getByRole("dialog", {
      name: title,
      description: `${description} ${notice[locale]}`,
    });
    expect(isInaccessible(within(dialog).getByText(notice[locale]))).toBe(false);
  });
}

function Harness({ pending, error }: { pending: boolean; error?: string }) {
  const [open, setOpen] = useState(true);
  return (
    <DeleteReportDialog
      open={open}
      assistantOn
      deleting={pending}
      error={error}
      onConfirm={vi.fn()}
      onOpenChange={setOpen}
    />
  );
}

test("Cancel is disabled during report deletion", () => {
  render(<Harness pending />);

  expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
});

test("Escape keeps the dialog open during report deletion", async () => {
  const user = userEvent.setup();
  render(<Harness pending />);

  await user.keyboard("{Escape}");

  expect(screen.queryByRole("dialog")).not.toBeNull();
});

test("an outside click keeps the dialog open during report deletion", async () => {
  const user = userEvent.setup();
  render(<Harness pending />);
  const overlay = document.querySelector('[data-slot="dialog-overlay"]');
  if (!overlay) throw new Error("Missing dialog overlay");

  await user.click(overlay);

  expect(screen.queryByRole("dialog")).not.toBeNull();
});

test("the close button keeps the dialog open during report deletion", async () => {
  const user = userEvent.setup();
  render(<Harness pending />);

  await user.click(screen.getByRole("button", { name: "Close" }));

  expect(screen.queryByRole("dialog")).not.toBeNull();
});

test("the dialog shows the error and Cancel closes it after report deletion fails", async () => {
  const user = userEvent.setup();
  const { rerender } = render(<Harness pending />);

  rerender(<Harness pending={false} error="Request failed" />);

  expect(screen.getByRole("alert").textContent).toBe("Request failed");
  const cancel = screen.getByRole("button", { name: "Cancel" });
  expect(cancel.hasAttribute("disabled")).toBe(false);
  await user.click(cancel);
  expect(screen.queryByRole("dialog")).toBeNull();
});
