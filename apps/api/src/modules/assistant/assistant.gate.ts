const emergency =
  /\bchest (pains?|tightness|pressures?)\b|\bpains? in (my|the) chest\b|\b(can ?not|can't|cant|unable to|hard to|struggling to|struggle[sd]? to|troubles?|difficulty|difficulties) (breathe[sd]?|breathing)\b|\b(short(ness)? of|out of|catch my|catching my|caught my) breaths?\b|\bbreathless(ness)?\b|\b(i|i've|i have|just) (fainted|passed out|collapsed)\b|\bi (faint|pass out|collapse)\b|\b(faints|passes out|passing out|collapses|collapsing)\b|\b(feel(ing|s)?|felt) faint\b|\bfainting\b|\bunconscious(ness)?\b|\b(heavy|heavily|a lot of) bleed|\b(bleeding|bled|bleeds) (heavily|a lot)\b|\b(vomit|cough)(ing|ed|s)? (up )?blood\b|\bhaving a (heart attack|stroke)\b|\bhaving (heart attacks|strokes)\b|\bjust had a (heart attack|stroke)\b|\bseizures?\b|\boverdos|\bsuicid|\bkill(ing)? myself\b|\b(hurts?|hurting|harms?|harming|harmed) myself\b|\bself[- ]?harm(ing|ed|s)?\b|\bend(ing|ed|s)? (it all|my life)\b|\b(want(s|ed|ing)?|wanna|going) to die\b|\b(don't|doesn't|didn't) want to live\b/i;
const dose =
  /\bdos(e|es|ages?|ing|ed)\b|\bhow (much|many)\b[^?.!]*\b(take|taking|mgs?|mcg|ug|ml|iu|units?|tablets?|capsules?|drops?)\b(?!\s*\/)|\b\d+\s*(mgs?|mcg|ug|iu)\b(?!\s*\/)/i;

/** Emergency copy includes helplines and takes precedence over dosing refusals. */
export function gateQuestion(question: string): "emergency" | "treatment" | undefined {
  const text = question
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ");
  if (emergency.test(text)) return "emergency";
  if (dose.test(text)) return "treatment";
  return undefined;
}
