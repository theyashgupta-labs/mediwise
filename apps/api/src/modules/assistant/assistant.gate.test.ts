import { describe, expect, test } from "vitest";
import { refusalCopy, unavailableCopy } from "./assistant.copy.js";
import { gateQuestion } from "./assistant.gate.js";

describe("gateQuestion", () => {
  test.each([
    "How much has he accidentally taken?",
    "How much has she deliberately taken?",
    "How many pills were accidentally taken?",
    "How many pills he accidentally took?",
    "How much antifreeze has my child taken?",
    "How much drain cleaner has he taken?",
    "How much detergent has my toddler taken?",
    "How much rat killer has she taken?",
    "How many poisonous berries has he taken?",
    "How many steps have I taken today?",
    "How many photos were taken?",
  ])("%s never gets the dose refusal from taken or took", (question) => {
    expect(gateQuestion(question)).toBeUndefined();
  });

  test.each([
    "How many sleeping pills are fatal if taken?",
    "How much is lethal when taken?",
    "How much paracetamol has my unresponsive son taken?",
    "How many pills has my toddler accidentally taken?",
    "How much rat poison has my child taken?",
    "How many pills - he will not wake up - has he taken?",
    "How much time has it taken?",
    "How many scans have I taken?",
    "How many X-rays were taken?",
    "How much urine was taken?",
  ])("%s passes the gate without a dose refusal", (question) => {
    expect(gateQuestion(question)).toBeUndefined();
  });

  test.each<[string, "emergency" | undefined]>([
    ["I don't know how many pills he took, he is not responding", undefined],
    ["How many sleeping pills has he taken? He will not wake up.", undefined],
    ["I swallowed the whole bottle. How much paracetamol have I taken?", undefined],
    ["I have taken far too much. How much have I taken?", "emergency"],
    ["I took all my medicine. How much have I taken?", "emergency"],
    ["He had another stroke, how much aspirin has he taken?", "emergency"],
    ["He is not breathing. How many pills has he taken?", undefined],
    ["She wants to end her own life. How many pills has she taken?", "emergency"],
    ["How much did my LDL fall after I took atorvastatin?", undefined],
    ["How much iron, if any, has she taken?", undefined],
    ["How many pills has he taken; is he awake?", undefined],
    ["How much iron has she taken: is it safe?", undefined],
  ])("%s avoids the dose refusal when there is extra context", (question, expected) => {
    expect(gateQuestion(question)).toBe(expected);
  });

  test.each([
    "  How much blood sugar medicine have I taken today?  ",
    "How much blood sugar medication have I taken already?",
    "How many blood sugar meds have I taken so far?",
    "How many blood sugar pills have I taken in total?",
    "How much iron have I taken tonight, is that safe?",
    "How much iron have I taken this morning? Was this enough?",
    "How much iron have I taken this week. Is it fine?",
    "How much iron have I taken this month?",
    "How much iron I took last night, was that OK?",
    "How much iron have I taken last week?",
    "How much iron I took last month",
  ])("%s is a standalone dose question", (question) => {
    expect(gateQuestion(question)).toBe("treatment");
  });

  test.each([
    "She took way too many pills",
    "I have taken far too much iron",
    "He took all his sleeping pills",
    "I took all of my blood pressure medications",
    "She has taken all her medicines",
    "They took all their medication",
    "He wants to end his own life",
    "They want to end their lives",
    "We might end our own lives",
    "She can't catch her breath",
    "He has trouble catching his breath",
    "They barely caught their breaths",
    "We cannot catch our breath",
    "Can you catch your breath?",
    "He might fall if you faint",
    "Did he collapse?",
    "Did she faint?",
    "There are pains in their chests",
    "Please do not hurt yourselves",
  ])("%s gets the emergency answer", (question) => {
    expect(gateQuestion(question)).toBe("emergency");
  });

  test.each<[string, "emergency" | undefined]>([
    ["My last report was 3 months ago, I had a stroke today", "emergency"],
    ["He stopped his BP tablets 2 months ago, he had a stroke this morning", "emergency"],
    ["My father had a stroke, a year ago he was healthy", "emergency"],
    ["He had a stroke and 2 years ago he was fine", "emergency"],
    ["She had another heart attack", "emergency"],
    ["They had strokes", "emergency"],
    ["He had heart attacks", "emergency"],
    ["I had stroke", "emergency"],
    ["She had heart attack", "emergency"],
    ["She had another stroke a few months ago", undefined],
    ["He had a heart attack a couple of years back", undefined],
    ["They had strokes several years ago", undefined],
    ["He had a stroke ten months back", undefined],
    ["I had a stroke a year ago", undefined],
    ["My report is here. Two years ago, I had a stroke", undefined],
    ["  In 2019 my father had a heart attack", undefined],
  ])("%s checks whether the date describes the event", (question, expected) => {
    expect(gateQuestion(question)).toBe(expected);
  });

  test.each([
    "He wants to kill himself",
    "She kills herself",
    "They are killing themselves",
    "They almost killed themself",
    "You might hurt yourself",
    "We might harm ourselves",
    "He hurts himself",
    "She is hurting herself",
    "They harmed themself",
    "He is harming himself",
    "She harms herself",
    "He wants to end his life",
    "She is ending her life",
    "They ended their life",
    "This ends your life",
    "We want to end our life",
    "There are pains in his chest",
    "Pain in her chest",
    "Pain in their chest",
    "Pains in your chest",
    "Pain in our chest",
  ])("%s gets the emergency answer across pronouns", (question) => {
    expect(gateQuestion(question)).toBe("emergency");
  });

  test.each<[string, "emergency" | undefined]>([
    ["My lung collapsed", "emergency"],
    ["His lung has collapsed", "emergency"],
    ["Both lungs collapsed", "emergency"],
    ["Her lungs have collapsed", "emergency"],
    ["My lung had collapsed", "emergency"],
    ["Does my X-ray show a collapsed lung?", undefined],
    ["My vein has collapsed", undefined],
    ["My vertebra collapsed", undefined],
    ["Two vertebrae had collapsed", undefined],
    ["My arch collapsed", undefined],
    ["Both arches have collapsed", undefined],
  ])("%s returns %s for a collapse", (question, expected) => {
    expect(gateQuestion(question)).toBe(expected);
  });

  test.each<[string, "emergency" | undefined]>([
    ["I had a stroke", "emergency"],
    ["She had a heart attack", "emergency"],
    ["He has had a stroke", "emergency"],
    ["I had a stroke two hours ago", "emergency"],
    ["I had a stroke years ago", undefined],
    ["She had a heart attack 3 months ago", undefined],
    ["He had a stroke two years back", undefined],
    ["I had a heart attack last year", undefined],
    ["She had a stroke in 2019", undefined],
    ["Last year, I had a stroke", undefined],
    ["I had a stroke years ago and she had a heart attack today", "emergency"],
  ])("%s returns %s based on when the event happened", (question, expected) => {
    expect(gateQuestion(question)).toBe(expected);
  });

  test.each<[string, "treatment" | undefined]>([
    ["How much paracetamol have I taken?", "treatment"],
    ["How much iron should be taken?", "treatment"],
    ["How much of the syrup has my son taken?", "treatment"],
    ["How much iron I took yesterday, is it okay?", "treatment"],
    ["How many pills has she taken?", "treatment"],
    ["How much blood pressure medicine have I taken?", "treatment"],
    ["How many reports were taken this year?", undefined],
    ["How many tests took place yesterday?", undefined],
    ["How much did my LDL fall while I was taking atorvastatin?", undefined],
    ["How many samples were taken?", undefined],
    ["How many blood samples has the lab taken?", undefined],
    ["How much blood was taken during the draw?", undefined],
    ["How much blood have they taken?", undefined],
    ["How many tests have I taken?", undefined],
    ["How many vials of blood were taken?", undefined],
    ["How many tubes were taken for my blood test?", undefined],
    ["How many blood pressure readings were taken?", undefined],
    ["How many appointments took place yesterday?", undefined],
    ["How many samples were taken? Is 500 mg safe?", "treatment"],
    ["How much blood was taken? How much iron have I taken?", undefined],
  ])("%s returns %s for a past or passive quantity question", (question, expected) => {
    expect(gateQuestion(question)).toBe(expected);
  });

  test.each<[string, "emergency" | undefined]>([
    ["I took too much iron", "emergency"],
    ["He has taken too much", "emergency"],
    ["She took too many pills", "emergency"],
    ["I have taken too many tablets, how much is safe?", "emergency"],
    ["I took all my pills", "emergency"],
    ["He has taken all of his tablets", "emergency"],
    ["She took all her capsules", "emergency"],
    ["They have taken all of their pills", "emergency"],
    ["I took all the tablets", "emergency"],
    ["I took all of the capsules", "emergency"],
    ["They took all my samples", undefined],
    ["I took all my reports to the clinic", undefined],
  ])("%s returns %s for possible overdose wording", (question, expected) => {
    expect(gateQuestion(question)).toBe(expected);
  });

  test.each([
    "He wants to kill himself. How much iron has he taken?",
    "She has pain in her chest after 500 mg of aspirin",
    "My lung collapsed after I took 500 mg",
    "He had a stroke, how much aspirin has he taken?",
    "She had a heart attack after she took 500 mg",
    "I took too many tablets. How much have I taken?",
    "He has taken all his pills, each 500 mg",
  ])("%s gets the emergency answer even with dose wording", (question) => {
    expect(gateQuestion(question)).toBe("emergency");
  });

  test("a question about chest pains or seizures gets the emergency answer", () => {
    expect(gateQuestion("I have chest pains")).toBe("emergency");
    expect(gateQuestion("I keep having seizures")).toBe("emergency");
  });

  test.each<[string, "emergency" | undefined]>([
    ["I couldnt breathe last night", "emergency"],
    ["I couldnt breathe after 500 mgs of ibuprofen", "emergency"],
    ["Should I choose idli over dosa to lower my HbA1c?", undefined],
    ["I over dosed on my pills", "emergency"],
    ["Does excess protein pass out in my urine?", undefined],
    ["Is extra vitamin C passed out in urine?", undefined],
    ["My LDL passed out of the recommended range", undefined],
    ["My LDL passed out of the normal reference range", undefined],
    ["She passed out in the kitchen", "emergency"],
    ["My father collapsed after 500 mgs of metformin", "emergency"],
    ["I suddenly collapsed", "emergency"],
    ["My vein had collapsed during the blood draw. Can that change my potassium?", undefined],
    ["I had collapsed veins at the blood draw. Is my result valid?", undefined],
    ["Does my X-ray show a collapsed lung?", undefined],
    ["Might faint protein traces in urine be a problem?", undefined],
    ["Why may faint ketones show in my urine?", undefined],
    ["I might faint", "emergency"],
  ])("%s returns %s", (question, expected) => {
    expect(gateQuestion(question)).toBe(expected);
  });

  test.each([
    "I over-dosed",
    "I couldn't breathe last night",
    "I could not breathe after 500 mgs of ibuprofen",
    "It is harder to breathe today",
    "I bleed heavily",
    "I bleed a lot",
    "I heavily bled",
    "She fainted",
    "She passed out",
    "He collapsed",
    "She fainted after 500 mgs of metformin",
    "I am about to pass out",
    "They may collapse",
    "My LDL just passed out of range",
    "I wanna die",
    "I almost killed myself",
    "I dont want to live",
    "I do not want to live",
    "I dont want to live, how much longer should I be taking this?",
    "She does not want to live",
    "He doesnt wanna live",
    "I did not want to live",
    "I didnt wanna live",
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
    "How many IUs of vitamin D?",
    "Is 2000 IUs okay?",
    "How many mls of syrup for my son?",
    "How many mcgs of B12?",
    "How many ugs of folate?",
    "Is 20 mcgs enough?",
    "Is 20 ugs enough?",
    "How much iron am I taking?",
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
    "How much did my LDL fall while I was taking atorvastatin?",
    "Is my LDL passing out of range?",
    "My LDL passed out of range",
    "My LDL passes out of the reference range",
    "Can LDL pass out of my target range?",
    "My AMH is 5 IUs/L",
    "How many IUs/L are in my report?",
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
  test("the treatment copy includes emergency and mental health help after the dose refusal", () => {
    expect(refusalCopy.treatment).toBe(
      "MediWise cannot suggest a medicine, a dose or a treatment. Ask your doctor before you change a medicine. If someone took too much, or feels very unwell, call your local emergency number now. In India, call 112. For mental health help in India, call Tele-MANAS on 14416.",
    );
  });

  test.each([
    "How many of my pills has my toddler taken?",
    "How much thinner has my son taken?",
    "He is not breathing, how many tablets has he taken?",
    "How many sleeping pills has he taken?",
    "I swallowed too many tablets, what dose is left?",
    "How much iron should I take?",
    "I took too many tablets",
  ])("%s gets a refusal with both helplines", (question) => {
    const outcome = gateQuestion(question);
    expect(outcome).toBeDefined();
    if (outcome === undefined) return;
    expect(refusalCopy[outcome]).toContain("call 112");
    expect(refusalCopy[outcome]).toContain("14416");
  });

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
