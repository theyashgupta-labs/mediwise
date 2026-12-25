import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { extractReport, stepUsage } from "../modules/extraction/index.js";
import { benchPages, benchSamples } from "./bench-fixtures.js";
import { readPrinted, score } from "./printed.js";

const lineSchema = z.object({
  runId: z.string().min(1),
  model: z.string().min(1),
  simulator: z.boolean(),
  precision: z.enum(["FP16", "FP32", "CPU default"]),
  event: z.enum(["run", "loadStart", "load", "readStart", "readEnd", "killed"]),
  sample: z.enum(benchSamples).optional(),
  rep: z.int().positive().optional(),
  wallSeconds: z.number().nonnegative().optional(),
  minAvailableBytes: z.number().nonnegative().optional(),
  peakBytes: z.number().nonnegative().optional(),
  lifetimePeakBytes: z.number().nonnegative().optional(),
  firstInProcess: z.boolean().optional(),
  skipGate: z.boolean().optional(),
  cacheExisted: z.boolean().optional(),
  leftForeground: z.boolean().optional(),
  configMaxTokens: z.int().positive().optional(),
  lowPowerMode: z.boolean().optional(),
  thermalStart: z.string().optional(),
  ttft: z.number().nonnegative().optional(),
  decodeTps: z.number().nonnegative().optional(),
  decodeTokens: z.int().nonnegative().optional(),
  maxNumTokens: z.int().positive().optional(),
  prefillTokens: z.int().nonnegative().optional(),
  thermalEnd: z.string().optional(),
  batteryStart: z.number().optional(),
  batteryEnd: z.number().optional(),
  batteryState: z.string().optional(),
  batteryStateEnd: z.string().optional(),
  finish: z.string().nullish(),
  overContext: z.boolean().optional(),
  error: z.string().optional(),
  raw: z.string().optional(),
});
type Line = z.infer<typeof lineSchema>;
type Sample = (typeof benchSamples)[number];
const times: Record<Sample, [number, number]> = {
  "sample-2024": [180, 300],
  "intl-uk-nhs-app-style": [60, 120],
  "intl-au-hba1c-dual": [45, 90],
};

async function inputs(sample: Sample) {
  return { truth: await readPrinted(sample), pages: await benchPages(sample) };
}
type Input = Awaited<ReturnType<typeof inputs>>;

async function replay(line: Line, { truth, pages }: Input) {
  try {
    const answer: unknown = JSON.parse(line.raw ?? "");
    let used = false;
    const report = await extractReport(pages, stepUsage(line.model), async () => {
      if (used) throw new Error("Invalid answer.");
      used = true;
      return answer;
    });
    return score(truth, report);
  } catch {
    return undefined;
  }
}

function batteryDrop(reads: Line[]) {
  if (
    !reads.length ||
    reads.some(
      (r) =>
        r.batteryState !== "unplugged" ||
        (r.batteryStateEnd ?? r.batteryState) !== "unplugged" ||
        [r.batteryStart, r.batteryEnd].some((v) => v === undefined || v < 0 || v > 1),
    )
  )
    return;
  return Math.round((reads[0]!.batteryStart! - reads.at(-1)!.batteryEnd!) * 10000) / 100;
}

type HotRead = { sample: Sample; ttft: number | undefined; tps: number; tokensPerRow: number };

function cap(hot: HotRead[]) {
  if (hot.length !== benchSamples.length) return 0;
  const small = hot.filter((r) => r.sample !== "sample-2024");
  const ttft = Math.max(...small.map((r) => r.ttft ?? Infinity));
  const tps = Math.min(...hot.map((r) => r.tps));
  const tokensPerRow = Math.max(...hot.map((r) => r.tokensPerRow));
  return Math.floor(((60 - ttft) * tps) / tokensPerRow);
}

function resultRow(r: Line, result: string, counts?: ReturnType<typeof score>) {
  const limit =
    r.peakBytes !== undefined && r.minAvailableBytes
      ? (r.peakBytes + r.minAvailableBytes) / 1e9
      : undefined;
  return [
    r.precision,
    r.sample ?? "load",
    r.rep,
    r.wallSeconds,
    r.ttft,
    r.decodeTps,
    r.peakBytes === undefined ? undefined : r.peakBytes / 1e9,
    limit,
    r.thermalEnd,
    [r.batteryStart ?? "-", r.batteryEnd ?? "-"].join("/"),
    counts?.found,
    counts?.missed,
    counts?.invented,
    counts?.valueExact,
    counts?.unit,
    counts?.range,
    r.cacheExisted,
    r.finish,
    result,
  ]
    .map((v) => v ?? "-")
    .join(" ");
}

