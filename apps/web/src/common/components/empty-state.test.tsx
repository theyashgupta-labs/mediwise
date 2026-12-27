/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { Inbox } from "lucide-react";
import { expect, test } from "vitest";
import { EmptyState } from "./empty-state";

test("an empty state can title a page or a section", () => {
  const props = { icon: Inbox, title: "Empty inbox", body: "No items" };
  const view = render(<EmptyState {...props} heading="h1" />);
  try {
    expect(screen.getByRole("heading", { level: 1, name: props.title })).toBeTruthy();
    view.rerender(<EmptyState {...props} />);
    expect(screen.getByRole("heading", { level: 2, name: props.title })).toBeTruthy();
  } finally {
    view.unmount();
  }
});
