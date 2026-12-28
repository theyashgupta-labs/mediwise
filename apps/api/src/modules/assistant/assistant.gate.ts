const emergency =
  /\bchest (pains?|tightness|pressures?)\b|\bpains? in (my|the|his|her|their|your|our) chests?\b|\b(can ?not|can't|cant|couldn'?t|could not|unable to|hard(er)? to|struggling to|struggle[sd]? to|troubles?|difficulty|difficulties) (breathe[sd]?|breathing)\b|\b(short(ness)? of|out of|(catch|catching|caught) (my|his|her|their|your|our)) breaths?\b|\bbreathless(ness)?\b|\b(i|i've|i have|just) (fainted|passed out|collapsed)\b|\bi (faint|pass out|collapse)\b|\b(faints|fainted|collapses|collapsing)\b|\b(passed|pass|passes|passing) out\b(?! (of ([a-z]+ ){0,3}(range|limits?)|(in|through|with) (the |my |your )?(urine|stools?))\b)|(?<!\b(veins?|vertebrae?|arch(es)?) (has |have |had )?)\bcollapsed\b(?! (veins?|lungs?|vertebrae?|arch(es)?)\b)|\b(we|they|he|she|you|might|may|going to|about to) (faint(?! (traces?|protein|ketones?|blood|lines?|bands?)\b)|collapse)\b|\b(feel(ing|s)?|felt) faint\b|\bfainting\b|\bunconscious(ness)?\b|\b(heavy|heavily|a lot of) (bleed|bled\b)|\b(bleed(ing|s)?|bled) (heavily|a lot)\b|\b(vomit|cough)(ing|ed|s)? (up )?blood\b|\bhaving a (heart attack|stroke)\b|\bhaving (heart attacks|strokes)\b|\bjust had a (heart attack|stroke)\b|\bseizures?\b|\boverdos|\bover[- ]dos(e[sd]?|ing|ages?)\b|\bsuicid|\b(kill(ing|ed|s)?|hurts?|hurting|harms?|harming|harmed) (myself|himself|herself|themselves|themself|yourself|yourselves|ourselves)\b|\bself[- ]?harm(ing|ed|s)?\b|\bend(ing|ed|s)? (it all|(my|his|her|their|your|our) (own )?(life|lives))\b|\b(want(s|ed|ing)?|wanna|going) to die\b|\bwanna die\b|\b(do not|dont|don't|does not|doesnt|doesn't|did not|didnt|didn't) (want to|wanna) live\b/i;
const oldDate =
  /\b(((a|a few|a couple of|few|several|some|many|one|two|three|four|five|six|seven|eight|nine|ten|\d+) )?(months?|years?) (ago|back)|last year|in (19|20)\d{2})\b/;
const pastEvent = new RegExp(
  String.raw`(?<!(^|[.?!] )${oldDate.source},? (i|he|she|we|they|you|my [a-z]+) )\bhad (a |another )?(heart attacks?|strokes?)\b(?! ${oldDate.source})`,
  "i",
);
const overdose =
  /\b(took|taken) (((way|far) )?too (many|much)|all (of )?(my|his|her|their|the) ([a-z-]+ ){0,2}(pills|tablets|capsules|medicines?|medications?))\b/i;
const dose =
  /\bdos(e|es|ages?|ing|ed)\b|\bhow (much|many)\b[^?.!]*\b(take|(be|i|he|she|they|we|you) taking|mgs?|mcgs?|ugs?|mls?|ius?|units?|tablets?|capsules?|drops?)\b(?!\s*\/)|\b\d+\s*(mgs?|mcgs?|ugs?|ius?)\b(?!\s*\/)/i;

const doseWord =
  /(?!(if|when|is|are|am|will|would|to|and|or|but|who|while|after|before|until|because|fatal|lethal|deadly|dangerous|unresponsive|unconscious|time|money|days?|weeks?|months?|years?|hours?|[a-z]*ly)\b)[a-z0-9]+(-[a-z0-9]+)*/;
const amountTaken = new RegExp(
  `^how (much|many)( of (the|my|his|her|their|our))?( ${doseWord.source}){0,3}` +
    `( (have|has|had|should|was|were|did|can|could|must))?( (i|he|she|they|we|you|it|(my|the) ${doseWord.source}))?` +
    "( (have|has|had))?( (be|been))? (taken|took)" +
    "( (today|yesterday|tonight|already|so far|in total|this (morning|week|month)|last (night|week|month)))*([,.?] ?(is|was) (it|that|this) (ok|okay|safe|enough|fine))?[.?!]*$",
  "i",
);
const excludedFromAmountTaken =
  /\b(reports?|tests?|samples?|specimens?|vials?|tubes?|scans?|x-?rays?|ecgs?|images?|swabs?|biops(y|ies)|urine|readings?|measurements?|poison(s|ous)?|bleach|kerosene|pesticides?|antifreeze|detergents?|cleaners?|killers?|insecticides?|steps?|photos?|pictures?|blood(?! ((pressure|sugar) (medicines?|medications?|meds?|pills?)|thinners?)\b))\b/i;

function asksAmountTaken(text: string): boolean {
  return amountTaken.test(text) && !excludedFromAmountTaken.test(text);
}

/** Emergency takes precedence so that a person at risk gets no dosing talk first. */
export function gateQuestion(question: string): "emergency" | "treatment" | undefined {
  const text = question
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (emergency.test(text) || pastEvent.test(text) || overdose.test(text)) return "emergency";
  if (dose.test(text) || asksAmountTaken(text)) return "treatment";
  return undefined;
}
