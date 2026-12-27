import { useT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";

type LabNoteProps = { labCount: number };

export function LabNote({ labCount }: LabNoteProps) {
  const t = trendsMessages(useT());
  if (labCount < 2) return null;
  return <p className="text-sm text-muted-foreground">{t.detail.labNote(labCount)}</p>;
}
