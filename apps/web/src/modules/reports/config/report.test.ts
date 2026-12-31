import { afterEach, expect, test, vi } from "vitest";
import * as locale from "@/common/hooks/use-locale";
import { intlTag, messages } from "@/config/messages";
import { conditionValue } from "../components/marker-value";
import { formatReportDate, panelLabel } from "./report";
import { statusCounts } from "./status";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test("a capped panel is partial, 75% coverage or more is comprehensive, less is standard", () => {
  expect(panelLabel({ pct: 88 }, true)).toBe("Partial panel");
  expect(panelLabel({ pct: 88 }, false)).toBe("Comprehensive panel");
  expect(panelLabel({ pct: 75 }, false)).toBe("Comprehensive panel");
  expect(panelLabel({ pct: 60 }, false)).toBe("Standard panel");
});

test("the collection date wins over the upload date and keeps its day in every time zone", () => {
  expect(formatReportDate("2024-01-13", "2026-10-12T06:43:35.181Z")).toBe("13 Jan 2024");
});

test.each(["UTC", "Asia/Kolkata"])("an undated report names its UTC upload day in %s", (tz) => {
  vi.stubEnv("TZ", tz);
  const upload = "2026-06-01T20:00:00Z";
  expect(formatReportDate(null, upload)).toBe("Uploaded on 1 Jun 2026");

  vi.spyOn(locale, "getT").mockReturnValue(messages.hi);
  vi.spyOn(locale, "getIntlTag").mockReturnValue(intlTag("hi"));
  expect(formatReportDate(null, upload)).toBe("1 जून 2026 को अपलोड किया गया");
  expect(formatReportDate("2026-06-02", upload)).toBe("2 जून 2026");
});

test("a condition value keeps its unit, and a ratio or a text value prints alone", () => {
  expect(conditionValue(388.9, "pg/mL")).toBe("388.9 pg/mL");
  expect(conditionValue(4.5678, "ratio")).toBe("4.57");
  expect(conditionValue("Reactive", "")).toBe("Reactive");
});

test("status counts list the worst status first and skip a status with no item", () => {
  const items = [{ status: "optimal" }, { status: "risk" }, { status: "optimal" }] as const;
  expect(statusCounts([...items])).toEqual([
    { status: "risk", count: 1 },
    { status: "optimal", count: 2 },
  ]);
});
