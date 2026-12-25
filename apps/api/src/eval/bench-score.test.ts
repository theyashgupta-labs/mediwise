import { expect, test } from "vitest";
import { benchSamples } from "./bench-fixtures.js";
import { scoreBench } from "./bench-score.js";
import { readPrinted } from "./printed.js";

const answers = await Promise.all(
  benchSamples.map(async (sample) => {
    const { markers } = await readPrinted(sample);
    return {
      panels: [{ name: null, rows: markers.map((m) => [m.name, m.value, m.unit, m.range, 1]) }],
    };
  }),
);
function matrix() {
  return benchSamples.flatMap((sample, i) =>
    [1, 2, 3].map((rep) => ({
      model: "reader",
      runId: "test",
      event: "readEnd",
      precision: "FP16",
      simulator: false,
      sample,
      rep,
      wallSeconds: [180, 60, 45][i]!,
      peakBytes: 5e9,
      thermalStart: "nominal",
      thermalEnd: "fair",
      batteryStart: 0.92,
      batteryEnd: 0.8,
      batteryState: "unplugged",
      ttft: 5,
      decodeTokens: answers[i]!.panels[0]!.rows.length * 40,
      decodeTps: 20,
      finish: "stop",
      raw: JSON.stringify(answers[i]),
    })),
  );
}
function json(lines: unknown[]) {
  return lines.map((line) => JSON.stringify(line)).join("\n");
}
test("perfect answers at every go limit pass and FP32 stays separate", async () => {
  const reads = matrix();
  const table = await scoreBench(
    json([...reads, { ...reads[0], precision: "FP32", wallSeconds: 400, peakBytes: 7e9 }]),
  );
  expect(table).toContain("109 0 0 109");
  expect(table).toMatch(/VERDICT reader: GO$/);
});
test("the scorer reports a missed row and flags one raw invention", async () => {
  const reads = matrix();
  const rows = answers[2]!.panels[0]!.rows;
  reads[6]!.raw = JSON.stringify({ panels: [{ name: null, rows: rows.slice(1) }] });
  reads[7]!.raw = JSON.stringify({
    panels: [{ name: null, rows: [...rows, ["Made up", 1, null, null, 1]] }],
  });
  const result = await scoreBench(json(reads));
  expect(result).toContain("13 1 0 13");
  expect(result).toContain("14 0 1 14");
  expect(result).toContain(
    "GO (invented bar unproven: 1 raw invented rows) (accuracy: 1 missed, 0 wrong values in 9 reads)",
  );
});
test.each([
  [0, "wallSeconds", 300, 301, "sample-2024", "GO WITH A ROW CAP 27"],
  [4, "wallSeconds", 120, 121, "intl-uk-nhs-app-style", "STOP"],
  [6, "wallSeconds", 90, 91, "intl-au-hba1c-dual", "STOP"],
  [3, "peakBytes", 6e9, 6e9 + 1, "memory", "STOP"],
  [8, "thermalEnd", "serious", "critical", "thermal", "STOP"],
  [8, "batteryEnd", 0.72, 0.71, "battery", "STOP"],
] as const)(
  "read %i at the %s stop boundary gets one retest",
  async (index, key, boundary, beyond, name, verdict) => {
    const reads = matrix();
    Object.assign(reads[index]!, { [key]: boundary });
    const result = await scoreBench(json(reads));
    expect(result).toContain("RETEST " + name);
    expect(result).toContain("VERDICT reader: RETEST");
    expect(await scoreBench(json(reads), { retest: name })).toContain("VERDICT reader: " + verdict);
    Object.assign(reads[index]!, { [key]: beyond });
    expect(await scoreBench(json(reads))).toContain("VERDICT reader: " + verdict);
  },
);
test.each([
  { event: "killed" },
  { event: "readStart" },
  { raw: "{" },
  { raw: "{}" },
  { finish: "max_tokens" },
  { error: "Schema rejected" },
])("a failed or incomplete read stops the run %j", async (change) => {
  const reads = matrix();
  Object.assign(reads[0]!, change);
  const result = await scoreBench(json(reads));
  expect(result).toContain("VERDICT reader: STOP");
  if ("finish" in change) expect(result).toContain("over context");
});
test.each([{ batteryState: "charging" }, { batteryEnd: -1 }])(
  "unusable battery data qualifies the verdict %j",
  async (change) => {
    const reads = matrix();
    Object.assign(reads[4]!, change);
    expect(await scoreBench(json(reads))).toContain("GO (battery not measured)");
  },
);
test("one simulator line prevents a device verdict", async () => {
  const reads = matrix();
  reads[1]!.simulator = true;
  await expect(scoreBench(json(reads))).rejects.toThrow("--sim");
  expect(await scoreBench(json(reads), { sim: true })).toContain("NONE (simulator)");
});

