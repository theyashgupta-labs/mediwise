/** @vitest-environment jsdom */
import { cleanup, isInaccessible, render, screen, within } from "@testing-library/react";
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
