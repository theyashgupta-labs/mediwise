/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { AskThread } from "./ask-thread";

afterEach(cleanup);

test("a pending question names the user for a screen reader", () => {
  const question = "What changed in my latest report?";
  render(<AskThread items={[]} pending={question} onFact={vi.fn()} onFlag={vi.fn()} />);
  expect(screen.getByText(question).textContent).toBe(`You: ${question}`);
});