test("a later run cannot complete a partial matrix or hide a load failure", async () => {
  const reads = matrix();
  const result = await scoreBench(
    json([
      ...reads.slice(0, 8),
      { ...reads[0], event: "load", model: "other", error: "Cannot load model." },
      ...reads.map((r) => ({ ...r, runId: "next" })),
    ]),
  );
  expect(result.match(/^VERDICT .+$/gm)).toEqual([
    "VERDICT reader: STOP",
    "VERDICT other: STOP (battery not measured)",
    "VERDICT reader: GO",
  ]);
});

test("a hot read at the model context limit blocks a cap even with complete JSON", async () => {
  const reads = matrix();
  Object.assign(reads[2]!, {
    wallSeconds: 320,
    maxNumTokens: 8192,
    prefillTokens: 4096,
    decodeTokens: 4096,
  });
  const result = await scoreBench(json(reads));
  expect(result).toContain("over context");
  expect(result).toContain("VERDICT reader: STOP");
});

test("a killed primary load stops the model and prints the last measured limit", async () => {
  const load = {
    model: "reader",
    runId: "test",
    precision: "FP16",
    simulator: false,
    readId: "load-1",
  };
  const result = await scoreBench(
    json([
      { ...load, event: "loadStart" },
      { ...load, event: "killed", peakBytes: 4.8e9, minAvailableBytes: 0.2e9 },
      ...matrix(),
    ]),
  );
  expect(result).toContain("FP16 load - - - - 4.8 5 ");
  expect(result).toContain("killed");
  expect(result).toContain("VERDICT reader: STOP");
});

test("unknown, absent and alternate finish reasons preserve valid answers", async () => {
  const reads = matrix();
  reads[0]!.finish = "unknown";
  Object.assign(reads[1]!, { finish: undefined });
  reads[2]!.finish = "end_turn";
  const result = await scoreBench(json(reads));
  expect(result).toContain("unknown ok");
  expect(result).toContain("end_turn ok");
  expect(result).toContain("VERDICT reader: GO");
});

test.each(["LeNgTh", "MAX_TOKENS", "Max-Token", "over context"])(
  "a %s finish stops a valid answer and stays visible",
  async (finish) => {
    const reads = matrix();
    reads[0]!.finish = finish;
    const result = await scoreBench(json(reads));
    expect(result).toContain(finish + " over context");
    expect(result).toContain("VERDICT reader: STOP");
  },
);

test("the memory limit uses decimal GB and omits zero or unavailable headroom", async () => {
  const reads = matrix();
  Object.assign(reads[0]!, { minAvailableBytes: 750000000 });
  Object.assign(reads[1]!, { minAvailableBytes: 0 });
  const result = await scoreBench(json(reads.slice(0, 3)), { sim: true });
  expect(result).toContain("peak_GB limit_GB");
  expect(result).toContain("5 5.75 fair");
  expect(result.match(/5 - fair/g)).toHaveLength(2);
});

test("nine empty answers stop the model", async () => {
  const reads = matrix().map((r) => ({ ...r, raw: '{"panels":[]}' }));
  const result = await scoreBench(json(reads));
  expect(result).toContain("STOP (accuracy: 426 missed, 0 wrong values in 9 reads)");
});

test("one read below half fails while exactly half reports the misses and wrong values", async () => {
  const reads = matrix();
  const rows = structuredClone(answers[2]!.panels[0]!.rows.slice(0, 7));
  rows[0]![1] = 999;
  const partial = () => JSON.stringify({ panels: [{ name: null, rows }] });
  reads[6]!.raw = partial();
  expect(await scoreBench(json(reads))).toContain(
    "GO (accuracy: 7 missed, 1 wrong values in 9 reads)",
  );
  rows.pop();
  reads[6]!.raw = partial();
  expect(await scoreBench(json(reads))).toContain(
    "STOP (accuracy: 8 missed, 1 wrong values in 9 reads)",
  );
});

