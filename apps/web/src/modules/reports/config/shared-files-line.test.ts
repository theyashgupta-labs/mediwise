import { expect, test } from "vitest";
import { sharedFilesLine } from "./shared-files-line";

test("the shared files line counts one file and many files", () => {
  expect(sharedFilesLine(1)).toBe(
    "We added 1 file from another app. Check the profile. Then select Read my report.",
  );
  expect(sharedFilesLine(3)).toMatch(/^We added 3 files from another app\./);
});
