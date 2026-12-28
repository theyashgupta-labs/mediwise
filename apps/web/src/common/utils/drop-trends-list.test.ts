import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "vitest";
import { dropTrendsList } from "./drop-trends-list";
import { ProblemError } from "./problem-error";

test.each([
  ["missing marker", null, true],
  ["401", new ProblemError("Unauthorized", 401), true],
  ["403", new ProblemError("Forbidden", 403), true],
  ["404", new ProblemError("Not found", 404), true],
  ["loaded marker", { value: 3 }, false],
  ["500", new ProblemError("Server error", 500), false],
  ["408", new ProblemError("Timeout", 408), false],
  ["network error", new Error("Offline"), false],
] as const)(
  "%s preserves the result and clears lists only on refusal",
  async (_, outcome, remove) => {
    const client = new QueryClient();
    const listKeys = [
      ["trends", "p1"],
      ["trends", "p2"],
    ];
    const otherKeys = [
      ["trends", "p1", "tsh"],
      ["trends", "compare", { profileId: "p1" }],
      ["trends", "earlier", "r1"],
      ["markers", "r1"],
    ];
    for (const key of [...listKeys, ...otherKeys]) client.setQueryData(key, [3]);

    if (outcome instanceof Error) {
      await expect(dropTrendsList(client, Promise.reject(outcome))).rejects.toBe(outcome);
    } else {
      await expect(dropTrendsList(client, Promise.resolve(outcome))).resolves.toBe(outcome);
    }

    for (const key of listKeys) {
      if (remove) expect(client.getQueryState(key)).toBeUndefined();
      else expect(client.getQueryData(key)).toEqual([3]);
    }
    for (const key of otherKeys) expect(client.getQueryData(key)).toEqual([3]);
  },
);
