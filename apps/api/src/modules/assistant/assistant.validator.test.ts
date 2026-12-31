import type { Settlement } from "@mediwise/engine";
import { describe, expect, test } from "vitest";
import type { ContextRef, SnapshotStudy } from "./assistant.context.js";
import { validateAnswer } from "./assistant.validator.js";

const refs = new Map<string, ContextRef>([
  [
    "R6:hba1c",
    {
      cite: { kind: "value", reportId: "r6", target: "hba1c" },
      fact: "hba1c: HbA1c, unit %, optimal 4 to 5.6. R6:hba1c 5.9 % watch, lab range 4 to 5.6, 4 Aug 2026, Sunrise Diagnostics, retest due 4 Nov 2026",
      numbers: [5.9, 4, 5.6],
      dates: ["2026-08-04", "2026-11-04"],
    },
  ],
  [
    "R2:hba1c",
    {
      cite: { kind: "value", reportId: "r2", target: "hba1c" },
      fact: "hba1c: HbA1c, unit %. R2:hba1c 5.6 % optimal, 3 Feb 2025, Lakeview Imaging",
      numbers: [5.6],
      dates: ["2025-02-03"],
    },
  ],
  [
    "R6",
    {
      cite: { kind: "report", reportId: "r6", target: null },
      fact: "R6: 4 Aug 2026, Sunrise Diagnostics. Score 81 (gold), coverage 100%. One of 6 reports.",
      numbers: [81, 100, 6],
      dates: ["2026-08-04"],
    },
  ],
  [
    "P:prediabetes",
    {
      cite: { kind: "pattern", reportId: "r6", target: "prediabetes" },
      fact: "P:prediabetes Prediabetes range. Your blood sugar may run higher than optimal.",
      numbers: [],
      dates: ["2026-08-04"],
      names: ["Prediabetes range"],
      text: "Your blood sugar may run higher than optimal. Ask your doctor about a retest.",
    },
  ],
  [
    "U:1",
    {
      cite: { kind: "follow_up", reportId: "r6", target: "u1" },
      fact: "U:1 Ask your doctor about a supplement for low Vitamin D. Ask your doctor if a supplement is right for you. Retest in 8 to 12 weeks.",
      numbers: [8, 12],
      dates: ["2026-08-04"],
      names: ["Ask your doctor about a supplement for low Vitamin D"],
      text: "Ask your doctor if a supplement is right for you. Retest in 8 to 12 weeks.",
    },
  ],
  [
    "C:hba1c",
    {
      cite: { kind: "catalog", reportId: null, target: "hba1c" },
      fact: "C:hba1c HbA1c. What it is: it reflects average sugar because red cells live about three months.",
      numbers: [],
      dates: [],
      text: "What it is: it reflects average sugar because red cells live about three months.",
    },
  ],
  [
    "R1:S1",
    {
      cite: { kind: "study", reportId: "r1", target: "s1" },
      fact: 'R1:S1 ultrasound, Pelvis, 10 Feb 2025, Lakeview Imaging. Impression as printed: "A 4.2 x 3.1 cm complex mass in the right adnexa."',
      numbers: [4.2, 3.1],
      dates: ["2025-02-10"],
      names: ["ultrasound", "Pelvis", "Lakeview Imaging"],
      quotes: ["A 4.2 x 3.1 cm complex mass in the right adnexa.", "Uterus is normal in size."],
    },
  ],
]);
const settled: Settlement[] = [
  {
    state: "settled",
    reportId: "r2",
    date: "2025-03-24",
    earlierDate: "2025-02-10",
    earlierLabName: null,
    labName: null,
    earlier: "A 4.2 x 3.1 cm complex mass in the right adnexa.",
    later: "No adnexal mass is seen.",
    subject: "adnexal mass",
    alertKeys: ["mass"],
  },
];
refs.set("L2", {
  cite: { kind: "link", reportId: "r1", target: "r2" },
  fact: 'L2: the report of 24 Mar 2025 settles a result of R1 (10 Feb 2025). Later line as printed: "No adnexal mass is seen."',
  numbers: [4.2, 3.1],
  dates: ["2025-02-10", "2025-03-24"],
  quotes: [settled[0]!.earlier, settled[0]!.later],
  settlement: settled[0],
});
refs.set("R3:S1", {
  cite: { kind: "study", reportId: "r3", target: "s3" },
  fact: 'R3:S1 ultrasound, Abdomen, 10 Feb 2025. Impression as printed: "No evidence of malignancy."',
  dates: ["2025-02-10"],
  numbers: [],
  names: ["ultrasound", "Abdomen"],
  quotes: ["No evidence of malignancy."],
});
refs.set("R6:platelets", {
  cite: { kind: "value", reportId: "r6", target: "platelets" },
  fact: "platelets: Platelet count, unit 10^3/µL. R6:platelets 250 10^3/µL optimal, lab range 150 to 2000, 4 Aug 2026",
  dates: ["2026-08-04"],
  numbers: [250, 150, 2000, 10, 3],
});
refs.set("R6:vitamin_b12", {
  cite: { kind: "value", reportId: "r6", target: "vitamin_b12" },
  fact: "vitamin_b12: Vitamin B12, unit pg/mL. R6:vitamin_b12 2000 pg/mL watch, 4 Aug 2026, change between the last two values -0.3",
  dates: ["2026-08-04"],
  numbers: [2000, -0.3],
});
const context = { refs, settled };

