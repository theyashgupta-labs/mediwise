/** @vitest-environment jsdom */
import { screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { renderWithRouter, resetApp } from "@/test/render-app";
import { MarkerChip } from "./marker-chip";

afterEach(resetApp);

test("the marker link uses a solid focus ring", () => {
  renderWithRouter(
    <MarkerChip reportId="report" markerKey="glucose">
      Glucose
    </MarkerChip>,
  );
  const link = screen.getByRole("link", { name: "Glucose" });
  expect(link.classList).toContain("focus-visible:ring-ring");
});
