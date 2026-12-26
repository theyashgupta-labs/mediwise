/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { DropZone } from "./drop-zone";

test("the file picker offers only PDF, JPEG, PNG and WebP", () => {
  render(<DropZone disabled={false} onFiles={vi.fn()} />);
  expect(screen.getByTestId("upload-input").getAttribute("accept")).toBe(
    "application/pdf,image/jpeg,image/png,image/webp",
  );
});
