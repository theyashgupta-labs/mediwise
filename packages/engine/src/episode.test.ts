import { describe, expect, test } from "vitest";
import fixture from "../fixtures/episode-workup.json";
import { buildEpisode, type EpisodeVisit, proposeEpisode } from "./episode.js";
import { runEngine, type EngineValue } from "./index.js";

const visits = fixture.visits as EpisodeVisit[];
const dated = visits.map(({ reportId, date }) => ({ id: reportId, date }));

function on(...dates: string[]) {
  return dates.map((date, index) => ({ id: `r${index}`, date }));
}

describe("proposeEpisode", () => {
  test("five reports in six weeks are one proposal, and the yearly report before them stays out", () => {
    expect(proposeEpisode([fixture.yearly, ...dated])).toEqual({
      reportIds: dated.map(({ id }) => id),
      from: "2025-02-03",
      to: "2025-03-17",
    });
  });

  test("three reports 45 days apart from first to last are a proposal, 46 days are not", () => {
    expect(proposeEpisode(on("2025-01-01", "2025-01-20", "2025-02-15"))?.reportIds).toHaveLength(3);
    expect(proposeEpisode(on("2025-01-01", "2025-01-20", "2025-02-16"))).toBeUndefined();
  });

  test("two reports are never a proposal", () => {
    expect(proposeEpisode(on("2025-01-01", "2025-01-02"))).toBeUndefined();
  });

  test("three reports of one date are one visit, so a split yearly checkup is not a proposal", () => {
    expect(
      proposeEpisode(on("2025-02-01", "2025-02-01", "2025-02-01", "2025-02-20")),
    ).toBeUndefined();
  });

  test("overlapping windows join, so a workup longer than 45 days stays one proposal", () => {
    const reports = on("2025-01-01", "2025-01-21", "2025-02-10", "2025-03-02", "2025-03-22");
    expect(proposeEpisode(reports)?.reportIds).toEqual(["r0", "r1", "r2", "r3", "r4"]);
  });

  test("of two separate workups, the latest is the proposal", () => {
    const reports = on(
      "2025-01-01",
      "2025-01-10",
      "2025-01-20",
      "2025-06-01",
      "2025-06-10",
      "2025-06-20",
    );
    expect(proposeEpisode(reports)).toEqual({
      reportIds: ["r3", "r4", "r5"],
      from: "2025-06-01",
      to: "2025-06-20",
    });
  });
});

