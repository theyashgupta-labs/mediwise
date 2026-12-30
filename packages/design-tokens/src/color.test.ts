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
const failedBadgeTint = { light: "destructive/8", dark: "destructive/10" };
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

test.each(themes)(
  "focus rings, input edges and status text keep AA contrast after 8-bit sRGB rounding in %s",
  (theme) => {
    const roundTo8Bit = (rgb: Rgb) => rgb.map((v) => Math.round(v * 255) / 255) as Rgb;
    for (const surface of ["card", "muted", "accent", "popover", "glass-tint-overlay"]) {
      const base = composite(token(theme, surface), worstBackdrop[theme]);
      const ring = composite(token(theme, "ring"), base);
      expect(contrast(roundTo8Bit(ring), roundTo8Bit(base)), surface).toBeGreaterThanOrEqual(3);
    }

    const input = roundTo8Bit(toSrgb(token(theme, "input")));
    for (const tint of ["glass-tint-surface", "glass-tint-bar"]) {
      const glass = composite(token(theme, tint), worstBackdrop[theme]);
      expect(contrast(input, roundTo8Bit(glass)), tint).toBeGreaterThanOrEqual(3);
    }

    function roundedTextContrast(name: string, surface: Rgb, tint: string) {
      const text = token(theme, name);
      const background = composite(resolveColor(theme, tint), surface);
      return contrast(roundTo8Bit(toSrgb(text)), roundTo8Bit(background));
    }

    const accent = toSrgb(token(theme, "accent"));
    const badge = roundedTextContrast("destructive", accent, failedBadgeTint[theme]);
    expect(badge, "failed badge").toBeGreaterThanOrEqual(4.5);
    if (theme === "light") {
      const bar = composite(token(theme, "glass-tint-bar"), worstBackdrop[theme]);
      const tab = roundedTextContrast("primary", bar, "primary/10");
      expect(tab, "current tab").toBeGreaterThanOrEqual(4.5);
    }
  },
);

function displayedOklab(color: OklchColor) {
  const [r, g, b] = toSrgb(color).map((v) =>
    v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
  ) as Rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ] as const;
}

function distanceFromDarkRisk(candidate: OklchColor) {
  const [l, a, b] = displayedOklab(candidate);
  const [riskL, riskA, riskB] = displayedOklab(token("dark", "risk"));
  return Math.hypot(l - riskL, a - riskA, b - riskB);
}

test("dark destructive stays distinct from risk after sRGB clipping", () => {
  expect(distanceFromDarkRisk(token("dark", "destructive"))).toBeGreaterThanOrEqual(0.0756);
});

test("dark destructive at lightness 0.803 is too close to risk after sRGB clipping", () => {
  const destructive = token("dark", "destructive");
  const [, c, h] = destructive.components;
  expect(distanceFromDarkRisk({ ...destructive, components: [0.803, c, h] })).toBeLessThan(0.0756);
});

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

const knownFailures: Record<Theme, string[]> = {
  light: ["muted-foreground/70 on accent"],
  dark: [
    "destructive on popover>destructive/20",
    "destructive on glass-tint-surface",
    "destructive on glass-tint-overlay",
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
  add("text", ["secondary-foreground"], ["secondary"]);
  add("text", ["foreground"], ["muted+foreground@8"]);
  add("text", ["foreground", "muted-foreground", "primary"], over("muted/50"));
  add("text", ["primary-foreground"], ["primary", "primary-hover"]);
  add("ui", ["primary-foreground"], over("primary/90"));
  add("text", ["background"], ["foreground"]);
  add("text", ["primary"], over("primary/10"));
  add("text", ["foreground", "muted-foreground"], over("primary/5"));
  if (theme === "dark") {
    add("text", ["foreground", "muted-foreground"], over("primary/10"));
  }
  add("text", ["foreground"], [...over("foreground/5"), ...over("foreground/10")]);
  if (theme === "dark") {
    add("text", ["foreground"], [...over("foreground/8"), ...over("foreground/12")]);
  }
  const opacities = theme === "light" ? [8, 10, 12] : [8, 10, 12, 20];
  add(
    "text",
    ["destructive"],
    opacities.flatMap((alpha) => over(`destructive/${alpha}`)),
  );
  const destructiveTint = theme === "light" ? "destructive/10" : "destructive/20";
  add("text", ["destructive"], [["accent", failedBadgeTint[theme]]]);
  for (const status of statuses) {
    add("text", [status], [`${status}-soft`, ...bases]);
  }
  for (const tint of glassTints) {
    add("text", text, [tint]);
    add("text", ["primary"], [[tint, "primary/10"]]);
  }

  add("ui", ["input"], [...bases, "field", "glass-tint-surface", "glass-tint-bar"]);
  add("ui", ["ring"], [...surfaces, "accent", "field", "secondary", ...glassTints]);
  add(
    "ui",
    ["ring"],
    [
      ["card", "muted/50"],
      ["card", "accent/60"],
      ["popover", destructiveTint],
    ],
  );
  add("ui", statuses, ["muted"]);
  add("ui", ["chart-1"], ["card", "background"]);
  add("ui", ["optimal", "watch", "risk", "muted-foreground"], ["card", ["card", "muted"]]);
  add("ui", ["optimal"], [["card", "muted", "muted-foreground/25"]]);
  add("ui", ["muted-foreground/70"], ["card", "accent"]);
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

test.each(themes)("web contrast failures match the known pairs in %s", (theme) => {
  const failures = contrastFailures(theme, webPairs(theme));
  expect(failures.map(({ name }) => name).sort()).toEqual([...knownFailures[theme]].sort());
});

test("the contrast checker reports text that matches its background", () => {
  const failures = contrastFailures("light", [
    { kind: "text", foreground: "card", layers: ["card"] },
  ]);
  expect(failures).toEqual([{ name: "card on card", ratio: 1, minimum: 4.5 }]);
});

test.each(themes)("the half-opacity focus ring fails 3:1 in %s", (theme) => {
  const failures = contrastFailures(theme, [
    { kind: "ui", foreground: "ring/50", layers: ["background"] },
  ]);
  expect(failures).toMatchObject([{ name: "ring/50 on background", minimum: 3 }]);
});

test.each(themes)("the original toast focus shadow fails 3:1 in %s", (theme) => {
  const shadow: OklchColor = { colorSpace: "oklch", components: [0, 0, 0], alpha: 0.2 };
  for (const surface of ["background", "popover"]) {
    const base = toSrgb(token(theme, surface));
    expect(contrast(composite(shadow, base), base), surface).toBeLessThan(3);
  }
});

test.each(themes)("the accent alone fails 3:1 on the popover in %s", (theme) => {
  const accent = toSrgb(token(theme, "accent"));
  expect(contrast(accent, toSrgb(token(theme, "popover")))).toBeLessThan(3);
});

test.each(themes)("the soft band fill alone fails 3:1 on the card in %s", (theme) => {
  const card = toSrgb(token(theme, "card"));
  const fill = composite(resolveColor(theme, "optimal/12"), card);
  expect(contrast(fill, card)).toBeLessThan(3);
});
