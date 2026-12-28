import { categorySchema, coreMarkerKeys, type Category } from "./catalog/index.js";
import type { Assessed } from "./status.js";
import type { Score, Tier } from "./types.js";

const points = { optimal: 100, watch: 60, risk: 20 };

export const scoreFormula = [
  "A marker in its optimal range scores 100.",
  "A marker in watch scores 60.",
  "A marker in risk scores 20.",
  "A critical value with no range also scores 20.",
  "A number with a lab range that we cannot read can score 20.",
  "A core marker counts two times.",
  "Your score is the weighted mean of these points.",
  "When the report has fewer than half of the core markers, the highest score is 70.",
  "When the report has fewer than a quarter of the core markers, the highest score is 50.",
].join(" ");

export const hindiScoreFormula = [
  "सबसे अच्छी रेंज में मार्कर को 100 अंक मिलते हैं।",
  "‘ध्यान दें’ श्रेणी में मार्कर को 60 अंक मिलते हैं।",
  "जोखिम की श्रेणी में मार्कर को 20 अंक मिलते हैं।",
  "बिना रेंज वाले गंभीर मान को भी 20 अंक मिलते हैं।",
  "जिस संख्या की लैब रेंज हम नहीं पढ़ सकते, उसे 20 अंक मिल सकते हैं।",
  "हम हर मुख्य मार्कर को दो बार गिनते हैं।",
  "आपका स्कोर इन अंकों का भारित औसत है।",
  "अगर रिपोर्ट में आधे से कम मुख्य मार्कर हैं, तो स्कोर 70 से अधिक नहीं हो सकता।",
  "अगर रिपोर्ट में एक चौथाई से कम मुख्य मार्कर हैं, तो स्कोर 50 से अधिक नहीं हो सकता।",
].join(" ");

function weightedMean(items: Assessed[]): number | null {
  let total = 0;
  let weight = 0;
  let checked = false;
  for (const { entry, result, unreadableLabRange } of items) {
    let { status } = result;
    if (status === "unknown") {
      if (!unreadableLabRange || typeof result.value !== "number" || result.unit !== entry.unit) {
        continue;
      }
      status = "risk";
    } else {
      checked = true;
    }
    const markerWeight = entry.core ? 2 : 1;
    total += points[status] * markerWeight;
    weight += markerWeight;
  }
  return checked ? Math.round(total / weight) : null;
}

function tierFor(score: number): Tier {
  if (score >= 90) return "apex";
  if (score >= 80) return "platinum";
  if (score >= 70) return "gold";
  if (score >= 55) return "silver";
  return "bronze";
}

/**
 * Returns the highest score a panel can reach with this many core markers measured.
 *
 * @remarks
 * Exported so the report page derives `capped` from the stored coverage without running the engine.
 */
export function coverageCap(measured: number, core: number): number {
  const fraction = measured / core;
  return fraction < 0.25 ? 50 : fraction < 0.5 ? 70 : 100;
}

/**
 * Scores the measured markers and caps the result by core coverage.
 *
 * @remarks
 * A core marker counts as measured when it is on the report, even when its unit is unknown, so coverage reflects the panel and not the extraction.
 */
export function scorePanel(assessed: Assessed[]): Score {
  const measured = assessed.filter(({ entry }) => entry.core).length;
  const core = coreMarkerKeys.length;
  const cap = coverageCap(measured, core);
  const overall = Math.min(weightedMean(assessed) ?? 0, cap);
  const byCategory = Object.fromEntries(
    categorySchema.options.map((category) => [
      category,
      weightedMean(assessed.filter(({ entry }) => entry.category === category)),
    ]),
  ) as Record<Category, number | null>;
  return {
    overall,
    byCategory,
    coverage: { measured, core, pct: Math.round((measured / core) * 100) },
    capped: cap < 100,
    tier: tierFor(overall),
    formula: scoreFormula,
  };
}

/**
 * Tells whether two stored scores share one coverage cap, so their difference reflects health and not the panel size.
 *
 * @remarks
 * Takes the stored coverage percent. A glucose-only report next to a full panel would otherwise read as a large score drop.
 */
export function sameScoreScale(coverageA: number, coverageB: number) {
  return coverageCap(coverageA, 100) === coverageCap(coverageB, 100);
}
