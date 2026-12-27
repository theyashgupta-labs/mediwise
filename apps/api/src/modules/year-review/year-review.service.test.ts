import { expect, test, vi } from "vitest";
import { AppError } from "../../common/errors.js";
import { currentYearReviewIntroHash, getYearReview } from "./year-review.service.js";

const { findProfileById, listDoneReports, findIntro } = vi.hoisted(() => ({
  findProfileById: vi.fn().mockResolvedValue({ id: "p" }),
  listDoneReports: vi.fn(),
  findIntro: vi.fn(),
}));

vi.mock("../profiles/profiles.repo.js", () => ({ findProfileById }));
vi.mock("../links/links.repo.js", () => ({ listProfileLinks: async () => [] }));
vi.mock("../trends/trends.repo.js", () => ({ listDoneReports, listMarkerRows: async () => [] }));
vi.mock("./year-review.repo.js", () => ({ findIntro }));

const first = { id: "a", collectedAt: "2025-01-01", labNames: [], score: 80 };

test("a profile deleted after the export snapshot has no intro hash", async () => {
  findProfileById.mockResolvedValueOnce(undefined);
  await expect(currentYearReviewIntroHash("owner", "p")).resolves.toBeNull();
});

test("the intro hash propagates other profile lookup errors", async () => {
  const error = new AppError(503, "We could not find this profile");
  findProfileById.mockRejectedValueOnce(error);
  await expect(currentYearReviewIntroHash("owner", "p")).rejects.toBe(error);
});

test("one visit has no intro hash", async () => {
  listDoneReports.mockResolvedValue([first]);
  expect(await currentYearReviewIntroHash("owner", "p")).toBeNull();
});

test("the intro hash follows review facts independently of stored text", async () => {
  const last = { ...first, id: "b", collectedAt: "2025-05-01" };
  listDoneReports.mockResolvedValue([first, last]);
  const hash = await currentYearReviewIntroHash("owner", "p");
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  const sentences = ["Two visits."];
  findIntro.mockResolvedValue({ hash, sentences });
  expect((await getYearReview("owner", "p")).intro).toEqual(sentences);
  expect(await currentYearReviewIntroHash("owner", "p")).toBe(hash);
  findIntro.mockResolvedValue({ hash, sentences: ["Two reports."] });
  expect(await currentYearReviewIntroHash("owner", "p")).toBe(hash);
  listDoneReports.mockResolvedValue([first, { ...last, score: 90 }]);
  expect((await getYearReview("owner", "p")).intro).toBeNull();
  const changed = await currentYearReviewIntroHash("owner", "p");
  expect(changed).toMatch(/^[a-f0-9]{64}$/);
  expect(changed).not.toBe(hash);
});
