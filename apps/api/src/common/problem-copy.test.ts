import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { AppError } from "./errors.js";
import {
  monthLimitMessage,
  pdfTrimFailureMessage,
  problemText,
  trimFailureMessage,
} from "./problem-copy.js";

test("AppError rejects messages without a translation at compile time", () => {
  // @ts-expect-error the sentence has no translation
  const error = new AppError(404, "Not in the catalog");
  expect(problemText(error.message, "hi")).toBe(error.message);
});

test("the 30-day limit tells the user when to upload the report again", () => {
  expect(monthLimitMessage).toBe(
    "You reached your limit for reading reports in the last 30 days. After the limit resets, upload the report again.",
  );
  expect(problemText(monthLimitMessage, "hi")).toBe(
    "पिछले 30 दिनों में आपकी रिपोर्ट पढ़ने की सीमा पूरी हो गई है। सीमा रीसेट होने के बाद रिपोर्ट फिर से अपलोड करें।",
  );
});

test("the trim failure explains that every file of the report was deleted", () => {
  expect(trimFailureMessage).toBe(
    "We could not remove the ID page, so we deleted every file of this report. Upload the report again.",
  );
  expect(problemText(trimFailureMessage, "hi")).toBe(
    "हम पहचान पत्र वाला पेज नहीं हटा सके, इसलिए हमने इस रिपोर्ट की हर फ़ाइल हटा दी। रिपोर्ट फिर से अपलोड करें।",
  );
});

test("stored and new report errors use the same Hindi translations", () => {
  const duplicate =
    "This file was already in your reports. If you deleted that report, upload the file again.";
  const duplicateUpload =
    "Each file in this upload was already in your reports. If you deleted a report with one of these files, upload that file again.";
  const noValues = "We found no lab values in this file. Upload a lab report.";
  const noReportValues = "We found no lab values in this report. Upload a lab report.";

  const duplicateHindi =
    "यह फ़ाइल पहले से आपकी रिपोर्ट में थी। अगर आपने वह रिपोर्ट हटा दी है, तो फ़ाइल फिर से अपलोड करें।";
  const noValuesHindi = "हमें इस फ़ाइल में लैब जाँच के मान नहीं मिले। लैब रिपोर्ट अपलोड करें।";
  expect(problemText(duplicate, "hi")).toBe(duplicateHindi);
  expect(problemText(duplicateUpload, "hi")).toBe(duplicateHindi);
  expect(problemText(noValues, "hi")).toBe(noValuesHindi);
  expect(problemText(noReportValues, "hi")).toBe(noValuesHindi);
});

test("stored trim failures keep their original Hindi translation", () => {
  const message =
    "We could not remove the ID page, so we deleted your file. Upload the report again.";
  expect(problemText(message, "hi")).toBe(
    "हम पहचान पत्र वाला पेज नहीं हटा सके, इसलिए हमने आपकी फ़ाइल हटा दी। रिपोर्ट फिर से अपलोड करें।",
  );
});

test("the Hindi PDF trim error asks for the report without the ID page", () => {
  expect(problemText(pdfTrimFailureMessage, "hi")).toBe(
    "हम इस PDF से पहचान पत्र वाला पेज नहीं हटा सके। उस पेज के बिना रिपोर्ट अपलोड करें।",
  );
});

test("the expired upload message tells Hindi readers to upload the report again", () => {
  const message = "This upload is too old. Upload the report again.";
  expect(problemText(message, "hi")).toContain("रिपोर्ट फिर से अपलोड करें");
});

test("the Hindi retry limit message tells readers to try again tomorrow", () => {
  const message = "MediWise can read your reports 10 times in one day. Try again tomorrow.";
  expect(problemText(message, "hi")).toContain("कल फिर कोशिश करें।");
});

test("the Hindi daily limit asks readers to upload the report again after the reset", () => {
  const message =
    "You reached your limit for reading reports today. After the limit resets, upload the report again.";
  expect(problemText(message, "hi")).toBe(
    "आज आपकी रिपोर्ट पढ़ने की सीमा पूरी हो गई है। सीमा रीसेट होने के बाद रिपोर्ट फिर से अपलोड करें।",
  );
});

test("stored daily limit messages keep their Hindi translation", () => {
  const message = "You reached your limit for reading reports today. Try again tomorrow.";
  expect(problemText(message, "hi")).toBe(
    "आज आपकी रिपोर्ट पढ़ने की सीमा पूरी हो गई है। कल फिर कोशिश करें।",
  );
});

test("the Hindi read failure asks for clearer photos or a smaller PDF", () => {
  const message = "We could not read this report. Upload clearer photos or a smaller PDF.";
  expect(problemText(message, "hi")).toBe("हम यह रिपोर्ट नहीं पढ़ सके। साफ़ फ़ोटो या छोटी PDF अपलोड करें।");
});

function missingTranslations(source: string) {
  if (!source.includes("problem")) return [];
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest);
  const missing: string[] = [];
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "problem"
    ) {
      for (const arg of node.arguments.slice(2, 4)) {
        if (ts.isStringLiteralLike(arg) && problemText(arg.text, "hi") === arg.text)
          missing.push(arg.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return missing;
}

test("the scan detects missing problem titles and details", () => {
  expect(missingTranslations('problem(c, 400, "Missing title", "Missing detail")')).toEqual([
    "Missing title",
    "Missing detail",
  ]);
});

test("every literal problem title and detail has a Hindi translation", () => {
  const root = join(import.meta.dirname, "..");
  const missing = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
    .flatMap((entry) => {
      const path = join(entry.parentPath, entry.name);
      return missingTranslations(readFileSync(path, "utf8")).map((text) => ({ path, text }));
    });
  expect(missing).toEqual([]);
});

test.each(["Unauthorized", "Service Unavailable", "Content Too Large", "Too Many Requests"])(
  "the Hindi title for %s ends with a danda before its detail",
  (title) => {
    expect(problemText(title, "hi")).toMatch(/।$/);
  },
);

test("the Hindi upload error lists the supported file types", () => {
  expect(problemText("Upload a PDF or photos in JPEG, PNG or WebP", "hi")).toBe(
    "PDF या JPEG, PNG या WebP फ़ोटो अपलोड करें",
  );
});

test.each([
  [
    "One page has more than 30,000 characters. Upload photos of the pages instead of the PDF.",
    "एक पेज पर 30,000 से ज़्यादा अक्षर हैं। PDF की जगह पेजों के फ़ोटो अपलोड करें।",
  ],
  [
    "This report has more than 100 pages. Upload 100 pages or fewer.",
    "इस रिपोर्ट में 100 से ज़्यादा पेज हैं। 100 या उससे कम पेज अपलोड करें।",
  ],
  [
    "You reached your limit for reading reports in the last 30 days. Try again later.",
    "पिछले 30 दिनों में आपकी रिपोर्ट पढ़ने की सीमा पूरी हो गई है। बाद में फिर कोशिश करें।",
  ],
])("Hindi explains the limit for '%s'", (english, hindi) => {
  expect(problemText(english, "hi")).toBe(hindi);
});