describe("buildEpisode", () => {
  const episode = buildEpisode(visits.toReversed());

  test("an episode shows worsening when potassium crosses the entire range", () => {
    const history = [6.5, 2.5].map((value, i): EpisodeVisit => ({
      ...visits[i]!,
      studies: [],
      markers: [
        {
          markerKey: "potassium",
          value,
          valueText: null,
          unit: "mmol/L",
          status: "risk",
          calibratedLow: 3.5,
          calibratedHigh: 5,
        },
      ],
    }));
    expect(buildEpisode(history).repeated[0]?.direction).toBe("worsening");
  });

  function repeated(...readings: EngineValue[]) {
    const profile = { ageYears: 35, sex: "male", ancestry: "unknown" } as const;
    const dates = ["2026-01-05", "2026-01-20", "2026-02-05"];
    const history = readings.map((reading, index): EpisodeVisit => {
      const result = runEngine({ profile, values: [reading] }).markers[0]!;
      return {
        reportId: String(index),
        date: dates[index]!,
        studies: [],
        labName: null,
        markers: [
          {
            markerKey: result.markerKey,
            value: Number(result.value),
            valueText: null,
            unit: result.unit,
            status: result.status === "unknown" ? null : result.status,
            calibratedLow: result.calibrated?.optimalLow ?? null,
            calibratedHigh: result.calibrated?.optimalHigh ?? null,
          },
        ],
      };
    });
    return buildEpisode(history).repeated;
  }

  test.each(["/cu.mm", "/cumm"])("a held WBC after a high %s count cannot improve", (unit) => {
    const base = { rawName: "WBC count", unit, labLow: 4000, labHigh: 11000 };
    for (const repeat of [
      { rawName: base.rawName, unit: "/cu.mm", value: 8000 },
      { ...base, unit: "/cu.mm", value: 8000, flag: "high" as const },
      { ...base, value: 8000, flag: "high" as const },
    ]) {
      expect(repeated({ ...base, value: 20000 }, repeat)).toMatchObject([
        { direction: "stable", points: [{ value: 20 }, { value: 8, status: null }] },
      ]);
    }
  });

  const hb = { rawName: "Hemoglobin", labLow: 13, labHigh: 17 };

  test("a withheld repeat cannot show improvement in an episode", () => {
    const glucose = { rawName: "Fasting glucose", unit: "mg/dL" };
    const withheld = { ...glucose, value: 90, flag: "low" } as const;
    const risk = { ...glucose, value: 130 };
    expect(repeated(risk, withheld)[0]?.direction).toBe("stable");
    expect(repeated(withheld, risk)[0]?.direction).toBe("worsening");
  });

  test("hemoglobin worsens from the first blood result across a change to gm%", () => {
    const series = repeated(
      { ...hb, value: 14, unit: "g/dL" },
      { ...hb, value: 10, unit: "gm%" },
      { ...hb, value: 12, unit: "gm%" },
    );
    expect(series).toMatchObject([
      {
        unit: "gm%",
        direction: "worsening",
        points: [{ value: 14 }, { value: 10 }, { value: 12 }],
      },
    ]);
  });

  test("unassessed pleural fluid cannot set the baseline for blood hemoglobin", () => {
    const series = repeated(
      { ...hb, value: 1, unit: "gm%", panel: "Pleural Fluid" },
      { ...hb, value: 14, unit: "g/dL" },
      { ...hb, value: 12, unit: "g/dL" },
    );
    expect(series).toMatchObject([
      { direction: "worsening", points: [{ value: 14 }, { value: 12 }] },
    ]);
  });

  test("an episode cannot improve across an omitted printed fluid reading", () => {
    const first = { ...hb, value: 8, unit: "g/dL" };
    const fluid = { ...hb, value: 14, unit: "gm%", panel: "Pleural Fluid" };
    const last = { ...hb, value: 12, unit: "g/dL" };
    expect(repeated(first, fluid, last)).toMatchObject([
      { direction: "stable", points: [{ value: 8 }, { value: 12 }] },
    ]);
    expect(repeated(first, fluid, { ...last, value: 7 })).toMatchObject([
      { direction: "worsening" },
    ]);
    expect(repeated(fluid, first, last)).toMatchObject([{ direction: "improving" }]);
  });

  test("an episode keeps both gm% points without claiming improvement from fluid", () => {
    const fluid = { ...hb, value: 21, unit: "gm%", panel: "Pleural Fluid" };
    const blood = { ...hb, value: 18, unit: "gm%" };
    expect(repeated(fluid, blood)).toMatchObject([
      { direction: "stable", points: [{ value: 21 }, { value: 18 }] },
    ]);
    expect(repeated({ ...fluid, value: 14 }, blood)).toMatchObject([{ direction: "worsening" }]);
    expect(repeated({ ...fluid, panel: "Blood" }, blood)).toMatchObject([
      { direction: "improving" },
    ]);
  });

  test.each([
    {
      unchecked: 0,
      direction: "stable",
    },
    {
      unchecked: 1,
      direction: "stable",
    },
    {
      unchecked: 2,
      direction: "stable",
    },
    {
      unchecked: -1,
      direction: "improving",
    },
  ])("ESR directions with unchecked index $unchecked", ({ unchecked, direction }) => {
    const series = (values: number[]) =>
      buildEpisode(
        values.map((value, index): EpisodeVisit => {
          const checked = index !== unchecked;
          return {
            reportId: String(index),
            date: `2026-01-0${index + 1}`,
            labName: null,
            studies: [],
            markers: [
              {
                markerKey: "esr",
                unit: "mm/hr",
                value,
                valueText: null,
                status: checked ? "risk" : null,
                calibratedLow: checked ? 0 : null,
                calibratedHigh: checked ? 15 : null,
              },
            ],
          };
        }),
      ).repeated;

    expect(series([40, 30, 20])).toMatchObject([
      { direction, points: [{ value: 40 }, { value: 30 }, { value: 20 }] },
    ]);
    expect(series([20, 30, 40])).toMatchObject([
      { direction: "worsening", points: [{ value: 20 }, { value: 30 }, { value: 40 }] },
    ]);
  });

  const esr = (
    reportId: string,
    date: string,
    value: number,
    checked = true,
    unit = "mm/hr",
  ): EpisodeVisit => ({
    reportId,
    date,
    labName: null,
    studies: [],
    markers: [
      {
        markerKey: "esr",
        unit,
        value,
        valueText: null,
        status: checked ? "risk" : null,
        calibratedLow: checked ? 0 : null,
        calibratedHigh: checked ? 15 : null,
      },
    ],
  });

  test.each([
    ["2026-01-03", "stable"],
    ["2026-01-01", "improving"],
  ] as const)("a superseded unchecked ESR reading on %s yields %s", (date, direction) => {
    const series = buildEpisode([
      esr("A", "2026-01-02", 40),
      esr("B", date, 35, false, date === "2026-01-01" ? "mm" : "mm/hr"),
      esr("C", "2026-01-03", 30),
      esr("D", "2026-01-04", 20),
    ]).repeated;
    expect(series).toMatchObject([
      { direction, points: [{ value: 40 }, { value: 30 }, { value: 20 }] },
    ]);
  });

  test.each([
    [false, 30],
    [true, 35],
  ] as const)("a report with unchecked ESR stays stable (reversed: %s)", (reverse, value) => {
    const middle = esr("B", "2026-01-03", 30);
    const markers = [...esr("B", middle.date, 35, false).markers, ...middle.markers];
    const series = buildEpisode([
      esr("A", "2026-01-02", 40),
      { ...middle, markers: reverse ? markers.toReversed() : markers },
      esr("C", "2026-01-04", 20),
    ]).repeated;
    expect(series).toMatchObject([
      { direction: "stable", points: [{ value: 40 }, { value }, { value: 20 }] },
    ]);
  });

  test("an unchecked latest reading keeps only its exact unit spelling", () => {
    const series = repeated(
      { ...hb, value: 14, unit: "g/dL" },
      { ...hb, value: 2, unit: "gm%", panel: "Pleural Fluid" },
      { ...hb, value: 1, unit: "gm%", panel: "Pleural Fluid" },
    );
    expect(series).toMatchObject([{ points: [{ value: 2 }, { value: 1 }] }]);
  });

  test("a flagged baseline with calibrated bounds survives a change of spelling", () => {
    const series = repeated(
      { ...hb, value: 14, unit: "g%", flag: "high" },
      { ...hb, value: 12, unit: "g/dL" },
    );
    expect(series).toMatchObject([
      { direction: "worsening", points: [{ value: 14, status: null }, { value: 12 }] },
    ]);
  });

  test("ESR worsens from 8 to 25 with either spelling of the later units", () => {
    const esr = { rawName: "ESR", labLow: 0, labHigh: 15 };
    const series = (unit: string) =>
      repeated(
        { ...esr, value: 8, unit: "mm/hr" },
        { ...esr, value: 60, unit },
        { ...esr, value: 25, unit },
      );
    const twin = series("mm/hr")[0]!;
    expect(twin.direction).toBe("worsening");
    expect(series("mm/1st hr")).toEqual([{ ...twin, unit: "mm/1st hr" }]);
  });

  test("reversed bounds give the same episode direction as absent bounds", () => {
    const history = [5, 12].map((value, i): EpisodeVisit => ({
      ...visits[i]!,
      studies: [],
      markers: [
        {
          markerKey: "ferritin",
          value,
          valueText: null,
          unit: "ng/mL",
          status: "risk",
          calibratedLow: 30,
          calibratedHigh: 13,
        },
      ],
    }));
    expect(buildEpisode(history).repeated[0]?.direction).toBe("stable");
  });

  test("a resolved cyst stays outstanding when findings are unclear", () => {
    const visit = visits[1]!;
    const result = "The cyst of 4 cm is no longer seen.";
    const study = { ...visit.studies[0]!, result, impression: null, measurements: [] };
    const outstanding = (findings: string) =>
      buildEpisode([{ ...visit, studies: [{ ...study, findings }] }]).outstanding.studies;
    expect(outstanding("No cyst.")).toEqual([]);
    expect(outstanding("A 5 cm one is seen now.")).toMatchObject([{ line: result }]);
  });

  test("the timeline lists every report in date order with its counts and studies", () => {
    expect(episode.timeline.map(({ date }) => date)).toEqual([
      "2025-02-03",
      "2025-02-10",
      "2025-02-24",
      "2025-03-03",
      "2025-03-17",
    ]);
    expect(episode.timeline[0]).toMatchObject({ flaggedCount: 4, studies: [] });
    expect(episode.timeline[1]?.studies).toEqual([{ kind: "ultrasound", bodyRegion: "Pelvis" }]);
    expect({ from: episode.from, to: episode.to }).toEqual({
      from: "2025-02-03",
      to: "2025-03-17",
    });
  });

  test("a marker measured two times or more is repeated, with its values in order and a direction", () => {
    const repeated = Object.fromEntries(
      episode.repeated.map(({ markerKey, points, direction }) => [
        markerKey,
        { values: points.map(({ value }) => value), direction },
      ]),
    );
    expect(repeated).toEqual({
      tsh: { values: [4.6, 3.9, 2.4], direction: "improving" },
      testosterone_total: { values: [78, 64, 52], direction: "improving" },
      lh: { values: [14.2, 9.8], direction: "improving" },
      insulin_fasting: { values: [16, 13], direction: "improving" },
    });
  });

  test("a repeated marker keeps only the points in the unit of its latest point", () => {
    const [first, ...rest] = visits;
    const mixed = {
      ...first!,
      markers: first!.markers.map((row) =>
        row.markerKey === "lh" ? { ...row, value: 142, unit: "IU/L" } : row,
      ),
    };
    expect(buildEpisode([mixed, ...rest]).repeated.map(({ markerKey }) => markerKey)).not.toContain(
      "lh",
    );
  });

  test("the studies come in date order with their impressions", () => {
    expect(episode.studies.map(({ date, bodyRegion }) => `${date} ${bodyRegion}`)).toEqual([
      "2025-02-10 Pelvis",
      "2025-02-24 Neck",
      "2025-03-17 pelvis",
    ]);
    expect(episode.studies[0]?.impression).toContain("34 mm simple cyst");
  });

  test("a marker or study measured once with watch or risk status is outstanding, a repeated one is not", () => {
    expect(
      episode.outstanding.markers.map(({ markerKey, status }) => `${markerKey} ${status}`),
    ).toEqual(["anti_tpo risk", "hba1c watch"]);
    expect(episode.outstanding.studies).toEqual([
      {
        studyId: "e2000000-0000-4000-8000-000000000002",
        kind: "ultrasound",
        bodyRegion: "Neck",
        reportId: "e1000000-0000-4000-8000-000000000003",
        date: "2025-02-24",
        line: "A 6 mm nodule in the right lobe of the thyroid.",
      },
    ]);
  });

  test("an episode with no visits is empty", () => {
    expect(buildEpisode([])).toMatchObject({ from: null, to: null, timeline: [], repeated: [] });
  });
});

