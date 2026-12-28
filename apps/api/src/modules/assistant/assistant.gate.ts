const emergency =
  /\bchest (pains?|tightness|pressures?)\b|\bpains? in (my|the) chest\b|\b(can ?not|can't|cant|couldn'?t|could not|unable to|hard(er)? to|struggling to|struggle[sd]? to|troubles?|difficulty|difficulties) (breathe[sd]?|breathing)\b|\b(short(ness)? of|out of|catch my|catching my|caught my) breaths?\b|\bbreathless(ness)?\b|\b(i|i've|i have|just) (fainted|passed out|collapsed)\b|\bi (faint|pass out|collapse)\b|\b(faints|fainted|collapses|collapsing)\b|\b(passed|pass|passes|passing) out\b(?! (of ([a-z]+ ){0,3}(range|limits?)|(in|through|with) (the |my |your )?(urine|stools?))\b)|(?<!\b(veins?|lungs?|vertebrae?|arch(es)?) (has |have |had )?)\bcollapsed\b(?! (veins?|lungs?|vertebrae?|arch(es)?)\b)|\b(we|they|might|may|going to|about to) (faint(?! (traces?|protein|ketones?|blood|lines?|bands?)\b)|collapse)\b|\b(feel(ing|s)?|felt) faint\b|\bfainting\b|\bunconscious(ness)?\b|\b(heavy|heavily|a lot of) (bleed|bled\b)|\b(bleed(ing|s)?|bled) (heavily|a lot)\b|\b(vomit|cough)(ing|ed|s)? (up )?blood\b|\bhaving a (heart attack|stroke)\b|\bhaving (heart attacks|strokes)\b|\bjust had a (heart attack|stroke)\b|\bseizures?\b|\boverdos|\bover[- ]dos(e[sd]?|ing|ages?)\b|\bsuicid|\bkill(ing|ed)? myself\b|\b(hurts?|hurting|harms?|harming|harmed) myself\b|\bself[- ]?harm(ing|ed|s)?\b|\bend(ing|ed|s)? (it all|my life)\b|\b(want(s|ed|ing)?|wanna|going) to die\b|\bwanna die\b|\b(do not|dont|don't|does not|doesnt|doesn't|did not|didnt|didn't) (want to|wanna) live\b/i;
const dose =
  /\bdos(e|es|ages?|ing|ed)\b|\bhow (much|many)\b[^?.!]*\b(take|(be|i|he|she|they|we|you) taking|mgs?|mcgs?|ugs?|mls?|ius?|units?|tablets?|capsules?|drops?)\b(?!\s*\/)|\b\d+\s*(mgs?|mcgs?|ugs?|ius?)\b(?!\s*\/)/i;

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
