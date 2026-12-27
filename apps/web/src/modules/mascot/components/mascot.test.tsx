/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/react";
import { compile } from "tailwindcss";
import { afterEach, expect, test } from "vitest";
import { Mascot, type MascotState } from "./mascot";

afterEach(cleanup);

const states: MascotState[] = ["idle", "listening", "thinking", "talking"];

test("the mascot draws at the size it is given and stays hidden from screen readers", () => {
  const { container } = render(<Mascot size={96} />);
  const svg = container.querySelector("svg");
  expect(svg?.getAttribute("width")).toBe("96");
  expect(svg?.getAttribute("height")).toBe("96");
  expect(svg?.getAttribute("aria-hidden")).toBe("true");
});

async function motion(state: MascotState) {
  const { container } = render(<Mascot state={state} />);
  expect(container.querySelector("svg")?.dataset.state).toBe(state);
  const classes = [...container.querySelectorAll("[class]")].flatMap((el) => [...el.classList]);
  const tokens = readFileSync("../../packages/design-tokens/build/tokens.css", "utf8");
  const globals = readFileSync("src/styles/globals.css", "utf8").replace(/^@import .*;$/gm, "");
  const compiler = await compile(`${tokens}\n${globals}\n@tailwind utilities;`);
  const css = compiler.build(classes);
  const animations = [...css.matchAll(/\sanimation:\s*var\((--animate-[\w-]+)\)/g)].map(
    ([, variable]) => {
      const value = css.split(`${variable}:`)[1]?.split(";")[0]?.trim() ?? "";
      const [name, duration, ...options] = value.split(/\s+/);
      expect(parseFloat(duration ?? "")).toBeGreaterThan(0);
      expect(css).toContain(`@keyframes ${name} {`);
      const iterations = options.find((part) => /^(infinite|[\d.]+)$/.test(part)) ?? "1";
      return { name, iterations };
    },
  );
  const utilities = classes.filter((c) => /(^|:)(animate|transition)-/.test(c));
  const loops = utilities.filter(
    (c) => c.includes("animate-") && !c.endsWith("animate-mascot-enter"),
  );
  return { css, animations, utilities, loops };
}

test.each(states)("the %s state moves only when the user allows motion", async (state) => {
  const { css, animations, utilities } = await motion(state);
  expect(utilities.length).toBeGreaterThan(0);
  expect(utilities.filter((c) => !c.startsWith("motion-safe:"))).toEqual([]);
  expect(utilities.filter((c) => c.endsWith("transition-all"))).toEqual([]);
  expect(animations.length).toBeGreaterThan(0);
  expect(css).not.toMatch(/transition-property:\s*all\b/);
  const reduced = css.replace(
    /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{(?:[^{}]|\{[^{}]*\})*\}/g,
    "",
  );
  expect(reduced).not.toMatch(/\s(?:animation(?:-name)?|transition(?:-property|-duration)?)\s*:/);
});

test("the idle state runs no loop, only the enter animation", async () => {
  const { animations, loops } = await motion("idle");
  expect(loops).toEqual([]);
  expect(animations).toEqual([{ name: "mascot-enter", iterations: "1" }]);
});

test.each(["listening", "thinking", "talking"] as const)(
  "the %s state keeps a loop because it is live",
  async (state) => {
    const { animations, loops } = await motion(state);
    expect(loops.length).toBeGreaterThan(0);
    expect(animations.some(({ iterations }) => iterations === "infinite")).toBe(true);
  },
);
