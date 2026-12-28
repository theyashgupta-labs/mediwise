import { expect, test } from "vitest";
import { releaseFileBytes } from "./file-bytes.js";

test("releasing a whole buffer detaches its backing store", () => {
  const data = Buffer.alloc(1024, 42);
  releaseFileBytes(data);
  expect(data.byteLength).toBe(0);
  expect(data.buffer.byteLength).toBe(0);
});

test("releasing a subarray leaves the whole buffer intact", () => {
  const data = Buffer.alloc(8, 42);
  releaseFileBytes(data.subarray(1));
  expect(data).toEqual(Buffer.alloc(8, 42));
});

test("releasing a small pooled buffer leaves its bytes intact", () => {
  const data = Buffer.from("sample");
  expect(data.buffer.byteLength).toBeGreaterThan(data.byteLength);
  releaseFileBytes(data);
  expect(data.toString()).toBe("sample");
});

test("releasing an empty buffer leaves its backing store attached", () => {
  const data = Buffer.alloc(0);
  releaseFileBytes(data);
  expect(new Uint8Array(data.buffer)).toHaveLength(0);
});
