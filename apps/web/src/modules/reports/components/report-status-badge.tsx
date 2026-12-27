import type { ReportStatus } from "@mediwise/shared";
import { useT } from "@/common/hooks/use-locale";
import { reportMessages } from "@/config/messages/report";
import { Badge } from "@/components/ui/badge";

type ReportStatusBadgeProps = {
  status: ReportStatus;
};

export function ReportStatusBadge({ status }: ReportStatusBadgeProps) {
  const t = reportMessages(useT());
  return (
    <Badge
      variant={status === "failed" ? "destructive" : status === "done" ? "secondary" : "outline"}
    >
      {t.status[status]}
    </Badge>
  );
}
