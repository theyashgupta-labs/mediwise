import type { ReportStatus } from "@mediwise/shared";
import type { Status } from "@/common/utils/status";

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

const statusOrder: Status[] = ["risk", "watch", "optimal", "unknown"];

/** Counts the items of each status, worst first, and leaves out a status with no item. */
export function statusCounts(items: { status: Status }[]) {
  return statusOrder
    .map((status) => ({ status, count: items.filter((item) => item.status === status).length }))
    .filter(({ count }) => count > 0);
}
