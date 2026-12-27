import { FormError } from "@/common/components/form-error";
import { DialogContent } from "@/common/components/controls/overlay-content";
import { Copy, LoaderCircle, MessageCircle } from "lucide-react";
import { useT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";
import { Button } from "@/common/components/controls/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/common/components/controls/input";
import { whatsAppLink } from "../config/share";

type ShareDialogProps = {
  open: boolean;
  link?: { url: string; endsOn: string };
  error?: string;
  copied: boolean;
  ending: boolean;
  onCopy: () => void;
  onEnd: () => void;
  onOpenChange: (open: boolean) => void;
};

export function ShareDialog({
  open,
  link,
  error,
  copied,
  ending,
  onCopy,
  onEnd,
  onOpenChange,
}: ShareDialogProps) {
  const t = reportsMessages(useT());
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t.share.button}</DialogTitle>
          <DialogDescription>{t.share.description}</DialogDescription>
        </DialogHeader>
        {error && <FormError message={error} />}
        {!link && !error && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" aria-hidden />
            {t.share.making}
          </p>
        )}
        {link && (
          <div className="space-y-2">
            <div className="flex gap-2">
              <Input
                readOnly
                value={link.url}
                aria-label={t.share.linkLabel}
                data-testid="share-link"
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button variant="outline" onClick={onCopy}>
                <Copy aria-hidden />
                {copied ? t.share.copied : t.share.copy}
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">{t.share.endsOn(link.endsOn)}</p>
          </div>
        )}
        {link && (
          <DialogFooter>
            <Button variant="ghost" onClick={onEnd} disabled={ending}>
              {ending ? t.share.ending : t.share.end}
            </Button>
            <Button asChild>
              <a href={whatsAppLink(link.url)} target="_blank" rel="noreferrer">
                <MessageCircle aria-hidden />
                {t.share.whatsApp}
              </a>
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
