import { FormError } from "@/common/components/form-error";
import { DialogContent } from "@/common/components/controls/overlay-content";
import { useT } from "@/common/hooks/use-locale";
import { assistantMessages } from "@/config/messages/assistant";
import { Button } from "@/common/components/controls/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type ClearChatDialogProps = {
  open: boolean;
  clearing: boolean;
  error?: string;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
};

export function ClearChatDialog({
  open,
  clearing,
  error,
  onConfirm,
  onOpenChange,
}: ClearChatDialogProps) {
  const t = assistantMessages(useT()).clearDialog;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!clearing) onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t.title}</DialogTitle>
          <DialogDescription>{t.description}</DialogDescription>
        </DialogHeader>
        {error && <FormError message={error} />}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" className="min-h-11" disabled={clearing}>
              {t.cancel}
            </Button>
          </DialogClose>
          <Button
            data-testid="assistant-clear-confirm"
            variant="destructive"
            className="min-h-11"
            onClick={onConfirm}
            disabled={clearing}
          >
            {clearing ? t.clearing : t.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
