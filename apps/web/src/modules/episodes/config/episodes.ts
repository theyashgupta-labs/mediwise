import { getT } from "@/common/hooks/use-locale";
import { reportMessages } from "@/config/messages/report";
import { formatShortPlainDate } from "@/common/utils/date";

export function formatEpisodeDate(date: string) {
  return formatShortPlainDate(date);
}

export function episodeDays(from: string, to: string) {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

/** Names a study by its kind and the body region the report prints, for example "Ultrasound, Pelvis". */
export function studyLabel(kind: string, bodyRegion: string | null) {
  const { studies } = reportMessages(getT());
  const kinds: Record<string, string> = studies.kinds;
  const name = kinds[kind] ?? studies.kinds.other;
  return bodyRegion ? `${name}, ${bodyRegion}` : name;
}
