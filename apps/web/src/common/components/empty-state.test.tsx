/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { Inbox } from "lucide-react";
import { expect, test } from "vitest";
import { EmptyState } from "./empty-state";

test("an empty state can title a page or a section", () => {
  const props = { icon: Inbox, title: "Empty inbox", body: "No items" };
  const view = render(<EmptyState {...props} level={1} />);
  try {
    expect(screen.getByRole("heading", { level: 1, name: props.title })).toBeTruthy();
    expect(screen.getByText(props.body)).toBeTruthy();
    view.rerender(<EmptyState {...props} />);
    expect(screen.getByRole("heading", { level: 2, name: props.title })).toBeTruthy();
    view.rerender(<EmptyState {...props} level={4} />);
    expect(screen.getByRole("heading", { level: 4, name: props.title })).toBeTruthy();
    view.rerender(<EmptyState icon={Inbox} title={props.title} level={1} />);
    expect(view.container.querySelector("p")).toBeNull();
  } finally {
    view.unmount();
  }
});