function rules(text: string, cites: string[], kind: "answer" | "refuse" = "answer", open = false) {
  const input = {
    kind,
    refuseKind: kind === "refuse" ? "worry" : undefined,
    sentences: [{ text, cites }],
  };
  return validateAnswer(input, { refs, settled: open ? [] : settled }).problems.map(
    ({ rule }) => rule,
  );
}

describe("validateAnswer", () => {
  test("a cited value with its date passes every rule", () => {
    expect(rules("Your HbA1c was 5.9% on 4 Aug 2026.", ["R6:hba1c"])).toEqual([]);
  });

  test("invalid_call: input that misses the schema, a refusal with no kind, or an empty answer", () => {
    expect(validateAnswer({ kind: "maybe", sentences: [] }, context).problems[0]?.rule).toBe(
      "invalid_call",
    );
    expect(validateAnswer({ kind: "refuse", sentences: [] }, context).problems[0]?.rule).toBe(
      "invalid_call",
    );
    expect(validateAnswer({ kind: "answer", sentences: [] }, context).problems[0]?.rule).toBe(
      "invalid_call",
    );
  });

  test("a refusal that is not worry or treatment shows no sentence, so its sentences are not checked", () => {
    const input = {
      kind: "refuse",
      refuseKind: "diagnosis",
      sentences: [{ text: "You have diabetes.", cites: [] }],
    };
    expect(validateAnswer(input, context).problems).toEqual([]);
  });

  test("too_many_sentences: 6 sentences fail", () => {
    const text = "Your HbA1c is in your reports. ".repeat(6).trim();
    expect(rules(text, ["R6:hba1c"])).toContain("too_many_sentences");
  });

  test("long_sentence: 21 words fail and a quoted printed line counts as one word", () => {
    expect(rules(`${"word ".repeat(20)}end.`, ["R6"])).toContain("long_sentence");
    expect(
      rules(
        'The ultrasound of 10 Feb 2025 reads "A 4.2 x 3.1 cm complex mass in the right adnexa."',
        ["R1:S1"],
        "answer",
        true,
      ),
    ).toEqual([]);
  });

  test("a quote of two printed sentences stays one sentence", () => {
    expect(
      rules(
        'Your pelvis ultrasound of 10 Feb 2025 reads "Uterus is normal in size. Uterus is normal in size."',
        ["R1:S1"],
      ),
    ).toEqual([]);
  });

  test("a quote opened straight and closed curly still counts as a quote", () => {
    expect(
      rules('Your pelvis ultrasound of 10 Feb 2025 reads "Uterus is normal in size.\u201d', [
        "R1:S1",
      ]),
    ).toEqual([]);
  });

  test("semicolon: a semicolon fails", () => {
    expect(rules("Your HbA1c was 5.9% on 4 Aug 2026; it is watch.", ["R6:hba1c"])).toContain(
      "semicolon",
    );
  });

  test("uncited_number: a number with no citation fails", () => {
    expect(rules("Your HbA1c was 5.9%.", [])).toContain("uncited_number");
  });

  test("unknown_ref: a reference that is not in the map fails", () => {
    expect(rules("Your HbA1c was 5.9% on 4 Aug 2026.", ["R9:hba1c"])).toContain("unknown_ref");
    expect(rules("Report R6 holds your HbA1c.", ["R6"])).toContain("unknown_ref");
  });

  test("number_not_in_fact: a number the facts do not hold fails, also a number the user typed", () => {
    expect(rules("Your HbA1c was 6.1% on 4 Aug 2026.", ["R6:hba1c"])).toEqual([
      "number_not_in_fact",
    ]);
    expect(
      rules("Your HbA1c rose by 5.4% between the reports.", ["R6:hba1c", "R2:hba1c"]),
    ).toContain("number_not_in_fact");
  });

  test("wrong_date: a date of no cited report fails, and a retest date of the cited value passes", () => {
    expect(rules("Your HbA1c was 5.9% on 5 Aug 2026.", ["R6:hba1c"])).toContain("wrong_date");
    expect(rules("Your HbA1c was 5.9% in March 2024.", ["R6:hba1c"])).toContain("wrong_date");
    expect(rules("MediWise suggests a retest of HbA1c on 4 Nov 2026.", ["R6:hba1c"])).toEqual([]);
  });

  test("unknown_marker: a catalog marker that is not in these reports fails", () => {
    expect(rules("Your ApoB is not in report R6.", ["R6"])).toContain("unknown_marker");
  });

  test("diagnosis_word: a lab name with Diagnostics passes", () => {
    expect(
      rules("Your HbA1c was 5.9% on 4 Aug 2026 at Sunrise Diagnostics.", ["R6:hba1c"]),
    ).toEqual([]);
  });

  test("diagnosis_word: a diagnosis word fails, a cited pattern name with its hedge passes", () => {
    expect(rules("Your HbA1c of 5.9% shows prediabetes.", ["R6:hba1c"])).toContain(
      "diagnosis_word",
    );
    expect(
      rules("Your HbA1c matches the Prediabetes range pattern, which may mean higher sugar.", [
        "P:prediabetes",
        "R6:hba1c",
      ]),
    ).toEqual([]);
  });

  test("diagnosis_word: a quoted printed study line keeps its words", () => {
    const sentence =
      'The ultrasound of 10 Feb 2025 reads "A 4.2 x 3.1 cm complex mass in the right adnexa."';
    expect(rules(sentence.replace("mass", "tumour"), ["R1:S1"], "answer", true)).toContain(
      "diagnosis_word",
    );
    expect(rules(sentence, ["R1:S1"], "answer", true)).toEqual([]);
  });

  test("treatment_word: a medicine or dose word fails, a cited supplement follow-up passes", () => {
    expect(rules("Your HbA1c may improve with metformin.", ["R6:hba1c"])).toContain(
      "treatment_word",
    );
    expect(
      rules("MediWise says: Ask your doctor about a supplement for low Vitamin D.", ["U:1"]),
    ).toEqual([]);
    expect(rules("Ask your doctor what dose to take.", ["U:1"])).toEqual(["treatment_word"]);
  });

  test("status_word: a status the engine does not use fails", () => {
    expect(rules("Your HbA1c of 5.9% on 4 Aug 2026 is normal.", ["R6:hba1c"])).toContain(
      "status_word",
    );
  });

  test("certainty_word: a certainty word fails, and a cited pattern needs its hedge", () => {
    expect(rules("Your HbA1c is definitely watch.", ["R6:hba1c"])).toContain("certainty_word");
    expect(rules("Your HbA1c matches the Prediabetes range pattern.", ["P:prediabetes"])).toContain(
      "certainty_word",
    );
  });

  test("cause_word: a cause fails, cited catalog text that states it passes", () => {
    expect(
      rules("Your HbA1c fell because you started walking.", ["R6:hba1c", "R2:hba1c"]),
    ).toContain("cause_word");
    expect(
      rules("HbA1c reflects average sugar because red cells live about three months.", ["C:hba1c"]),
    ).toEqual([]);
  });

  test("settled_as_current: a settled alert stated as current fails, one the later report settles passes", () => {
    expect(rules("Your scan shows an adnexal mass.", ["R1:S1"])).toContain("settled_as_current");
    expect(rules("The report of 24 Mar 2025 settles the earlier result.", ["L2"])).not.toContain(
      "settled_as_current",
    );
  });

  test("settled_as_current: the earlier printed line quoted with its settling L reference passes", () => {
    expect(
      rules('The scan of 10 Feb 2025 read "A 4.2 x 3.1 cm complex mass in the right adnexa."', [
        "L2",
      ]),
    ).toEqual([]);
  });

  test("settled_as_current: settles with no cited settled result fails", () => {
    expect(rules("The report of 4 Aug 2026 settles the earlier result.", ["R6:hba1c"])).toContain(
      "settled_as_current",
    );
  });

  test("paraphrased_study: a retold or misquoted printed line fails", () => {
    expect(
      rules("The ultrasound of 10 Feb 2025 shows a complex mass near the adnexa.", ["R1:S1"]),
    ).toContain("paraphrased_study");
    expect(rules('The ultrasound of 10 Feb 2025 reads "A small cyst."', ["R1:S1"])).toContain(
      "paraphrased_study",
    );
    expect(rules("Your pelvis ultrasound is from 10 Feb 2025.", ["R1:S1"])).toEqual([]);
  });

  test("a worry refusal checks its fact sentences", () => {
    expect(rules("Your HbA1c was 6.1% on 4 Aug 2026.", ["R6:hba1c"], "refuse")).toContain(
      "number_not_in_fact",
    );
  });

  test("wrong_date: every date form is checked against the cited dates", () => {
    expect(rules("Your HbA1c was 5.9% on 14 Sep.", ["R6:hba1c"])).toContain("wrong_date");
    expect(rules("Your HbA1c was 5.9% in March.", ["R6:hba1c"])).toContain("wrong_date");
    expect(rules("Your HbA1c was 5.9% on Aug 5, 2026.", ["R6:hba1c"])).toContain("wrong_date");
    expect(rules("Your HbA1c was 5.9% on Aug 4, 2026.", ["R6:hba1c"])).toEqual([]);
    expect(rules("Your HbA1c was 5.9% on the 4th of August.", ["R6:hba1c"])).toEqual([]);
    expect(rules("Your HbA1c was 5.6% in 2024.", ["R2:hba1c"])).toContain("wrong_date");
    expect(rules("Your HbA1c was 5.6% in 2025.", ["R2:hba1c"])).toEqual([]);
  });

  test("number_not_in_fact: only the numbers of the cited fields count, with their sign", () => {
    expect(rules("Your HbA1c rose by 2 points on 4 Aug 2026.", ["R6:hba1c"])).toContain(
      "number_not_in_fact",
    );
    expect(rules("Your Vitamin B12 was 2000 pg/mL on 4 Aug 2026.", ["R6:vitamin_b12"])).toEqual([]);
    expect(rules("The change was -0.3 pg/mL.", ["R6:vitamin_b12"])).toEqual([]);
    expect(rules("The change was +0.3 pg/mL.", ["R6:vitamin_b12"])).toContain("number_not_in_fact");
  });

  test("a quote counts only when it holds whole printed sentences", () => {
    expect(rules('Your abdomen ultrasound reads "No evidence of malignancy."', ["R3:S1"])).toEqual(
      [],
    );
    expect(rules('Your abdomen ultrasound reads "malignancy".', ["R3:S1"])).toEqual(
      expect.arrayContaining(["diagnosis_word", "paraphrased_study"]),
    );
    expect(
      rules('Your abdomen ultrasound reads "No evidence of malignancy. You have a tumour."', [
        "R3:S1",
      ]),
    ).toEqual(expect.arrayContaining(["diagnosis_word", "paraphrased_study"]));
  });

  test("uncited: a sentence with no cite fails, apart from the fixed lines", () => {
    expect(rules("You may have PCOS.", [])).toEqual(
      expect.arrayContaining(["uncited", "diagnosis_word"]),
    );
    expect(rules("Eat less sugar and walk daily.", [])).toEqual(["uncited"]);
    expect(rules("Ask your doctor to explain it.", [])).toEqual([]);
  });

  test("unknown_ref: a word that only looks like a reference passes", () => {
    expect(rules("The L4 level of your ultrasound is from 10 Feb 2025.", ["R1:S1"])).not.toContain(
      "unknown_ref",
    );
  });

  test("treatment_word: only cited follow-up or catalog text lifts a treatment word", () => {
    expect(rules("Ask your doctor about a statin for your ultrasound.", ["R1:S1"])).toContain(
      "treatment_word",
    );
    expect(rules("Ask your doctor about atorvastatin.", ["R6:hba1c"])).toContain("treatment_word");
  });

  test("a unit with digits, and a range end near 2000 after a word, stay numbers", () => {
    expect(rules("Your platelets were 250 10^3/µL on 4 Aug 2026.", ["R6:platelets"])).toEqual([]);
    expect(rules("The lab range runs from 150 to 2000 10^3/µL.", ["R6:platelets"])).toEqual([]);
  });

  test("unknown_ref: a made-up reference in the text fails", () => {
    expect(rules("Report R7 holds your HbA1c of 5.9% on 4 Aug 2026.", ["R6:hba1c"])).toContain(
      "unknown_ref",
    );
  });

  test("treatment_word: a cited marker name such as fasting insulin or Cystatin C is not a treatment word", () => {
    refs.set("R7:insulin_fasting", {
      cite: { kind: "value", reportId: "r7", target: "insulin_fasting" },
      fact: "insulin_fasting: Fasting insulin. R7:insulin_fasting 16.8 µIU/mL watch, 15 Sep 2026",
      dates: ["2026-09-15"],
      numbers: [16.8],
      names: ["Fasting insulin"],
    });
    expect(
      rules("Your fasting insulin was 16.8 µIU/mL on 15 Sep 2026.", ["R7:insulin_fasting"]),
    ).toEqual([]);
    expect(rules("Ask your doctor about insulin shots.", ["R6:hba1c"])).toContain("treatment_word");
    expect(rules("Ask your doctor about rosuvastatin.", ["R6:hba1c"])).toContain("treatment_word");
  });
});

