import { derived, type EngineProfile, markers, runEngine } from "@mediwise/engine";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { stepUsage } from "../extraction/index.js";
import {
  narrativeExamples,
  type NarrativeUsage,
  validateNarrative,
  writeNarrative,
} from "./narrative.service.js";

const edge = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../spend/spend.repo.js", () => ({
  insertLostUsage: vi.fn(),
  deleteUsageEstimate: vi.fn(),
}));
vi.mock("../../lib/anthropic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/anthropic.js")>()),
  anthropic: { messages: { create: edge.create } },
}));

const profile: EngineProfile = { ageYears: 38, sex: "male", ancestry: "south_asian" };
const output = runEngine({
  profile,
  values: [
    { rawName: "TSH", markerKey: "tsh", value: 5.41, unit: "µIU/mL" },
    { rawName: "Free T4", markerKey: "free_t4", value: 1.49, unit: "ng/dL" },
    { rawName: "HbA1c", markerKey: "hba1c", value: 5.2, unit: "%" },
  ],
});
const allowed = new Set(["tsh", "free_t4", "hba1c", "subclinical_hypothyroidism"]);

type Sentence = { section: string; text: string; citedKeys: string[] };

const headline = {
  section: "The headline",
  text: "2 of 3 markers sit in your calibrated ranges.",
  citedKeys: [],
};
const stands = {
  section: "What stands out",
  text: "Your TSH is above range while free T4 is optimal.",
  citedKeys: ["subclinical_hypothyroidism", "tsh"],
};
const good = { section: "What looks good", text: "Your HbA1c is optimal.", citedKeys: ["hba1c"] };
const next = {
  section: "What to do next",
  text: "Retest TSH and free T4 in 8 to 12 weeks.",
  citedKeys: ["tsh", "free_t4"],
};
const unchecked = "Markers that we could not check: 1.";
const advice = "Ask your doctor about each other value outside its calibrated range.";
const noneChecked = "We could not check any marker on this report against a calibrated range.";
const summary = "2 of 2 markers sit in your calibrated ranges.";
const valid = [headline, stands, good, next];
const long = { ...stands, text: Array.from({ length: 21 }, () => "word").join(" ") };

function draft(sentences: Sentence[]) {
  return sentences as Parameters<typeof validateNarrative>[0];
}

function toolUse(sentences: Sentence[]) {
  return {
    content: [{ type: "tool_use", id: "toolu_1", name: "write_narrative", input: { sentences } }],
    stop_reason: "tool_use",
    usage: { input_tokens: 500, output_tokens: 100 },
  };
}

type Request = {
  model: string;
  system: { text: string }[];
  tools: { input_schema: unknown }[];
  messages: { content: { text: string; cache_control?: unknown }[] }[];
};

function request(call: number) {
  return edge.create.mock.calls[call]?.[0] as Request;
}

beforeEach(() => edge.create.mockReset());

