/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { OfflineState } from "./offline-state";

test("the offline heading changes level when it replaces the page", () => {
  const view = render(<OfflineState />);
  try {
    const name = "You are offline";
    expect(screen.getByRole("heading", { name, level: 2 })).toBeTruthy();
    view.rerender(<OfflineState heading="h1" />);
    expect(screen.getByRole("heading", { name, level: 1 })).toBeTruthy();
  } finally {
    view.unmount();
  }
});