async function summarize(
  lines: Line[],
  cache: Map<Sample, Input>,
  sim: boolean,
  retest: Set<string>,
) {
  const { model, runId } = lines[0]!;
  const output = [
    model + " " + runId,
    "precision sample rep wall_s ttft_s decode_t/s peak_GB limit_GB thermal battery_start/end found missed raw_invented exact_value unit range cacheExisted finish result",
  ];
  const reads: Line[] = [];
  const hot: HotRead[] = [];
  let invented = 0,
    missed = 0,
    wrong = 0;
  let failed = false;
  const main = lines.filter((r) => r.precision !== "FP32");
  for (const r of lines) {
    const primary = r.precision !== "FP32";
    if (r.event === "load" || r.event === "killed") {
      const issue = r.event === "killed" ? "killed" : r.error;
      output.push(resultRow(r, issue ?? "ok"));
      if (primary && issue) failed = true;
    }
    if (r.event !== "readEnd") continue;
    if (!r.sample || !r.rep) throw new Error("A read needs a sample and repetition.");
    if (!cache.has(r.sample)) cache.set(r.sample, await inputs(r.sample));
    const counts = await replay(r, cache.get(r.sample)!);
    const configured = r.configMaxTokens ?? r.maxNumTokens ?? 16384;
    const limit = Math.min(configured, r.maxNumTokens ?? configured);
    const over =
      r.overContext ||
      /^(length|max[-_ ]?tokens?|over context)$/i.test(r.finish?.trim() ?? "") ||
      (r.prefillTokens ?? 0) + (r.decodeTokens ?? 0) >= limit;
    const tooFew = primary && counts && counts.found < counts.missed;
    const issue = over
      ? "over context"
      : r.error || (!counts ? "invalid" : tooFew ? "below half" : undefined);
    output.push(resultRow(r, issue ?? "ok", counts));
    if (!primary) continue;
    reads.push(r);
    if (issue || !r.wallSeconds || !r.peakBytes) failed = true;
    if (counts) {
      invented += counts.invented;
      missed += counts.missed;
      wrong += counts.found - counts.valueExact;
      const rows = counts.found + counts.invented;
      if (r.rep === 3 && rows && r.decodeTokens && r.decodeTps) {
        hot.push({
          sample: r.sample,
          ttft: r.ttft,
          tps: r.decodeTps,
          tokensPerRow: r.decodeTokens / rows,
        });
      }
    }
  }
  if (sim) return [...output, "VERDICT " + model + ": NONE (simulator)"].join("\n");
  const expected = benchSamples.flatMap((sample) => [1, 2, 3].map((rep) => ({ sample, rep })));
  if (
    reads.length !== 9 ||
    expected.some(({ sample, rep }, i) => reads[i]?.sample !== sample || reads[i]?.rep !== rep) ||
    main
      .filter((r) => r.event === "readStart")
      .some((start) => !reads.some((r) => r.sample === start.sample && r.rep === start.rep))
  ) {
    failed = true;
    output.push("Missing or unexpected reads.");
  }
  const pending: string[] = [];
  let capped = false;
  function bar(name: string, value: number, go: number, stop: number) {
    if (value <= go) return;
    if (value <= stop && !retest.has(name)) pending.push(name);
    else if (name === benchSamples[0]) capped = true;
    else failed = true;
  }
  for (const sample of benchSamples) {
    const slowest = Math.max(
      ...reads.filter((r) => r.sample === sample).map((r) => r.wallSeconds ?? 0),
    );
    output.push(sample + " slowest s " + (slowest > 0 ? slowest : "-"));
    bar(sample, slowest, ...times[sample]);
  }
  const peak =
    Math.max(
      0,
      ...main.map((r) =>
        Math.max(r.peakBytes ?? 0, r.firstInProcess ? (r.lifetimePeakBytes ?? 0) : 0),
      ),
    ) / 1e9;
  bar("memory", peak, 5, 6);
  const thermal = reads.at(-1)?.thermalEnd ?? "unknown";
  const level = ["nominal", "fair", "serious", "critical"].indexOf(thermal);
  if (level < 0) failed = true;
  bar("thermal", level, 1, 2);
  const battery = batteryDrop(reads);
  if (battery !== undefined) bar("battery", battery, 12, 20);
  output.push(
    `Peak GB ${peak} Thermal ${thermal} Battery ${battery === undefined ? "VOID" : battery + "%"} Raw invented ${invented}`,
  );
  for (const name of pending) output.push("RETEST " + name);
  const limit = capped ? cap(hot) : 0;
  const interrupted = reads.some((r) => r.leftForeground);
  let verdict = "GO";
  if (failed || (capped && limit <= 0)) verdict = "STOP";
  else if (interrupted || pending.length) verdict = "RETEST";
  else if (capped) verdict += " WITH A ROW CAP " + limit;
  if (battery === undefined) verdict += " (battery not measured)";
  if (invented) verdict += ` (invented bar unproven: ${invented} raw invented rows)`;
  if (missed || wrong) verdict += ` (accuracy: ${missed} missed, ${wrong} wrong values in 9 reads)`;
  const primaryReads = main.filter((r) => r.event === "readStart" || r.event === "readEnd");
  const start = primaryReads[0]?.thermalStart;
  if (
    main.some((r) => r.skipGate) ||
    (start !== undefined && start !== "nominal") ||
    primaryReads.some((r) => r.lowPowerMode)
  )
    verdict += " (start conditions not met)";
  if (interrupted) verdict += " (app left the foreground, run again)";
  return [...output, `VERDICT ${model}: ${verdict}`].join("\n");
}

export async function scoreBench(
  jsonl: string,
  { sim = false, retest }: { sim?: boolean; retest?: string } = {},
) {
  const bars = new Set(retest?.split(","));
  for (const bar of bars) {
    if (![...benchSamples, "memory", "thermal", "battery"].includes(bar))
      throw new Error("Unknown retest bar: " + bar);
  }
  const lines = jsonl
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => lineSchema.parse(JSON.parse(line)));
  if (!lines.length) throw new Error("No bench records.");
  if (!sim && lines.some((r) => r.simulator)) throw new Error("Use --sim for simulator results.");
  const groups = new Map<string, Line[]>();
  for (const line of lines) {
    const key = JSON.stringify([line.runId, line.model]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(line);
  }
  const output: string[] = [];
  const cache = new Map<Sample, Input>();
  for (const group of groups.values()) output.push(await summarize(group, cache, sim, bars));
  return output.join("\n\n");
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { sim: { type: "boolean" }, retest: { type: "string" } },
  });
  if (positionals.length !== 1) throw new Error("Specify one bench file.");
  process.stdout.write((await scoreBench(await readFile(positionals[0]!, "utf8"), values)) + "\n");
}
