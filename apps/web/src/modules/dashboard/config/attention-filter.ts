import { roundsToNoChange } from "@/modules/trends";
import type { AttentionItem } from "../types";

export const attentionFilters = ["all", "worsening", "risk", "watch"] as const;

export type AttentionFilter = (typeof attentionFilters)[number];

export function showsNoChange(item: Extract<AttentionItem, { kind: "marker" }>) {
  if (!item.previous) return false;
  return roundsToNoChange(item.value - item.previous.value, item.precision);
}

/**
 * Tells whether an attention row belongs to a filter chip.
 *
 * @remarks
 * Worsening and watch overlap on purpose: a watch marker that worsens shows under both chips, but once in the list.
 */
export function matchesFilter(item: AttentionItem, filter: AttentionFilter) {
  if (filter === "all") return true;
  if (filter === "risk") return item.group === "risk";
  if (item.kind === "alert") return false;
  if (filter === "watch") return item.status === "watch";
  return item.direction === "worsening" && !showsNoChange(item);
}