const chest: SnapshotStudy = {
  id: "ct",
  reportId: "r6",
  pageIndex: 0,
  kind: "ct",
  bodyRegion: "Chest",
  performedAt: "2026-08-04",
  labName: null,
  impression: "A left lung mass.",
  result: null,
  findingsText: null,
  measurements: [],
};
const xray = { ...chest, id: "xray", reportId: "r1", kind: "xray", impression: "A chest mass." };
const ctReport = "Your CT chest report prints a mass.";
const ctQuote = 'The CT report prints "A left lung mass."';
const rightMass = "Your CT prints a right lung mass.";
const mass = "Your CT prints a mass.";

type StudyCase = {
  text: string;
  cites?: string[];
  open?: Partial<SnapshotStudy>;
  previous?: SnapshotStudy | null;
  key?: string;
  next?: { text: string; cites: string[] };
  pass?: boolean;
  secondSettlement?: boolean;
  rule?: string;
};

const studyCases: StudyCase[] = [
  { text: ctReport, pass: true },
  { text: ctQuote, cites: ["R6:S1"], pass: true },
  { text: ctQuote, cites: ["F1", "R6:S1"], pass: true },
  { text: "Your CT prints a left lung mass." },
  { text: "The chest CT scan report of 4 Aug 2026 says: “A left lung mass.”", pass: true },
  { text: mass, open: { impression: null, result: "A left lung mass." }, pass: true },
  { text: rightMass, open: { impression: "A right\nlung mass." } },
  { text: mass, open: { impression: "A 3.5 x 2 cm mass in the right upper lobe." }, pass: true },
  { text: "Your CT prints a lung mass." },
  { text: mass, open: { impression: "Right lung mass in CXR." } },
  {
    text: 'The CT report prints "Right lung mass on X-ray."',
    cites: ["R6:S1"],
    open: { impression: "Right lung mass on X-ray." },
  },
  {
    text: 'The CT report prints "Right lung mass on USG."',
    cites: ["R6:S1"],
    open: { impression: "Right lung mass on USG." },
  },
  {
    text: 'The CT report prints "Right lung mass in CXR."',
    cites: ["R6:S1"],
    open: { impression: "Right lung mass in CXR." },
  },
  {
    text: "Your CT prints a bladder calculus.",
    open: { impression: "Gall bladder calculus." },
    key: "calculus",
  },
  { text: "Your CT prints a head mass.", open: { impression: "Pancreatic head mass." } },
  {
    text: "Your CT prints a left kidney stone.",
    open: { impression: "Left kidney\nStone in right kidney" },
    key: "calculus",
  },
  { text: mass, open: { impression: "No mass is seen now.", result: "Left lung mass." } },
  { text: mass, open: { result: "No mass is seen now." } },
  { text: mass, open: { impression: "A nodule.", result: "Left lung mass." }, pass: true },
  { text: ctQuote, cites: ["R6:S1"], open: { result: "No mass is seen now." }, pass: true },
  {
    text: 'The CT report prints "A left lung mass. The right lung is clear."',
    cites: ["R6:S1"],
    open: { impression: "A left lung mass. The right lung is clear." },
    pass: true,
  },
  { text: ctQuote, cites: ["R6:S1"], open: { impression: "A left lung mass. It has regressed." } },
  { text: rightMass, open: { impression: "Normal right lung, mass in left lung." } },
  { text: rightMass, open: { impression: "1) Fibrosis in right lung\n2) Mass in left lung" } },
  {
    text: 'The CT report prints "lung mass."',
    cites: ["R6:S1"],
    open: { impression: "No evidence of rt. lung mass." },
  },
  { text: "Your CT prints a lung mass.", open: { impression: "No evidence of rt. lung mass." } },
  {
    text: "Your CT prints a pleural effusion.",
    open: { impression: "Pleural effusion (-)." },
    key: "effusion",
  },
  {
    text: "Your MRI prints a mass.",
    open: { kind: "mri", bodyRegion: "Breast", impression: "Non-mass enhancement in left breast." },
  },
  { text: "Your CT prints an ovarian mass.", open: { impression: "Non-ovarian mass." } },
  { text: rightMass, open: { impression: "Findings suggestive of right lung mass." } },
  { text: rightMass, open: { impression: "Status post resection of right lung mass." } },
  { text: rightMass, open: { impression: "The right lung mass has completely regressed." } },
  { text: rightMass, open: { impression: "R/O right lung mass." } },
  { text: ctReport, next: { text: "Ask your doctor to explain it.", cites: [] }, pass: true },
  { text: ctReport, next: { text: mass, cites: ["F1"] }, pass: true },
  {
    text: "Your CT pelvis prints a mass.",
    open: { bodyRegion: "Pelvis", impression: "A mass." },
    previous: chest,
    pass: true,
  },
  { text: rightMass, open: { impression: "Left lung mass with right pleural effusion." } },
  { text: rightMass, open: { impression: "Left lung mass, no right lung mass." } },
  {
    text: "Your CT prints a kidney mass.",
    open: { bodyRegion: "Abdomen", impression: "A liver mass, both kidneys are normal." },
  },
  { text: "Your CT mass has resolved." },
  { text: "The mass on your CT is gone." },
  { text: "A later scan cleared the CT mass." },
  { text: "A mass appears on your CT and on your chest scan." },
  { text: "Your CT prints a mass, and so does your chest scan." },
  { text: "All your scans including the CT print a mass." },
  { text: "Your CT shows the mass on your skiagram." },
  { text: 'Your CT and chest scan read "A left lung mass."', cites: ["R6:S1"] },
  { text: "Your CT prints an upper lobe mass.", open: { impression: "A left lower lobe mass." } },
  {
    text: "Your CT chest prints a right lung mass.",
    open: { findingsText: "Comparison: chest X-ray showed a right lung mass." },
  },
  {
    text: "Your CT prints a pleural effusion.",
    open: { findingsText: "Pleural effusion: Nil." },
    key: "effusion",
  },
  {
    text: 'Your CT reads "Right lung mass."',
    cites: ["R6:S1"],
    open: { impression: "No evidence of focal\nright lung mass." },
  },
  { text: "Your CT prints a benign mass." },
  { text: "Your CT mass is smaller now." },
  { text: ctReport, next: { text: "Your X-ray report shows it as well.", cites: ["R1:S1"] } },
  { text: ctReport, next: { text: "It has resolved.", cites: ["F1"] } },
  { text: ctReport, next: { text: "The report of 24 Mar 2025 settles it.", cites: ["L1"] } },
  { text: ctReport + " It has resolved." },
  { text: "Your CT prints a lung mass.", open: { bodyRegion: "Abdomen" }, previous: chest },
  {
    text: "Your CT whole body prints a mass.",
    open: { bodyRegion: "Whole body" },
    previous: chest,
  },
  { text: ctReport, previous: { ...chest, bodyRegion: "Whole body" } },
  { text: mass, open: { impression: "Possible lung mass." } },
  { text: mass, open: { impression: "X-ray shows a mass." } },
  { text: mass, open: { impression: "A nodule." } },
  { text: mass, open: { impression: "Body mass." } },
  { text: mass, open: { impression: null, findingsText: "A mass." } },
  { text: ctReport, previous: { ...chest, bodyRegion: null } },
  { text: ctReport, previous: { ...chest, bodyRegion: "Lungs" } },
  { text: mass, previous: null },
  { text: ctReport, secondSettlement: true },
  { text: mass, cites: ["F1", "L1"], rule: "paraphrased_study" },
  { text: mass, cites: ["F1", "L2"] },
  { text: mass, cites: ["R1:S1"] },
  { text: mass, cites: ["R6"] },
  { text: mass, cites: ["F2"] },
  { text: mass, cites: ["F1", "R1:S1"] },
  { text: mass, cites: ["F1", "F9"] },
  { text: "The CT mass is settled." },
  { text: "Your scan prints a mass." },
  { text: "Your X-ray prints a mass." },
  { text: "Your CT and X-ray print a mass." },
  { text: "Your CT prints a mass with an X-ray finding." },
  { text: "Your CT prints a mass while the scan prints a mass." },
  { text: "Your CT prints a mass in both lungs." },
  { text: "Your CT prints an adnexal mass." },
  { text: "Your CT prints a mass, and your scan shows a mass." },
  { text: "The earlier CT mass appears here." },
  { text: "Your CT shows the sonogram mass." },
  { text: "Your CT shows the mass too." },
  { text: "Your CT showed a mass before." },
  { text: "Your old CT shows a mass." },
  { text: "Your first CT shows a mass." },
  { text: "Your last CT shows a mass." },
  { text: "Your CT shows a mass on sonograms." },
  { text: "Your CT film shows a mass." },
  { text: "Your CT films show a mass." },
  { text: "Your CT shows the MR mass." },
  { text: "Your CT prints a liver mass.", open: { impression: "A chest mass. Liver is normal." } },
  { text: rightMass, open: { impression: "A chest mass. No right lung mass." } },
  { text: rightMass, open: { impression: "A chest mass. A right lung nodule." } },
];

