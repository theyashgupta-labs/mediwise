import { expect, test, vi } from "vitest";
import { currentYearReviewIntroHash, getYearReview } from "./year-review.service.js";

const { listDoneReports, findIntro } = vi.hoisted(() => ({
  listDoneReports: vi.fn(),
  findIntro: vi.fn(),
}));

vi.mock("../profiles/profiles.repo.js", () => ({ findProfileById: async () => ({ id: "p" }) }));
vi.mock("../links/links.repo.js", () => ({ listProfileLinks: async () => [] }));
vi.mock("../trends/trends.repo.js", () => ({ listDoneReports, listMarkerRows: async () => [] }));
vi.mock("./year-review.repo.js", () => ({ findIntro }));

const first = { id: "a", collectedAt: "2025-01-01", labNames: [], score: 80 };

test("one visit has no intro hash", async () => {
  listDoneReports.mockResolvedValue([first]);
  expect(await currentYearReviewIntroHash("owner", "p")).toBeNull();
});

test("the intro hash follows review facts independently of stored text", async () => {
  const last = { ...first, id: "b", collectedAt: "2025-05-01" };
  listDoneReports.mockResolvedValue([first, last]);
  const hash = await currentYearReviewIntroHash("owner", "p");
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  expect(findIntro).not.toHaveBeenCalled();
  const sentences = ["Two visits."];
  findIntro.mockResolvedValue({ hash, sentences });
  expect((await getYearReview("owner", "p")).intro).toEqual(sentences);
  listDoneReports.mockResolvedValue([first, { ...last, score: 90 }]);
  expect(await currentYearReviewIntroHash("owner", "p")).not.toBe(hash);
});
