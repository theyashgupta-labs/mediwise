import { Link } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { EmptyState } from "@/common/components/empty-state";
import { FormError } from "@/common/components/form-error";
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

export function ReportDeletionUncertain({ error }: { error: Error }) {
  const t = useT();
  return (
    <EmptyState
      level={1}
      icon={CircleAlert}
      title={reportMessages(t).deleteUncertain}
      body={error.message}
      action={
        <Link className="underline" to="/reports">
          {t.shell.nav.reports}
        </Link>
      }
    />
  );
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
