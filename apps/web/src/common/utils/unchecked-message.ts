export function uncheckedMessage(
  text: { unchecked: string; unreadRanges: string },
  cause?: "range" | "both",
) {
  if (cause === "both") return `${text.unreadRanges} ${text.unchecked}`;
  return cause === "range" ? text.unreadRanges : text.unchecked;
}
