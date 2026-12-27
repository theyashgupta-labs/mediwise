import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { composite, contrast, type OklchColor, type Rgb, toSrgb } from "./color.ts";

type Theme = "light" | "dark";
type ColorToken = { $value: OklchColor | string };

const { color } = JSON.parse(
  readFileSync(new URL("../tokens/color.json", import.meta.url), "utf8"),
) as { color: Record<Theme, Record<string, ColorToken>> };

/**
 * Returns a colour token of one theme, following a `{color.<theme>.<name>}` reference.
 */
function token(theme: Theme, name: string): OklchColor {
  const value = color[theme][name]?.$value;
  if (!value) throw new Error(`color.${theme}.${name} is missing`);
  return typeof value === "string" ? token(theme, value.split(".").at(-1)!.slice(0, -1)) : value;
}

const themes: Theme[] = ["light", "dark"];
const surfaces = [
  "background",
  "card",
  "popover",
  "muted",
  "sidebar",
  "panel",
  "ambient-1",
  "ambient-2",
];
const textOnSurfaces: [string, string][] = [
  ...["foreground", "muted-foreground", "primary", "destructive"].flatMap((text) =>
    surfaces.map((surface): [string, string] => [text, surface]),
  ),
  ["primary-foreground", "primary"],
  ...["optimal", "watch", "risk", "unknown"].flatMap((status): [string, string][] => [
    [status, `${status}-soft`],
    [status, "background"],
    [status, "card"],
    [status, "panel"],
  ]),
];

test.each(themes)("every text token passes 4.5:1 on its surfaces in %s", (theme) => {
  const failures = textOnSurfaces
    .map(([text, surface]) => {
      const ratio = contrast(toSrgb(token(theme, text)), toSrgb(token(theme, surface)));
      return ratio < 4.5 ? `${text} on ${surface}: ${ratio.toFixed(2)}` : undefined;
    })
    .filter(Boolean);
  expect(failures).toEqual([]);
});

const controlPairs: [string, string, number][] = [
  ...["background", "card", "popover", "field", "panel"].flatMap(
    (surface): [string, string, number][] => [
      ["ring", surface, 3],
      ["input", surface, 3],
    ],
  ),
  ["primary-foreground", "primary-hover", 4.5],
  ["foreground", "field", 4.5],
  ["muted-foreground", "field", 4.5],
];

test.each(themes)("the focus ring, the control edge and the field text pass AA in %s", (theme) => {
  const failures = controlPairs
    .map(([mark, surface, needed]) => {
      const ratio = contrast(toSrgb(token(theme, mark)), toSrgb(token(theme, surface)));
      return ratio < needed ? `${mark} on ${surface}: ${ratio.toFixed(2)}` : undefined;
    })
    .filter(Boolean);
  expect(failures).toEqual([]);
});

const worstBackdrop: Record<Theme, Rgb> = { light: [0, 0, 0], dark: [1, 1, 1] };
const glassTints = ["glass-tint-surface", "glass-tint-bar", "glass-tint-overlay"];

test.each(themes)(
  "text on every glass tint passes 4.5:1 over the worst backdrop in %s",
  (theme) => {
    const failures = glassTints.flatMap((tint) =>
      ["foreground", "muted-foreground", "primary"]
        .map((text) => {
          const glass = composite(token(theme, tint), worstBackdrop[theme]);
          const ratio = contrast(toSrgb(token(theme, text)), glass);
          return ratio < 4.5 ? `${text} on ${tint}: ${ratio.toFixed(2)}` : undefined;
        })
        .filter(Boolean),
    );
    expect(failures).toEqual([]);
  },
);

test.each(themes)("result and status colours are opaque in %s", (theme) => {
  const statuses = ["optimal", "watch", "risk", "unknown"].flatMap((s) => [s, `${s}-soft`]);
  const translucent = statuses.filter((name) => token(theme, name).alpha !== undefined);
  expect(translucent).toEqual([]);
});

type ContrastPair = {
  kind: "text" | "ui";
  foreground: string;
  layers: string[];
};

const excludedPairs: Record<Theme, string[]> = {
  light: [
    "primary-foreground on background>primary/80",
    "primary-foreground on card>primary/80",
    "primary-foreground on popover>primary/80",
    "primary-foreground on panel>primary/80",
    "destructive on panel>destructive/14",
    "primary on glass-tint-bar>primary/10",
    "ring/50 on background",
    "ring/50 on card",
    "ring/50 on popover",
    "ring/50 on panel",
    "optimal/45 on card>muted",
    "muted-foreground/25 on card>muted",
    "watch/40 on card>muted",
    "risk/55 on card>muted",
  ],
  dark: [
    "muted-foreground on background>input/50",
    "muted-foreground on card>input/50",
    "muted-foreground on popover>input/50",
    "muted-foreground on panel>input/50",
    "destructive on popover>destructive/18",
    "destructive on popover>destructive/20",
    "destructive on glass-tint-surface",
    "destructive on glass-tint-overlay",
    "ring/50 on background",
    "ring/50 on card",
    "ring/50 on popover",
    "ring/50 on panel",
    "optimal/45 on card>muted",
    "muted-foreground/25 on card>muted",
    "watch/40 on card>muted",
  ],
};