test("a smaller liver size with a held status does not show improvement", () => {
  const history = [14, 9].map((value, i): EpisodeVisit => ({
    ...visits[i]!,
    markers: [],
    studies: [
      {
        ...visits[0]!.studies[0]!,
        measurements: [{ key: "liver_length", value, unit: "cm", status: i ? null : "optimal" }],
      },
    ],
  }));
  expect(buildEpisode(history).repeated[0]?.direction).toBe("stable");
});

test.each([
  {
    label: "an unchecked liver baseline",
    key: "liver_length",
    readings: [
      { value: 18, status: null },
      { value: 9, status: "optimal" },
    ],
    direction: "stable",
  },
  {
    label: "two unchecked liver measurements",
    key: "liver_length",
    readings: [
      { value: 18, status: null },
      { value: 9, status: null },
    ],
    direction: "stable",
  },
  {
    label: "a spleen measurement with no catalog range",
    key: "spleen_length",
    readings: [
      { value: 14, status: null },
      { value: 9, status: null },
    ],
    direction: "stable",
  },
  {
    label: "a risk reading after an unchecked baseline",
    key: "liver_length",
    readings: [
      { value: 9, status: null },
      { value: 18, status: "risk" },
    ],
    direction: "worsening",
  },
  {
    label: "two checked liver measurements",
    key: "liver_length",
    readings: [
      { value: 18, status: "risk" },
      { value: 9, status: "optimal" },
    ],
    direction: "improving",
  },
] as const)("an episode reports $direction for $label", ({ key, readings, direction }) => {
  const history = readings.map(({ value, status }, index): EpisodeVisit => ({
    ...visits[index]!,
    markers: [],
    studies: [
      {
        ...visits[1]!.studies[0]!,
        measurements: [{ key, value, unit: "cm", status }],
      },
    ],
  }));
  expect(buildEpisode(history).repeated).toMatchObject([
    { markerKey: key, direction, points: readings },
  ]);
});
