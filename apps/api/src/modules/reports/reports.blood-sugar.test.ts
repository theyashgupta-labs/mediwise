import { expect, test } from "vitest";
import { withClaudeText } from "./reports.service.js";

test("the Hindi risk question uses the supplied wording even with a saved translation", () => {
  const question =
    "A blood sugar value is at risk status. What should I do about this result?";
  const page = { findings: [], settled: [], doctorQuestions: [question], narrative: null };
  const hi = { status: "done" as const, text: { [question]: "Old translation" } };
  expect(withClaudeText(page, "hi", { hi }, false, [], false).doctorQuestions).toEqual([
    "ब्लड शुगर की एक वैल्यू जोखिम की स्थिति में है। इस नतीजे के बारे में मुझे क्या करना चाहिए?",
  ]);
});
