/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { AskLauncher } from "./ask-launcher";

afterEach(cleanup);

test("the Ask launcher stays solid on hover", () => {
  render(<AskLauncher />);
  const launcher = screen.getByRole("button");
  expect(launcher.hasAttribute("data-glass")).toBe(false);
  expect(launcher.hasAttribute("data-card")).toBe(true);
  expect(launcher.classList).toContain("bg-card");
  expect(launcher.classList).toContain("hover:bg-muted");
});
