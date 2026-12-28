/** @vitest-environment jsdom */
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { usePhotoFlags } from "./use-photo-flags";

const dark = { small: true, dark: true, blurred: false };
const light = { small: true, dark: false, blurred: true };
const bitmap = (width = 1) => ({ width, height: 1, close: vi.fn() });
const photo = (name = "a.jpg", body = "a", lastModified = 1) =>
  new File([body], name, { type: "image/jpeg", lastModified });

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
    getImageData: (_x: number, _y: number, width: number) => ({
      data: new Uint8ClampedArray(width * 4).fill(width === 1 ? 0 : 255),
    }),
  } as unknown as CanvasRenderingContext2D);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderFlags(files: File[], decode = vi.fn(async () => bitmap())) {
  vi.stubGlobal("createImageBitmap", decode);
  let renders = 0;
  const hook = renderHook(
    (selection: File[]) => {
      if (++renders > 40) throw new Error("Photo flags did not settle");
      return usePhotoFlags(selection);
    },
    { initialProps: files, reactStrictMode: true },
  );
  return { ...hook, decode };
}

test("photos settle in file order under StrictMode and PDF and HEIC files are never read", async () => {
  const first = photo();
  const last = photo("b.jpg");
  const files = [
    first,
    new File([], "a.PDF"),
    new File([], "b", { type: "image/heic" }),
    new File([], "c.heic"),
    new File([], "d", { type: "application/pdf" }),
    last,
  ];
  const decode = vi.fn(async () => bitmap());
  decode.mockResolvedValueOnce(bitmap(2));
  const { result, rerender } = renderFlags(files, decode);
  expect(result.current).toEqual(files.map(() => undefined));
  await waitFor(() =>
    expect(result.current).toEqual([light, undefined, undefined, undefined, undefined, dark]),
  );
  rerender(files);
  rerender([last, first]);
  expect(result.current).toEqual([dark, light]);
  expect(decode.mock.calls).toEqual([[first], [last]]);
});

test("matching photos share a read even after removal and each key field matters", async () => {
  const files = [photo(), photo(), photo("b.jpg"), photo("a.jpg", "aa"), photo("a.jpg", "a", 2)];
  const { result, rerender, decode } = renderFlags(files);
  await waitFor(() => expect(result.current).toEqual(files.map(() => dark)));
  expect(decode).toHaveBeenCalledTimes(4);
  rerender([]);
  expect(result.current).toEqual([]);
  rerender([photo()]);
  expect(result.current).toEqual([dark]);
  expect(decode).toHaveBeenCalledTimes(4);
});

test("a failed read leaves its slot empty and can succeed after reselection", async () => {
  const decode = vi.fn(async () => bitmap());
  decode.mockRejectedValueOnce(new Error("Cannot decode"));
  const files = [photo(), photo("b.jpg")];
  const { result, rerender } = renderFlags(files, decode);
  await waitFor(() => expect(result.current).toEqual([undefined, dark]));
  expect(decode).toHaveBeenCalledTimes(2);
  rerender([]);
  rerender(files);
  await waitFor(() => expect(result.current).toEqual([dark, dark]));
  expect(decode).toHaveBeenCalledTimes(3);
});
