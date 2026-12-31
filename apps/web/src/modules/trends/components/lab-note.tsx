import { useT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";

type LabNoteProps = { labCount: number; mixedLabEvidence?: boolean };

export function LabNote({ labCount, mixedLabEvidence }: LabNoteProps) {
  const t = trendsMessages(useT());
  if (labCount < 2 && !mixedLabEvidence) return null;
  return (
    <p className="text-sm text-muted-foreground">
      {labCount < 2 ? t.detail.labRangeCaution : t.detail.labNote(labCount)}
    </p>
  );
}
