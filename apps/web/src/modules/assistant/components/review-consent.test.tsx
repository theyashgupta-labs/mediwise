/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ReviewConsent } from "./review-consent";

afterEach(cleanup);

test("the checked consent box uses a full-opacity focus ring while pending", () => {
  render(<ReviewConsent pending={true} onAgree={vi.fn()} />);
  const classes = screen.getByRole("checkbox").classList;
  expect(classes).toContain("focus-visible:ring-ring");
  expect(classes).not.toContain("focus-visible:ring-ring/50");
});
