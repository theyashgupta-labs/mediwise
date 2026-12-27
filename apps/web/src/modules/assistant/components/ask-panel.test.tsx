/** @vitest-environment jsdom */
import { render, screen, waitFor } from "@testing-library/react";
import { expect, test } from "vitest";
import { SheetTitle } from "@/components/ui/sheet";
import { AskPanel } from "./ask-panel";

test("the chat can return focus to another button instead of the launcher", async () => {
  const page = (open: boolean) => (
    <>
      <button>Question</button>
      <AskPanel
        open={open}
        trigger={<button>Launch</button>}
        onOpenChange={() => undefined}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          question.focus();
        }}
      >
        <SheetTitle>Chat</SheetTitle>
      </AskPanel>
    </>
  );
  const view = render(page(false));
  const question = screen.getByRole("button", { name: "Question" });
  try {
    view.rerender(page(true));
    expect(screen.getByRole("dialog", { name: "Chat" })).toBeTruthy();
    view.rerender(page(false));
    await waitFor(() => expect(document.activeElement).toBe(question));
  } finally {
    view.unmount();
  }
});