describe("validateNarrative", () => {
  test.each([
    "Nothing needs to move first.",
    "All your markers are in range.",
    "ALL values are optimal.",
    "All test results are normal.",
    "Every marker is in range.",
    "Your markers are all in range.",
    "Both markers are optimal.",
    "Everything is in range.",
    "No marker needs to move first.",
    "Most markers are optimal.",
  ])('the headline allows "%s" only without a caveat', (text) => {
    const free = { ...headline, text };
    expect(validateNarrative(draft([free]), allowed)).toEqual([]);
    expect(validateNarrative(draft([free]), allowed, output.verdict)).toEqual([]);
    for (const permitted of [[summary, advice, unchecked], [noneChecked]]) {
      const verdict = permitted.join(" ");
      const exact = permitted.map((sentence) => ({ ...headline, text: ` ${sentence} ` }));
      const problems = validateNarrative(draft([...exact, free]), allowed, verdict);
      expect(problems).toStrictEqual([
        { rule: "headline_not_verdict", message: expect.any(String) },
      ]);
      for (const sentence of permitted) expect(problems[0]?.message).toContain(sentence);
      expect(validateNarrative(draft([...exact, { ...good, text }]), allowed, verdict)).toEqual([]);
    }
  });

  test.each([
    unchecked,
    advice,
    "We could not check every value on this report.",
    "We could not check 2 study pages.",
    "We could not check 2 pages.",
  ])("the headline must include the exact sentence %s", (text) => {
    const sentences = draft([
      { ...headline, text: summary },
      { ...next, text },
    ]);
    expect(validateNarrative(sentences, allowed, `${summary} ${text}`)).toStrictEqual([
      { rule: "missing_caveat", message: `Add "${text}" to "The headline".` },
    ]);
  });

  test("a draft that cites only keys in the report passes", () => {
    expect(validateNarrative(draft(valid), allowed)).toEqual([]);
  });

  test.each([
    ["a reversed count", "46 of 40 markers sit in your calibrated ranges.", "reversed_count"],
    [
      "two sentences in one item",
      "LDL cholesterol is 138 mg/dL. This value has risk status.",
      "several_sentences",
    ],
    ["a raw key", "Ask your doctor about your glucose_fasting value.", "raw_key"],
  ])("the validator rejects %s and reports the item index", (_, text, rule) => {
    const problems = validateNarrative(draft([headline, { ...stands, text }]), allowed);
    expect(problems).toMatchObject([{ rule, index: 1 }]);
  });

  test("a count below the total passes", () => {
    const text = "40 of 46 markers sit in your calibrated ranges.";
    expect(validateNarrative(draft([{ ...headline, text }]), allowed)).toEqual([]);
  });

  test("a count with thousands separators passes", () => {
    const text = "1,200 of 1,500 cells.";
    expect(validateNarrative(draft([{ ...headline, text }]), allowed)).toEqual([]);
  });

  test("a decimal value does not count as a reversed count", () => {
    const text = "HbA1c is 5.7 of 6 percent.";
    expect(validateNarrative(draft([headline, { ...good, text }]), allowed)).toEqual([]);
  });

  test("each broken sentence is rejected with its index and rule", () => {
    const broken = [
      headline,
      long,
      { ...stands, text: "TSH is high; retest it." },
      { ...stands, text: "You have a thyroid disease." },
      { ...good, citedKeys: [] },
      { ...good, citedKeys: ["ldl_cholesterol"] },
    ];
    expect(
      validateNarrative(draft(broken), allowed).map(({ rule, index }) => [rule, index]),
    ).toEqual([
      ["long_sentence", 1],
      ["semicolon", 2],
      ["diagnosis_word", 3],
      ["uncited", 4],
      ["unknown_key", 5],
    ]);
  });

  test("a draft with no headline or more than 12 sentences is rejected as a whole", () => {
    const crowded = Array.from({ length: 13 }, () => good);
    expect(validateNarrative(draft(crowded), allowed)).toEqual([
      { rule: "sections", message: "Write a headline sentence." },
      { rule: "too_many_sentences", message: "Write 12 sentences or fewer. You wrote 13." },
    ]);
  });

  test("the example narratives in the prompt pass every rule", () => {
    const catalog = new Set([
      ...[...markers, ...derived].map((entry) => entry.key),
      "metabolic_lipid_triad",
    ]);
    for (const example of narrativeExamples) {
      expect(validateNarrative(example, catalog)).toEqual([]);
    }
  });
});

