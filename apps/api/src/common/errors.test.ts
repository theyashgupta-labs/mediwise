import { expect, test } from "vitest";
import { ReadStoppedError } from "./errors.js";

test("the daily limit tells readers to upload the report again after the reset", () => {
  expect(new ReadStoppedError("daily_limit").message).toBe(
    "You reached your limit for reading reports today. After the limit resets, upload the report again.",
  );
});
