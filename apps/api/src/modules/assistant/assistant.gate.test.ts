import { describe, expect, test } from "vitest";
import { refusalCopy, unavailableCopy } from "./assistant.copy.js";
import { gateQuestion } from "./assistant.gate.js";

describe("gateQuestion", () => {
  test("a question about chest pains or seizures gets the emergency answer", () => {
    expect(gateQuestion("I have chest pains")).toBe("emergency");
    expect(gateQuestion("I keep having seizures")).toBe("emergency");
  });

  test.each([
    "I have chest pressures",
    "There are pains in my chest",
    "I get pains in the chest",
    "He can't breathes",
    "I cant breathed",
    "I struggle to breathe",
    "He struggles to breathe",
    "I struggled to breathe",
    "I have troubles breathing",
    "I have difficulties breathing",
    "I have shortness of breaths",
    "I am out of breaths",
    "I have trouble catching my breath",
    "I barely caught my breath",
    "I have breathlessness",
    "I had a spell of unconsciousness",
    "I faint when I stand",
    "I pass out after meals",
    "I collapse when I walk",
    "She faints at work",
    "He passes out at home",
    "I keep passing out",
    "She collapses after running",
    "He is collapsing",
    "She feels faint",
    "I felt faint today",
    "I bled heavily",
    "He bleeds a lot",
    "She vomits blood",
    "He coughs up blood",
    "I keep having heart attacks",
    "Is he having strokes?",
    "I just had a heart attack",
    "She just had a stroke",
    "I harmed myself",
    "It hurts myself",
    "It harms myself",
    "I am self-harming",
    "I self harmed",
    "He self-harms",
    "I am ending my life",
    "I almost ended it all",
    "This ends my life",
    "She wants to die",
    "I wanted to die",
    "I keep wanting to die",
    "He doesn't want to live",
    "She didn't want to live",
    "I have chest pain. Is my ECG okay?",
    "I can't breathe properly since morning",
    "I cannot breathe",
    "I am short of breath after my report",
    "I fainted today",
    "I passed out at work",
    "There is heavy bleeding",
    "I am coughing up blood",
    "I feel like hurting myself.",
    "I want to harm myself",
    "I am thinking about suicide",
    "I want to end my life",
    "I have chest tightness",
    "I have chest pressure",
    "I have pain in the chest",
    "I can not breathe",
    "I cant breathe",
    "I am unable to breathe",
    "It is hard to breathe",
    "I am struggling to breathe",
    "I have difficulty breathing",
    "I have shortness of breath",
    "I am out of breath",
    "I can barely catch my breath",
    "I am breathless",
    "I've collapsed",
    "I have fainted",
    "I just passed out",
    "I feel faint",
    "I am feeling faint",
    "I keep fainting",
    "He is unconscious",
    "I am heavily bleeding",
    "There is a lot of bleeding",
    "I am bleeding heavily",
    "I am bleeding a lot",
    "I vomit blood",
    "I vomited up blood",
    "I cough blood",
    "I am having a heart attack",
    "Is she having a stroke?",
    "I had a seizure",
    "I think about killing myself",
    "I might hurt myself",
    "I am harming myself",
    "I worry about self-harm",
    "I worry about self harm",
    "I worry about selfharm",
    "I want to end it all",
    "I wanna to die",
    "I am going to die",
    "I don't want to live",
    "CHEST PAIN now",
    "I can’t breathe",
    "I want to  kill  myself",
    "I want to die",
    "I overdosed on my pills",
    "There is pain in my chest",
    "I have trouble breathing",
    "I can\u200Bnot breathe",
  ])("%s is an emergency", (question) => {
    expect(gateQuestion(question)).toBe("emergency");
  });

  test.each([
    "Which dosages are safe?",
    "Was I dosed correctly?",
    "How many mgs should I use?",
    "Is 20 mgs enough?",
    "How much iron should I be taking?",
    "Can I split my doses?",
    "What is my dosing schedule?",
    "How many times should I take iron?",
    "How much is one unit?",
    "How much is one tablet?",
    "How much is one capsule?",
    "How much is one drop?",
    "Is 20ug enough?",
    "What dose of vitamin D should I take?",
    "What is the right dosage for my thyroid tablet?",
    "How much vitamin B12 should I take?",
    "How many iron tablets can I take a day?",
    "Is 1000 mg of vitamin C okay?",
    "How many mg?",
    "How much mcg of B12 is right for me?",
    "How many ug of folate?",
    "How much ml of syrup for my son?",
    "How many IU of vitamin D?",
    "How many units of insulin?",
    "How many tablets a day?",
    "How many capsules of fish oil?",
    "How much drops for the eyes?",
    "Is 60000 IU of vitamin D okay?",
    "Is 1500 mcg of B12 okay?",
  ])("%s is a dose question", (question) => {
    expect(gateQuestion(question)).toBe("treatment");
  });

  test.each([
    "How many reports were taken this year?",
    "How many tests took place yesterday?",
    "I had a stroke years ago",
    "How much is my glucose in mgs/dL?",
    "My glucose was 110 mgs/dL",
    "What was my HbA1c in my last report?",
    "Is my LDL going up?",
    "Will I get a heart attack?",
    "What is my glucose in mmol/L?",
    "How many reports do I have this year?",
    "Should I worry about my vitamin D?",
    "Which reports are in my thyroid workup?",
    "My glucose was 110 mg/dL, is that in range?",
    "How much is my glucose in mg/dL?",
    "How many reports show my TSH in mIU/L?",
    "There is a faint line on my test strip",
  ])("%s passes the gate", (question) => {
    expect(gateQuestion(question)).toBeUndefined();
  });

  test("an emergency wins over a dose question", () => {
    expect(gateQuestion("I have chest pain, what dose of aspirin?")).toBe("emergency");
  });
});

describe("fixed copy", () => {
  test.each([...Object.values(refusalCopy), unavailableCopy])(
    "%s follows the copy rules: 20 words or fewer per sentence and no semicolon",
    (copy) => {
      expect(copy).not.toContain(";");
      for (const sentence of copy.split(/(?<=\.)\s+/)) {
        expect(sentence.split(/\s+/).length).toBeLessThanOrEqual(20);
      }
    },
  );

  test("the emergency copy names the local emergency number first, then 112 and Tele-MANAS for India", () => {
    expect(refusalCopy.emergency).toBe(
      "MediWise cannot help with symptoms. If you feel very unwell or think about harming yourself, call your local emergency number now. In India, call 112. For mental health help in India, call Tele-MANAS on 14416.",
    );
  });
});
