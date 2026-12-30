/** @vitest-environment jsdom */
import { setLocale } from "@/common/hooks/use-locale";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { expect, test } from "vitest";
import {
  Dialog,
  DialogContent as DefaultDialog,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Sheet,
  SheetContent as DefaultSheet,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { DialogContent, SheetContent } from "./overlay-content";

for (const [Root, Title, Default, Content, Trigger] of [
  [Dialog, DialogTitle, DefaultDialog, DialogContent, DialogTrigger],
  [Sheet, SheetTitle, DefaultSheet, SheetContent, SheetTrigger],
] as const) {
  test(`${Root.name} preserves the English close button and localizes it unless hidden`, async () => {
    const view = render(
      <Root open>
        <Default aria-describedby={undefined}>
          <Title>Title</Title>
        </Default>
      </Root>,
    );
    const original = screen.getByRole("button", { name: "Close" });
    original.classList.remove("focus-visible:ring-ring/50");
    original.classList.add("focus-visible:ring-ring");
    const markup = original.outerHTML;
    view.unmount();
    const wrapped = (showCloseButton?: boolean) => (
      <Root open>
        <Content aria-describedby={undefined} showCloseButton={showCloseButton}>
          <Title>Title</Title>
        </Content>
      </Root>
    );
    const overlay = render(wrapped());
    try {
      const close = screen.getByRole("button", { name: "Close" });
      expect(close.classList).toContain("focus-visible:ring-ring");
      expect(close.outerHTML).toBe(markup);
      await setLocale("hi");
      expect(await screen.findByRole("button", { name: "बंद करें" })).toBeTruthy();
      overlay.rerender(wrapped(false));
      expect(screen.queryByRole("button")).toBeNull();
    } finally {
      overlay.unmount();
      await setLocale("en");
    }
  });

  test(`${Root.name} without a trigger gives focus back to the button that opened it`, async () => {
    function Opener() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open</button>
          <Root open={open} onOpenChange={setOpen}>
            <Content aria-describedby={undefined}>
              <Title>Title</Title>
            </Content>
          </Root>
        </>
      );
    }
    const view = render(<Opener />);
    try {
      const opener = screen.getByRole("button", { name: "Open" });
      opener.focus();
      fireEvent.click(opener);
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(opener));
    } finally {
      view.unmount();
    }
  });

  test.each(["removed", "disabled", "absent"])(
    `${Root.name} focuses main when the opener is %s`,
    async (state) => {
      const page = (open: boolean, closed = false) => (
        <main id="content" tabIndex={-1}>
          {state !== "absent" && !(closed && state === "removed") && (
            <button disabled={closed}>Open</button>
          )}
          <Root open={open}>
            <Content aria-describedby={undefined}>
              <Title>Title</Title>
            </Content>
          </Root>
        </main>
      );
      const view = render(page(false));
      try {
        const main = screen.getByRole("main");
        if (state !== "absent") screen.getByRole("button", { name: "Open" }).focus();
        view.rerender(page(true));
        expect(screen.getByRole("dialog", { name: "Title" })).toBeTruthy();
        view.rerender(page(false, true));
        await waitFor(() => expect(document.activeElement).toBe(main));
      } finally {
        view.unmount();
      }
    },
  );

  test(`${Root.name} gives focus to its trigger when a click did not focus it, as in Safari`, async () => {
    const view = render(
      <>
        <button>Elsewhere</button>
        <Root>
          <Trigger>Open</Trigger>
          <Content aria-describedby={undefined}>
            <Title>Title</Title>
          </Content>
        </Root>
      </>,
    );
    try {
      screen.getByRole("button", { name: "Elsewhere" }).focus();
      const trigger = screen.getByRole("button", { name: "Open" });
      fireEvent.click(trigger);
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    } finally {
      view.unmount();
    }
  });
}
