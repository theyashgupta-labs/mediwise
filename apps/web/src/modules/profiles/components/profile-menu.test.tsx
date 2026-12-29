/** @vitest-environment jsdom */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { renderWithRouter, resetApp } from "@/test/render-app";
import { ProfileMenu } from "./profile-menu";

afterEach(resetApp);

test.each([
  [1234, "1,234"],
  [-1, "0"],
] as const)("the menu names report credits once for a balance of %i", async (credits, count) => {
  renderWithRouter(
    <TooltipProvider>
      <ProfileMenu
        profiles={[]}
        loadingAccount={false}
        credits={credits}
        signingOut={false}
        onSelect={() => {}}
        onThemeChange={() => {}}
        onSignOut={() => {}}
      />
    </TooltipProvider>,
  );
  expect(screen.queryByRole("menu")).toBeNull();
  const trigger = screen.getByTestId("profile-menu");
  await userEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  const menu = within(await screen.findByRole("menu"));
  const row = menu.getByTestId("menu-credits");
  expect(row.textContent).toBe(`Report credits${count}`);
  expect(row.getAttribute("href")).toBe("/credits");
  expect(menu.getAllByText("Report credits")).toHaveLength(1);
});
