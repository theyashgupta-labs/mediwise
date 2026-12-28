/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { setLocale } from "@/common/hooks/use-locale";
import { DropZone } from "./drop-zone";

test("the file picker offers only PDF, JPEG, PNG and WebP", () => {
  render(<DropZone disabled={false} onFiles={vi.fn()} />);
  expect(screen.getByTestId("upload-input").getAttribute("accept")).toBe(
    "application/pdf,image/jpeg,image/png,image/webp",
  );
});

test.each([
  ["en", "100 pages"],
  ["hi", "100 पेज"],
] as const)("the upload screen shows the page limit in %s", async (locale, limit) => {
  await setLocale(locale);
  const view = render(<DropZone disabled={false} onFiles={vi.fn()} />);
  expect(view.container.textContent).toContain(limit);
  view.unmount();
  await setLocale("en");
});
