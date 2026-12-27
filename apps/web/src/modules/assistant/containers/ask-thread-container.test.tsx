/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { messages } from "@/config/messages";
import { familyNetwork, problem, renderInApp, resetApp } from "@/test/render-app";
import { AskThreadContainer } from "./ask-thread-container";

afterEach(resetApp);

test.each(["page", "panel"] as const)(
  "a failed account request uses a heading only on the page (%s)",
  async (variant) => {
    familyNetwork({ "GET /me": () => problem(500) });
    await renderInApp(<AskThreadContainer variant={variant} onProfileSwitch={() => {}} />);
    const message = await screen.findByText(messages.en.assistant.loadError);
    expect(message.tagName).toBe(variant === "page" ? "H1" : "P");
  },
);