function webPairs(theme: Theme) {
  const pairs: ContrastPair[] = [];
  const bases = ["background", "card", "popover", "panel"];
  const over = (tint: string) => bases.map((base) => [base, tint]);
  const text = ["foreground", "muted-foreground", "primary", "destructive"];
  const statuses = ["optimal", "watch", "risk", "unknown"];

  function add(
    kind: ContrastPair["kind"],
    foregrounds: string[],
    backgrounds: (string | string[])[],
  ) {
    for (const foreground of foregrounds) {
      for (const background of backgrounds) {
        const layers = Array.isArray(background) ? background : [background];
        pairs.push({ kind, foreground, layers });
      }
    }
  }

  add("text", text, [...bases, "muted", "secondary", "accent", "field"]);
  add("text", ["card-foreground"], ["card"]);
  add("text", ["popover-foreground"], ["popover"]);
  add("text", ["accent-foreground"], ["accent"]);
  add(
    "text",
    ["secondary-foreground"],
    ["secondary", ...over("secondary/80"), "secondary+foreground@6", "secondary+foreground@11"],
  );
  add("text", ["foreground"], ["muted+foreground@8"]);
  add("text", ["foreground", "muted-foreground", "primary"], over("muted/50"));
  add(
    "text",
    ["primary-foreground"],
    [
      "primary",
      "primary-hover",
      "primary+foreground@8",
      "primary+foreground@14",
      ...over("primary/80"),
    ],
  );
  add("ui", ["primary-foreground"], over("primary/90"));
  add("text", ["background"], ["foreground"]);
  add("text", ["primary"], over("primary/10"));
  add("text", ["foreground", "muted-foreground"], over("primary/5"));
  if (theme === "dark") {
    add("text", ["foreground", "muted-foreground"], over("primary/10"));
    add("text", ["foreground", "muted-foreground"], [...over("input/30"), ...over("input/50")]);
  }
  add("text", ["foreground"], [...over("foreground/5"), ...over("foreground/10")]);
  if (theme === "dark") {
    add("text", ["foreground"], [...over("foreground/8"), ...over("foreground/12")]);
  }
  const opacities = theme === "light" ? [6, 8, 10, 12, 14] : [8, 10, 12, 14, 18, 20];
  add(
    "text",
    ["destructive"],
    opacities.flatMap((alpha) => over(`destructive/${alpha}`)),
  );
  for (const status of statuses) {
    add("text", [status], [`${status}-soft`, ...bases]);
  }
  for (const tint of glassTints) {
    add("text", text, [tint]);
    add("text", ["primary"], [[tint, "primary/10"]]);
  }

  add("ui", ["ring", "input"], [...bases, "field"]);
  add("ui", ["ring/50"], bases);
  add("ui", ["primary", "destructive"], [...bases, "field"]);
  add("ui", statuses, [...bases, "muted"]);
  add("ui", ["chart-1", "muted-foreground"], ["card", "background"]);
  add(
    "ui",
    ["optimal/45", "muted-foreground/25", "optimal/70", "watch/40", "risk/55"],
    [["card", "muted"]],
  );
  add("ui", ["primary"], ["ambient-1"]);
  return pairs;
}

function resolveColor(theme: Theme, spec: string): OklchColor {
  const [name, mix] = spec.split("+");
  if (mix !== undefined) {
    const [other, percent] = mix.split("@");
    const weight = Number(percent) / 100;
    const [l, c, h] = token(theme, name!).components;
    const [l2, c2, h2] = token(theme, other!).components;
    const shorterHueDelta = ((h2 - h + 540) % 360) - 180;
    return {
      colorSpace: "oklch",
      components: [l + (l2 - l) * weight, c + (c2 - c) * weight, h + shorterHueDelta * weight],
    };
  }
  const [base, alpha] = spec.split("/");
  const value = token(theme, base!);
  return alpha === undefined ? value : { ...value, alpha: Number(alpha) / 100 };
}

function pairName({ foreground, layers }: ContrastPair) {
  return `${foreground} on ${layers.join(">")}`;
}

function contrastFailures(theme: Theme, pairs: ContrastPair[]) {
  return pairs.flatMap((pair) => {
    const background = pair.layers.reduce(
      (under, layer) => composite(resolveColor(theme, layer), under),
      worstBackdrop[theme],
    );
    const foreground = composite(resolveColor(theme, pair.foreground), background);
    const ratio = contrast(foreground, background);
    const minimum = pair.kind === "text" ? 4.5 : 3;
    return ratio >= minimum ? [] : [{ name: pairName(pair), ratio, minimum }];
  });
}

test.each(themes)("web text passes 4.5:1 and UI graphics pass 3:1 in %s", (theme) => {
  const locked = webPairs(theme).filter((pair) => !excludedPairs[theme].includes(pairName(pair)));
  expect(locked).toHaveLength(theme === "light" ? 183 : 218);
  expect(contrastFailures(theme, locked)).toEqual([]);
});

test("the contrast checker reports text that matches its background", () => {
  const failures = contrastFailures("light", [
    { kind: "text", foreground: "card", layers: ["card"] },
  ]);
  expect(failures).toEqual([{ name: "card on card", ratio: 1, minimum: 4.5 }]);
});
