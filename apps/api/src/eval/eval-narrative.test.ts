import { expect, test, vi } from "vitest";

vi.mock("../config/env.js", async (original) => {
  const { env } = await original<typeof import("../config/env.js")>();
  return { env: { ...env, ANTHROPIC_NARRATIVE_MODEL: "claude-sonnet-5-5" } };
});

const create = vi.hoisted(() => vi.fn());
vi.mock("../lib/anthropic.js", () => ({
  anthropic: { messages: { create } },
  isClaudeConnectionError: () => false,
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  readFile: async (file: string) => (file.endsWith(".json") ? "[]" : Buffer.from("%PDF-test")),
}));
vi.mock("../lib/poppler.js", async (original) => ({
  ...(await original<typeof import("../lib/poppler.js")>()),
  pdfPageTexts: async () => ["Sample A"],
  renderPdfHeader: async () => Buffer.from("header"),
}));
vi.mock("../modules/spend/spend.repo.js", () => ({
  insertLostUsage: vi.fn(),
  deleteUsageEstimate: vi.fn(),
}));

test("the eval stops before the next sample when the last draft exceeds the cap", async (context) => {
  const argv = process.argv;
  const exitCode = process.exitCode;
  context.onTestFinished(() => {
    process.argv = argv;
    process.exitCode = exitCode;
  });
  process.argv = ["node", "eval", "7"];
  const calls: string[] = [];
  const inputs: Record<string, object> = {
    record_extraction: { age: 40, panels: [{ name: null, rows: [["HbA1c", 5.2, "%", null, 1]] }] },
    write_narrative: {
      sentences: [{ section: "The headline", text: "One marker is in range.", citedKeys: [] }],
    },
  };
  create.mockImplementation(async ({ tools }: { tools: [{ name: string }] }) => {
    const name = tools[0].name;
    calls.push(name);
    return {
      content: [{ type: "tool_use", name, input: inputs[name] }],
      usage:
        name === "write_narrative"
          ? { input_tokens: 20_000, output_tokens: 11_000 }
          : { input_tokens: 100, output_tokens: 10 },
    };
  });
  await import("./eval-narrative.js");
  expect(calls.filter((name) => name === "record_extraction")).toHaveLength(1);
  expect(calls.filter((name) => name === "write_narrative")).toHaveLength(7);
  expect(process.exitCode).toBe(1);
});
