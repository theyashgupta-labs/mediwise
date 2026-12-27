const siteWords: [string, string, ...string[]][] = [
  ["abdomen", "(?<!trans ?)(?<!lower )(?:abdomen|abdominal)"],
  ["pelvis", "pelvis|pelvic|tvs|tas|transvaginal"],
  ["kub", "kub", "abdomen"],
  ["kidney", "kidneys?|renal(?: pelvis)?", "abdomen", "kub"],
  ["ureter", "ureters?|ureteric|ureteral|vuj|puj", "abdomen", "kub"],
  ["bladder", "urinary bladder|bladder", "abdomen", "pelvis", "kub"],
  ["gallbladder", "gall[ -]?(?:bladder(?: neck)?|stones?)", "abdomen"],
  ["liver", "liver|hepatic", "abdomen"],
  ["pancreas", "(?:head of (?:the )?)?pancreas|pancreatic(?: head)?", "abdomen"],
  ["spleen", "spleen|splenic", "abdomen"],
  ["adrenal", "adrenals?", "abdomen"],
  ["ovary", "ovar(?:y|ies|ian)", "pelvis"],
  ["adnexa", "adnexal?", "pelvis"],
  ["uterus", "uterus|uterine|endometri(?:um|al)", "pelvis"],
  ["prostate", "prostate|prostatic", "pelvis"],
  ["breast", "breasts?|mammo(?:gram|graphy)?"],
  ["chest", "chest|thorax|thoracic|cxr"],
  ["lung", "lungs?|pulmonary", "chest"],
  ["pleura", "pleural?", "chest"],
  ["heart", "heart|cardiac|cardiomegaly", "chest", "echo"],
  ["echo", "echo(?:cardiogram|cardiography)?"],
  ["pericardium", "pericardial|pericardium", "chest", "echo"],
  ["mediastinum", "mediastinal|mediastinum", "chest"],
  ["neck", "neck"],
  ["thyroid", "thyroid", "neck"],
  ["carotid", "carotids?", "neck"],
  ["head", "head"],
  ["brain", "brain|cerebral", "head"],
  ["skull", "skull", "head"],
  ["sinus", "sinus(?:es)?", "head"],
  ["orbit", "orbits?", "head"],
  ["whole body", "whole body"],
  ["hip", "hips?|femoral head"],
  ["foot", "feet|foot"],
  ...["limb", "arm", "leg", "knee", "shoulder", "ankle", "wrist", "elbow", "hand"].map(
    (site): [string, string] => [site, site + "s?"],
  ),
];

export const side = "(?:left|right|lt|rt|both|either|bilateral)";
export const sites = new RegExp(
  `\\b(?:${siteWords.map(([, words]) => `(${words})`).join("|")})\\b`,
  "gi",
);

export function sides(text: string, fallback = ["left", "right"]) {
  const left = /\b(left|lt)\b/i.test(text);
  const right = /\b(right|rt)\b/i.test(text);
  if ((left && right) || /\b(both|either|bilateral)\b/i.test(text)) return ["left", "right"];
  if (left) return ["left"];
  if (right) return ["right"];
  return fallback;
}

export function siteText(text: string) {
  return text
    .replace(/\s+/g, " ")
    .replace(/\bneck of (?:the )?(?=gall[ -]?bladder\b)/gi, "")
    .replace(/\b(?:pelvis|lower pole) of (?:the )?(?=(?:(?:left|right|lt|rt) )?kidney\b)/gi, "");
}

export function sitesOf(text: string, fallback?: string[]) {
  const sentence = siteText(text);
  let current = fallback;
  const matches = [...sentence.matchAll(sites)];
  return matches.map((match, index) => {
    const [site, , ...areas] = siteWords[match.slice(1).findIndex(Boolean)]!;
    const start = index ? matches[index - 1]!.index + matches[index - 1]![0].length : 0;
    const phrase = matches.length === 1 ? sentence : sentence.slice(start, match.index);
    current = sides(phrase, current);
    return { site, areas, sides: current };
  });
}

export type Sites = ReturnType<typeof sitesOf>;

export function covers(
  required: Sites,
  named: Sites,
  scope: "organ" | "scan" | "absent" = "organ",
) {
  const covered = new Set<string>();
  for (const { site, sides } of named) {
    for (const side of sides) covered.add(`${side} ${site}`);
  }
  return (
    required.length > 0 &&
    required.every(({ site, areas, sides }) =>
      sides.every(
        (side) =>
          covered.has(`${side} ${site}`) ||
          (scope !== "organ" && areas.some((area) => covered.has(`${side} ${area}`))) ||
          (scope === "absent" && site === "ovary" && covered.has(`${side} adnexa`)),
      ),
    )
  );
}
