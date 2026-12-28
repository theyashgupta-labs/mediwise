import type { Messages } from "@/config/messages";

export function unreadLabRangeText(
  header: Messages["markers"]["header"],
  printed: { low: number; high: number; unit: string | null } | null,
) {
  if (!printed) return header.unreadLabRangeWithoutBounds;
  const suffix = printed.unit && printed.unit !== "ratio" ? ` ${printed.unit}` : "";
  return header.unreadLabRange(String(printed.low), `${printed.high}${suffix}`);
}
