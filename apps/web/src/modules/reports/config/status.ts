import type { ReportStatus } from "@mediwise/shared";

export const reportPollMs = {
  initial: 500,
  active: 1_000,
  paused: 3_000,
};

export const statusGroupOrder: ReportStatus[] = [
  "processing",
  "queued",
  "paused",
  "done",
  "failed",
];

export const inProgress = (status: ReportStatus) =>
  status === "queued" || status === "processing" || status === "paused";