test("the cap uses only small prompts for TTFT and all three hot reads for decode costs", async () => {
  const reads = matrix();
  Object.assign(reads[0]!, { wallSeconds: 301, ttft: 50, decodeTps: 1 });
  reads[2]!.ttft = 55;
  reads[5]!.ttft = 10;
  reads[5]!.decodeTps = 15;
  reads[2]!.decodeTokens = 109 * 50;
  expect(await scoreBench(json(reads))).toContain("GO WITH A ROW CAP 15");
});

test.each([
  [0, { thermalStart: "fair" }],
  [7, { lowPowerMode: true }],
] as const)("the verdict flags unmet start conditions at read %i", async (i, change) => {
  const reads = matrix();
  Object.assign(reads[i]!, change);
  expect(await scoreBench(json(reads))).toContain("GO (start conditions not met)");
});

test("only named bars lose their retest", async () => {
  const reads = matrix();
  reads[0]!.wallSeconds = 220;
  reads[2]!.peakBytes = 5.5e9;
  reads[8]!.thermalEnd = "serious";
  const result = await scoreBench(json(reads), { retest: "sample-2024,thermal" });
  expect(result.match(/^RETEST .+$/gm)).toEqual(["RETEST memory"]);
  expect(result).toContain("VERDICT reader: STOP");
  await expect(scoreBench(json(reads), { retest: "memory,heat" })).rejects.toThrow("heat");
});

test("only the first primary model uses the process peak and later FP32 lines stay grouped", async () => {
  const reads = matrix();
  reads[1]!.thermalStart = "fair";
  const first = reads.map((r) => ({ ...r, firstInProcess: true, lifetimePeakBytes: 6.1e9 }));
  const second = reads.map((r) => ({
    ...r,
    model: "second",
    firstInProcess: false,
    lifetimePeakBytes: 6.1e9,
  }));
  const result = await scoreBench(
    json([
      ...first,
      ...second,
      { ...reads[0], precision: "FP32", lowPowerMode: true, raw: '{"panels":[]}' },
    ]),
  );
  expect(result.match(/^VERDICT .+$/gm)).toEqual(["VERDICT reader: STOP", "VERDICT second: GO"]);
  expect(result.indexOf("FP32 sample-2024")).toBeLessThan(result.indexOf("VERDICT reader:"));
});

test("leaving the foreground requires a fresh run even on a retest", async () => {
  const reads = matrix();
  Object.assign(reads[4]!, { leftForeground: true });
  const result = await scoreBench(json(reads), { retest: "memory" });
  expect(result).toContain("VERDICT reader: RETEST (app left the foreground, run again)");
  reads[3]!.peakBytes = 7e9;
  expect(await scoreBench(json(reads))).toContain("STOP (app left the foreground, run again)");
});

test("an interrupted FP32 read leaves the primary verdict unchanged", async () => {
  const reads = matrix();
  const result = await scoreBench(
    json([...reads, { ...reads[0], precision: "FP32", leftForeground: true }]),
  );
  expect(result).toMatch(/VERDICT reader: GO$/);
});

test("a skipped gate qualifies the verdict and load rows report the cache state", async () => {
  const reads = matrix();
  const load = {
    model: "reader",
    runId: "test",
    simulator: false,
    event: "load",
    precision: "FP16",
    skipGate: true,
  };
  const result = await scoreBench(
    json([
      { ...load, cacheExisted: false },
      ...reads,
      { ...load, precision: "FP32", cacheExisted: true },
    ]),
  );
  expect(result).toContain("GO (start conditions not met)");
  expect(result).toContain("cacheExisted");
  expect(result).toMatch(/^FP16 load .* false .*ok$/m);
  expect(result).toMatch(/^FP32 load .* true .*ok$/m);
});

test("the configured token limit applies when the engine reports a larger context", async () => {
  const reads = matrix();
  Object.assign(reads[1]!, {
    configMaxTokens: 8192,
    maxNumTokens: 16384,
    prefillTokens: 4096,
    decodeTokens: 4096,
  });
  const result = await scoreBench(json(reads));
  expect(result).toContain("over context");
  expect(result).toContain("VERDICT reader: STOP");
});
