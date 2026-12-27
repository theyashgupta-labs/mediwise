/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ErrorState } from "./error-state";

afterEach(cleanup);

test("only a page error uses the message as its heading", () => {
  const props = { message: "The list did not load.", onRetry: vi.fn() };
  const view = render(<ErrorState {...props} level={1} />);
  expect(screen.getByRole("heading", { level: 1, name: props.message })).toBeTruthy();
  view.rerender(<ErrorState {...props} />);
  expect(screen.getByText(props.message).tagName).toBe("P");
});
