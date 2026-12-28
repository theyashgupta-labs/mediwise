/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { renderWithRouter, resetApp } from "@/test/render-app";
import { ConsentPrompt } from "./consent-prompt";

afterEach(resetApp);

function render(permissionNames: string[], guardianNames: string[]) {
  renderWithRouter(
    <ConsentPrompt
      permissionNames={permissionNames}
      guardianNames={guardianNames}
      confirming={false}
      onConfirm={() => {}}
    />,
  );
}

test("the prompt names every profile that waits for a tick and starts with Confirm disabled", () => {
  render(["Asha", "Ravi"], ["Meera"]);
  expect(document.body.textContent).toContain(
    "I have the permission of Asha and Ravi to add their reports.",
  );
  expect(document.body.textContent).toContain("I am the parent or guardian of Meera.");
  expect(screen.getByRole("button", { name: "Confirm" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("link", { name: "Profiles" }).getAttribute("href")).toBe("/profiles");
});

test("the prompt shows no guardian line when no child profile waits for one", () => {
  render(["Asha"], []);
  expect(document.body.textContent).not.toContain("guardian");
  expect(screen.getByRole("link", { name: "Profiles" }).getAttribute("href")).toBe("/profiles");
});