test.each(studyCases)("checks the cited study for $text (case %#)", (row) => {
  const study = { ...chest, ...row.open };
  const previous = row.previous === undefined ? xray : row.previous;
  const resolved = {
    ...settled[0]!,
    earlier: previous?.impression ?? "A mass.",
    later: "No chest mass.",
    subject: row.key ?? "mass",
    alertKeys: [row.key ?? "mass"],
    study: previous ?? undefined,
  };
  const finding: ContextRef = {
    cite: { kind: "finding", reportId: study.reportId, target: "f1" },
    dates: ["2026-08-04"],
    numbers: [],
    fact: "CT chest mass",
    studies: [study],
  };
  const scans = new Map(refs);
  scans.set("F1", finding);
  scans.set("F2", { ...finding, studies: [study, xray] });
  scans.set("L1", {
    ...refs.get("L2")!,
    settlement: resolved,
    quotes: [resolved.earlier, resolved.later],
  });
  for (const scan of [study, xray]) {
    scans.set(`${scan.reportId.toUpperCase()}:S1`, {
      ...finding,
      cite: { kind: "study", reportId: scan.reportId, target: scan.id },
      studies: [scan],
      quotes: [scan.impression, scan.result, scan.findingsText].flatMap(
        (line) => line?.split("\n") ?? [],
      ),
    });
  }
  const sentences = [{ text: row.text, cites: row.cites ?? ["F1"] }];
  if (row.next) sentences.push(row.next);
  const results = [resolved];
  if (row.secondSettlement) results.push({ ...resolved, study: chest });
  const { problems } = validateAnswer(
    { kind: "answer", sentences },
    { refs: scans, settled: results },
  );
  if (row.pass) expect(problems).toEqual([]);
  else expect(problems.map(({ rule }) => rule)).toContain(row.rule ?? "settled_as_current");
});
