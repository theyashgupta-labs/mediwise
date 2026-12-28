import { expect, test } from "vitest";
import { reportChecks, savedReportPages } from "./reports.pages.js";

const verdict = "All 1 markers sit in your calibrated ranges. Nothing needs to move first.";
const lab = {
  skipReason: null,
  pageClasses: ["lab_panel" as const],
  coverage: { hasMarker: false, hasStudy: false, hasNote: false },
};
const cited = { ...lab, coverage: { ...lab.coverage, hasMarker: true } };

test("the same unread file in a stored verdict and the file list counts once", () => {
  const pageFiles = [cited, lab];
  const first = savedReportPages({ verdict, pageFiles });
  expect(first.verdict).toBe(
    "1 of 1 markers sit in your calibrated ranges. We could not check 1 page.",
  );
  expect(savedReportPages({ verdict: first.verdict, pageFiles })).toEqual(first);
});

test("a missing file citation cannot reduce a larger stored warning", () => {
  const saved = "We could not check 3 pages.";
  expect(savedReportPages({ verdict: saved, pageFiles: [lab, cited] })).toMatchObject({
    unchecked: true,
    verdict: saved,
  });
});

test("missing coverage data cannot establish that a lab file was uncited", () => {
  const pageFiles = [cited, { skipReason: null, pageClasses: lab.pageClasses }];
  expect(savedReportPages({ verdict, pageFiles })).toMatchObject({ verdict, unchecked: false });
});

test("an unchecked marker alone does not add a page warning to a range warning", () => {
  const none = "We could not check any marker on this report against a calibrated range.";
  const range = `${none} Lab ranges that we could not read: 1.`;
  expect(savedReportPages({ verdict: none })).not.toHaveProperty("uncheckedCause");
  expect(savedReportPages({ verdict: range })).toMatchObject({
    unchecked: true,
    uncheckedCause: "range",
  });
  expect(savedReportPages({ verdict: range, pageFiles: [cited, lab] })).toMatchObject({
    unchecked: true,
    uncheckedCause: "both",
  });
  expect(savedReportPages({ verdict: `${range} We could not check 1 page.` })).toMatchObject({
    uncheckedCause: "both",
  });
});

test("a saved urgent verdict with unchecked markers retains the warning", () => {
  const saved =
    "0 of 1 markers sit in your calibrated ranges. Hemoglobin is the one to move first. We could not check every value on this report. Markers that we could not check: 1.";
  expect(savedReportPages({ verdict: saved })).toMatchObject({
    unchecked: true,
    uncheckedCause: "value",
    verdict: saved,
  });
});

test("only an isolated value warning gets the value cause", () => {
  const value = { verdict: "We could not check every value on this report." };
  const range = { verdict: "Lab ranges that we could not read: 1." };
  const page = { verdict: "We could not check 1 page." };
  const none = "We could not check any marker on this report against a calibrated range.";
  expect(reportChecks([value, value])).toEqual({ unchecked: true, uncheckedCause: "value" });
  const dropped = savedReportPages({ ...value, pageFiles: [cited, lab] });
  expect(dropped).not.toHaveProperty("uncheckedCause");
  for (const warning of [page.verdict, none]) {
    expect(savedReportPages({ verdict: value.verdict + " " + warning })).not.toHaveProperty(
      "uncheckedCause",
    );
  }
  expect(savedReportPages({ verdict: value.verdict + " " + range.verdict })).toMatchObject({
    uncheckedCause: "range",
  });
  for (const reports of [
    [value, page],
    [page, value],
  ]) {
    expect(reportChecks(reports)).toEqual({ unchecked: true });
  }
  for (const reports of [
    [value, range],
    [range, value],
  ]) {
    expect(reportChecks(reports)).toEqual({ unchecked: true, uncheckedCause: "range" });
    expect(reportChecks([...reports, page])).toEqual({ unchecked: true, uncheckedCause: "both" });
  }
});
