import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const guide = read("../CLAUDE.md");

function checkExtraction(text) {
  const source = read("../apps/api/src/eval/eval-extraction.ts");
  const [, cents] = source.match(/const capCents = (\d+);/);
  assert.match(source, /if \(spent \+ largest > capCents\)/);
  assert.ok(source.includes("largest = Math.max(largest, cents)"));
  const line = text.split("\n").find((row) => row.includes("pnpm eval:extraction"));
  const limit = Number(cents) / 100;
  const rule = `stops before a sample when the largest cost so far would take it past $${limit}.`;
  assert.ok(line?.includes(rule));
}

test("the extraction command checks the largest sample cost so far", () => {
  checkExtraction(guide);
});

test("a guaranteed spending limit fails the extraction check", () => {
  const stale = guide.replace(
    "stops before a sample when the largest cost so far would take it past",
    "stops before it can pass",
  );
  assert.throws(() => checkExtraction(stale), assert.AssertionError);
});

test("the review command describes the text it displays and the sampling rate", () => {
  const review = read("../apps/api/src/eval/review.ts");
  const [, interval] = review.match(/% (\d+) === 0/);
  assert.ok(review.includes("plain(item.question)"));
  assert.ok(review.includes("plain(text)"));
  const line = guide.split("\n").find((row) => row.includes("assistant:review"));
  assert.ok(line?.includes(`1 in ${interval} of the rest`));
  assert.match(line, /prints questions and answers/);
});
