import { plural } from "../plural";
import { formatCount } from "../locales";

export const yearReview = {
  title: "Year in review",
  period: (from: string, to: string) => `${from} to ${to}`,
  card: {
    moved: (n: number) =>
      plural("en", n, {
        one: `${formatCount("en", n)} marker moved`,
        other: `${formatCount("en", n)} markers moved`,
      }),
    stillAtRisk: (n: number) => `${formatCount("en", n)} still at risk`,
  },
  direction: { improved: "Better status", worsened: "Worse" },
  to: "to",
  noScore: "No score",
  stats: { score: "Score", reports: "Reports", labs: "Labs", moved: "Markers moved" },
  moved: {
    title: "Markers that moved",
  },
  risk: {
    annual: "First and last readings",
    recent: "Latest two readings",
    title: "Markers still at risk",
    empty: "No marker kept risk status.",
  },
  conflicts: { numericReading: "Numeric reading" },
  once: {
    title: "Markers measured once",
    titleOn: (date: string) => `Markers measured once, on ${date}`,
  },
  page: {
    print: "Print",
    loadError: "We could not load the year in review.",
    emptyTitle: "No year in review yet",
    emptyBody:
      "A year in review needs two reports from one year. Upload a second report to see what changed.",
    upload: "Upload a report",
    writeIntro: "Write the intro",
    introError: "We could not write the intro. Try again.",
  },
};
