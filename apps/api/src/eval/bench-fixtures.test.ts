import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { benchFixtures, fixtureFile } from "./bench-fixtures.js";

test("the bundled samples match the text requests and compact schema from the eval", async () => {
  const result = await benchFixtures();
  expect(JSON.parse(await readFile(fixtureFile, "utf8"))).toEqual(result);
  expect(result.samples.map(({ name, expectedRows }) => [name, expectedRows])).toEqual([
    ["sample-2024", 109],
    ["intl-uk-nhs-app-style", 19],
    ["intl-au-hba1c-dual", 14],
  ]);
  for (const sample of result.samples) {
    expect(sample.system.length).toBeGreaterThan(0);
    expect(sample.user).toContain("<page 1>");
    expect(sample.user.endsWith("Answer with compact JSON on one line.")).toBe(true);
    expect(sample.schema).toMatchObject({
      properties: {
        panels: { items: { properties: { rows: { items: { minItems: 5, maxItems: 5 } } } } },
      },
    });
  }
});