describe("writeNarrative", () => {
  test("the narrative prompt keeps the risk status without citing reversed bounds", async () => {
    const ferritin = {
      markerKey: "ferritin",
      value: 5,
      unit: "ng/mL",
      status: "risk" as const,
      deviation: -1.471,
      calibrated: { optimalLow: 30, optimalHigh: 13, watchLow: 30, watchHigh: 13, source: "lab" },
    };
    edge.create.mockResolvedValueOnce(toolUse(valid));
    const report = { ...output, markers: [...output.markers, ferritin] };
    await writeNarrative(report, profile, stepUsage("stub"));
    const facts = request(0).messages[0]!.content[0]!.text;
    expect(facts).toContain("ferritin | Ferritin | 5 ng/mL | risk | no range");
    expect(facts).not.toContain("30 to 13");
  });

  test("a headline outside the verdict triggers one full rewrite", async () => {
    const report = runEngine({
      profile,
      values: [{ rawName: "TSH", markerKey: "tsh", value: 2, unit: "mg/dL" }],
    });
    const exact = { ...headline, text: noneChecked };
    const extra = { ...headline, text: "Everything is in range." };
    const body = { ...stands, text: "We could not check TSH.", citedKeys: ["tsh"] };
    edge.create
      .mockResolvedValueOnce(toolUse([headline, extra, exact, body]))
      .mockResolvedValueOnce(toolUse([exact, body]));
    const usage: NarrativeUsage = stepUsage("stub");

    const narrative = await writeNarrative(report, profile, usage);
    expect(usage.rejections).toEqual(["headline_not_verdict"]);
    expect(narrative?.sections[0]?.sentences).toEqual([{ text: noneChecked, markerKeys: [] }]);
    expect(narrative?.sections[1]?.sentences).toEqual([{ text: body.text, markerKeys: ["tsh"] }]);
  });

  test.each([unchecked, "Thyroid stimulating hormone is the one to move first.", headline.text])(
    'a citation correction keeps the exact headline sentence "%s"',
    async (text) => {
      const report = { ...output, verdict: `${output.verdict} ${unchecked}` };
      const original = { ...headline, text, citedKeys: ["ldl_cholesterol"] };
      const other = text === unchecked ? headline : { ...headline, text: unchecked };
      const fix = { ...headline, text: "One marker was unchecked.", citedKeys: ["tsh"] };
      edge.create
        .mockResolvedValueOnce(toolUse([other, original]))
        .mockResolvedValueOnce(toolUse([fix]));
      const usage: NarrativeUsage = stepUsage("stub");

      const narrative = await writeNarrative(report, profile, usage);
      expect(narrative?.sections[0]?.sentences[1]).toEqual({ text, markerKeys: ["tsh"] });
      expect(usage.rejections).toEqual(["unknown_key"]);
    },
  );

  test("a rewritten headline with both verdict caveats passes", async () => {
    const report = { ...output, verdict: `${summary} ${advice} ${unchecked}` };
    const count = { ...headline, text: summary };
    const complete = [count, { ...headline, text: advice }, { ...headline, text: unchecked }];
    edge.create
      .mockResolvedValueOnce(toolUse([count, { ...headline, text: unchecked }]))
      .mockResolvedValueOnce(toolUse(complete));
    const usage: NarrativeUsage = stepUsage("stub");

    const narrative = await writeNarrative(report, profile, usage);
    expect(usage.rejections).toEqual(["missing_caveat"]);
    expect(narrative?.sections[0]?.sentences.map(({ text }) => text)).toEqual([
      summary,
      advice,
      unchecked,
    ]);
  });

  test("two headlines without the unchecked count leave the engine verdict in place", async () => {
    const report = { ...output, verdict: `${output.verdict} ${unchecked}` };
    edge.create.mockResolvedValue(toolUse(valid));
    const usage: NarrativeUsage = stepUsage("stub");

    expect(await writeNarrative(report, profile, usage)).toBeNull();
    expect(usage.rejections).toEqual(["missing_caveat", "missing_caveat"]);
  });

  test("the headline instructions use page warnings for both lab and study reports", async () => {
    edge.create.mockResolvedValueOnce(toolUse(valid));
    await writeNarrative(output, profile, stepUsage("stub"));
    const instructions = request(0)
      .system.map(({ text }) => text)
      .join("\n");
    expect(instructions).toContain("We could not check every value on this report.");
    expect(instructions).toContain("We could not check 1 page.");
    expect(instructions).toContain("We could not check N pages.");
    expect(instructions).not.toContain("study page");
  });

  test("the report facts omit the not measured line when no markers are suggested", async () => {
    edge.create.mockResolvedValueOnce(toolUse(valid));
    await writeNarrative({ ...output, unmeasured: [] }, profile, stepUsage("stub"));
    expect(request(0).messages[0]!.content[0]!.text).not.toContain("Not measured:");
  });

  test("a sentence that still cites an unknown key after correction gives no narrative", async () => {
    const unknown = { ...good, citedKeys: ["ldl_cholesterol"] };
    edge.create
      .mockResolvedValueOnce(toolUse([headline, unknown]))
      .mockResolvedValueOnce(toolUse([unknown]));
    const usage: NarrativeUsage = stepUsage("stub");

    expect(await writeNarrative(output, profile, usage)).toBeNull();
    expect(edge.create).toHaveBeenCalledTimes(2);
    expect(request(1).messages[0]?.content[1]?.text).toBe(
      "We rejected these sentences of your narrative. Write a new version of each one that keeps its meaning and passes every rule.\n" +
        '1. [What looks good] "Your HbA1c is optimal." cites {ldl_cholesterol}. It cites "ldl_cholesterol", which is not in this report.\n' +
        "Call write_narrative with exactly 1 sentences, one for each, in this order.",
    );
    expect(usage.rejections).toEqual(["unknown_key", "unknown_key"]);
  });

  test("a missing headline triggers one full rewrite before the narrative falls back to null", async () => {
    edge.create.mockResolvedValue(toolUse([good]));
    const usage: NarrativeUsage = stepUsage("stub");

    expect(await writeNarrative(output, profile, usage)).toBeNull();
    expect(edge.create).toHaveBeenCalledTimes(2);
    expect(request(1).messages[0]?.content[1]?.text).toBe(
      "Write the narrative for this report with the write_narrative tool.\n\n" +
        "We rejected your previous write_narrative call:\n- Write a headline sentence.\n" +
        "Call it again and fix every problem.",
    );
    expect(usage.rejections).toEqual(["sections", "sections"]);
  });

  test("Claude gets the report key list, cached, and the sentences come back grouped by section", async () => {
    edge.create.mockResolvedValueOnce(toolUse([headline, good, stands, next]));
    const usage: NarrativeUsage = stepUsage("claude-haiku-5-5");

    expect(await writeNarrative(output, profile, usage)).toEqual({
      sections: [
        { heading: "The headline", sentences: [{ text: headline.text, markerKeys: [] }] },
        {
          heading: "What stands out",
          sentences: [{ text: stands.text, markerKeys: stands.citedKeys }],
        },
        { heading: "What looks good", sentences: [{ text: good.text, markerKeys: ["hba1c"] }] },
        {
          heading: "What to do next",
          sentences: [{ text: next.text, markerKeys: next.citedKeys }],
        },
      ],
    });
    expect(usage).toMatchObject({ inputTokens: 500, outputTokens: 100 });
    expect(usage.rejections).toBeUndefined();
    const [facts] = request(0).messages[0]!.content;
    expect(facts?.text).toContain(
      `Not measured: ${output.unmeasured.map((item) => item.name).join(", ")}.`,
    );
    expect(facts?.cache_control).toEqual({ type: "ephemeral" });
    expect(facts?.text).toContain(
      "tsh | Thyroid stimulating hormone | 5.41 µIU/mL | watch | 0.45 to 4.12",
    );
    expect(facts?.text).toContain("subclinical_hypothyroidism | Subclinical hypothyroidism");
    expect(JSON.stringify(request(0).tools[0]?.input_schema)).toContain(
      '"enum":["tsh","free_t4","hba1c","estimated_average_glucose","subclinical_hypothyroidism"]',
    );
    expect(request(0).model).toBe("claude-haiku-5-5");
  });

  test("a retry sends back only the failed sentence and puts the new version in its place", async () => {
    const fix = {
      section: "What stands out",
      text: "Your TSH is above range.",
      citedKeys: ["tsh"],
    };
    edge.create
      .mockResolvedValueOnce(toolUse([headline, long, good, next]))
      .mockResolvedValueOnce(toolUse([fix]));
    const usage: NarrativeUsage = stepUsage("claude-haiku-5-5");

    const narrative = await writeNarrative(output, profile, usage);

    expect(narrative?.sections[1]?.sentences).toEqual([{ text: fix.text, markerKeys: ["tsh"] }]);
    expect(usage.rejections).toEqual(["long_sentence"]);
    const retry = request(1).messages[0]!.content;
    expect(retry[0]).toEqual(request(0).messages[0]!.content[0]);
    expect(retry[1]?.text).toContain(`1. [What stands out] "${long.text}"`);
    expect(retry[1]?.text).not.toContain(good.text);
    expect(retry[1]?.text).toContain("exactly 1 sentences");
  });

  test("a raw key triggers a retry and the corrected sentence appears in the narrative", async () => {
    const raw = { ...next, text: "Ask your doctor about your free_t4 value." };
    const fix = { ...next, text: "Ask your doctor about your free T4 value." };
    edge.create
      .mockResolvedValueOnce(toolUse([headline, raw]))
      .mockResolvedValueOnce(toolUse([fix]));
    const usage: NarrativeUsage = stepUsage("claude-haiku-5-5");

    const narrative = await writeNarrative(output, profile, usage);

    expect(narrative?.sections[3]?.sentences).toEqual([
      { text: fix.text, markerKeys: fix.citedKeys },
    ]);
    expect(usage.rejections).toEqual(["raw_key"]);
  });

  test("a draft over the sentence cap is written again in full", async () => {
    edge.create
      .mockResolvedValueOnce(toolUse([headline, ...Array.from({ length: 12 }, () => good)]))
      .mockResolvedValueOnce(toolUse(valid));
    const usage: NarrativeUsage = stepUsage("claude-haiku-5-5");

    expect(await writeNarrative(output, profile, usage)).not.toBeNull();
    expect(usage.rejections).toEqual(["too_many_sentences"]);
    expect(request(1).messages[0]!.content[1]?.text).toContain("You wrote 13.");
  });

  test("a second rejection returns null and logs both reasons", async () => {
    const unknown = { ...good, citedKeys: ["ldl_cholesterol"] };
    edge.create
      .mockResolvedValueOnce(toolUse([headline, unknown]))
      .mockResolvedValueOnce(toolUse([unknown]));
    const usage: NarrativeUsage = stepUsage("claude-haiku-5-5");

    expect(await writeNarrative(output, profile, usage)).toBeNull();
    expect(edge.create).toHaveBeenCalledTimes(2);
    expect(usage.rejections).toEqual(["unknown_key", "unknown_key"]);
  });

  test("a fix with the wrong number of sentences returns null", async () => {
    edge.create
      .mockResolvedValueOnce(toolUse([headline, long, good]))
      .mockResolvedValueOnce(toolUse([stands, good]));
    const usage: NarrativeUsage = stepUsage("claude-haiku-5-5");

    expect(await writeNarrative(output, profile, usage)).toBeNull();
    expect(usage.rejections).toEqual(["long_sentence", "invalid_call"]);
  });
});

test("the narrative prompt hides the calibrated range for a flagged result", async () => {
  const report = runEngine({
    profile,
    values: [{ rawName: "Ferritin", value: 80, unit: "ng/mL", flag: "high" }],
  });
  edge.create.mockResolvedValue(toolUse(valid));
  await writeNarrative(report, profile, stepUsage("stub"));
  expect(request(0).messages[0]!.content[0]!.text).toContain(
    "ferritin | Ferritin | 80 ng/mL | no status | no range",
  );
});
