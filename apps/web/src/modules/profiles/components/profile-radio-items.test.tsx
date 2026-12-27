/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { compile } from "tailwindcss";
import { afterEach, expect, test } from "vitest";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Profile } from "../types";
import { ProfileRadioItems } from "./profile-radio-items";

afterEach(cleanup);

const longName = "Arjun Venkataraghavan Subramaniam Mehta-Iyer";
const profile = { id: "p1", name: longName, relation: "self" } as Profile;

test("a long profile name shows whole in its menu row and wraps instead of being cut", async () => {
  render(
    <DropdownMenu open>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <ProfileRadioItems profiles={[profile]} active={profile} onSelect={() => {}} />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  const name = screen.getByText(longName);
  expect(name.className).toContain("wrap-anywhere");
  const menu = screen.getByRole("menu");
  const ancestors: HTMLElement[] = [];
  for (let el: HTMLElement | null = name; el; el = el.parentElement) {
    expect(el.className).not.toContain("truncate");
    ancestors.push(el);
    if (el === menu) break;
  }
  const compiler = await compile("@tailwind utilities;");
  const sheet = document.createElement("style");
  sheet.textContent = compiler.build(ancestors.flatMap((el) => [...el.classList]));
  document.head.append(sheet);
  try {
    expect(getComputedStyle(name).overflowWrap).toBe("anywhere");
    for (const el of ancestors) {
      const style = getComputedStyle(el);
      expect(style.whiteSpace).not.toBe("nowrap");
      expect(style.textOverflow).not.toBe("ellipsis");
      expect(style.overflowY).not.toMatch(/hidden|clip/);
      if (el !== menu) {
        expect(style.overflow).not.toMatch(/hidden|clip/);
        expect(style.overflowX).not.toMatch(/hidden|clip/);
      }
    }
  } finally {
    sheet.remove();
  }
});
