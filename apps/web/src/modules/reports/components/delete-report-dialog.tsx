import { Link } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { EmptyState } from "@/common/components/empty-state";
import { ErrorState } from "@/common/components/error-state";
import { FormError } from "@/common/components/form-error";
import { LoadingState } from "@/common/components/loading-state";
import { RouteNotFound } from "@/common/components/route-error";
import { ProblemError } from "@/common/utils/problem-error-class";
import { DialogContent } from "@/common/components/controls/overlay-content";
import { useT } from "@/common/hooks/use-locale";
import { reportMessages } from "@/config/messages/report";
import { Button } from "@/common/components/controls/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { useDeleteReport } from "../hooks/use-delete-report";
import type { useReportDetail } from "../hooks/use-reports";

type ReportUnavailableProps = Pick<ReturnType<typeof useReportDetail>, "report" | "retryLoad"> & {
  reportId: string;
  remove: ReturnType<typeof useDeleteReport>;
};

export function ReportUnavailable({ reportId, report, remove, retryLoad }: ReportUnavailableProps) {
  const t = useT();
  const matches = remove.variables?.id === reportId;
  if (matches && remove.error && remove.uncertain) {
    const next = (
      <Link className="underline" to="/reports">
        {t.shell.nav.reports}
      </Link>
    );
    return (
      <EmptyState
        level={1}
        icon={CircleAlert}
        title={reportMessages(t).deleteUncertain}
        body={remove.error.message}
        action={next}
      />
    );
  }
  const missing = report.error instanceof ProblemError && report.error.status === 404;
  if (report.isPending || (missing && matches && !remove.isError))
    return <LoadingState variant="page" />;
  if (missing) return <RouteNotFound />;
  return <ErrorState level={1} message={reportMessages(t).loadError} onRetry={retryLoad} />;
}

type DeleteReportDialogProps = {
  open: boolean;
  assistantOn: boolean;
  deleting: boolean;
  error?: string;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
};

export function DeleteReportDialog({
  open,
  assistantOn,
  deleting,
  error,
  onConfirm,
  onOpenChange,
}: DeleteReportDialogProps) {
  const t = reportMessages(useT());
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!deleting) onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t.deleteDialog.title}</DialogTitle>
          <DialogDescription>
            {t.deleteDialog.description}
            {assistantOn && (
              <>
                {" "}
                <span className="block">{t.deleteDialog.savedAnswers}</span>
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        {error && <FormError message={error} />}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={deleting}>
              {t.deleteDialog.cancel}
            </Button>
          </DialogClose>
          <Button variant="destructive" onClick={onConfirm} disabled={deleting}>
            {deleting ? t.deleteDialog.deleting : t.deleteDialog.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
