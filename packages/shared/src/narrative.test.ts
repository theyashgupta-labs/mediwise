import { expect, test } from "vitest";
import { narrativeSchema } from "./narrative";

const sentence = { text: "The sample has one result.", markerKeys: ["sample"] };
const section = { heading: "The headline", sentences: [sentence] };

test.each(["The headline", "What stands out", "What looks good", "What to do next"])(
  "a narrative accepts the heading '%s' with a cited sentence",
  (heading) => {
    const input = { sections: [{ ...section, heading }] };
    expect(narrativeSchema.parse(input)).toEqual(input);
  },
);

test("a narrative refuses an unknown heading", () => {
  const input = { sections: [{ ...section, heading: "Summary" }] };
  expect(narrativeSchema.safeParse(input).success).toBe(false);
});

function withSentence(input: object) {
  return { sections: [{ ...section, sentences: [input] }] };
}

test("a sentence needs one character after trimming and may have no marker keys", () => {
  const input = withSentence({ text: " X ", markerKeys: [] });
  expect(narrativeSchema.parse(input)).toEqual(withSentence({ text: "X", markerKeys: [] }));
  expect(narrativeSchema.safeParse(withSentence({ ...sentence, text: "  " })).success).toBe(false);
});

test("a narrative requires sections and each section requires a heading and sentences", () => {
  expect(narrativeSchema.safeParse({}).success).toBe(false);
  const missingSentences = { sections: [{ heading: section.heading }] };
  expect(narrativeSchema.safeParse(missingSentences).success).toBe(false);
  expect(narrativeSchema.safeParse({ sections: [{ sentences: [sentence] }] }).success).toBe(false);
});

test("each sentence requires text and a list of string marker keys", () => {
  expect(narrativeSchema.safeParse(withSentence({ markerKeys: [] })).success).toBe(false);
  expect(narrativeSchema.safeParse(withSentence({ text: sentence.text })).success).toBe(false);
  const input = withSentence({ ...sentence, markerKeys: [1] });
  expect(narrativeSchema.safeParse(input).success).toBe(false);
});
