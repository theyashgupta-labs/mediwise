import { mkdir, readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { extractReport, stepUsage } from "../modules/extraction/index.js";
import { openaiCall } from "./openai-client.js";
import { pagesFor, readPrinted } from "./printed.js";

export const benchSamples = ["sample-2024", "intl-uk-nhs-app-style", "intl-au-hba1c-dual"] as const;
export const fixtureFile = new URL(
  "../../../mobile/ios/ReaderBench/Resources/fixtures.json",
  import.meta.url,
);

const payloadSchema = z.object({
  messages: z.tuple([
    z.object({ role: z.literal("system"), content: z.string() }),
    z.object({
      role: z.literal("user"),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
    }),
  ]),
  response_format: z.object({
    json_schema: z.object({ schema: z.record(z.string(), z.unknown()) }),
  }),
});

export async function benchPages(name: (typeof benchSamples)[number]) {
  if (name !== "intl-uk-nhs-app-style") return pagesFor(name, "text");
  const transcription = await readFile(
    new URL("../../fixtures/bench/intl-uk-nhs-app-style.txt", import.meta.url),
    "utf8",
  );
  return transcription
    .trim()
    .split("\n\n")
    .map((text) => ({ text }));
}

async function capture(name: (typeof benchSamples)[number]) {
  const truth = await readPrinted(name);
  const endpoint = { model: "bench", baseUrl: "", mode: "schema" as const };
  const captured = new Error("Captured the first request.");
  let request: z.infer<typeof payloadSchema> | undefined;
  const call = openaiCall(endpoint, [], async (_, payload) => {
    request = payloadSchema.parse(payload);
    throw captured;
  });
  try {
    await extractReport(await benchPages(name), stepUsage(endpoint.model), call);
  } catch (error) {
    if (error !== captured) throw error;
  }
  if (!request) throw new Error("Missing extraction request.");
  const [system, user] = request.messages;
  const blocks = user.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
  return {
    name,
    system: system.content,
    user: [...blocks, "Answer with compact JSON on one line."].join("\n"),
    schema: request.response_format.json_schema.schema,
    expectedRows: truth.markers.length,
  };
}

export async function benchFixtures() {
  return { samples: await Promise.all(benchSamples.map(capture)) };
}

if (import.meta.main) {
  await mkdir(new URL(".", fixtureFile), { recursive: true });
  await writeFile(fixtureFile, JSON.stringify(await benchFixtures(), null, 2) + "\n");
}
