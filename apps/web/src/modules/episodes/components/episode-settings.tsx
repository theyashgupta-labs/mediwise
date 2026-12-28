import { DialogContent } from "@/common/components/controls/overlay-content";
import { useState } from "react";
import { Section } from "@/common/components/section";
import { useT } from "@/common/hooks/use-locale";
import { episodesMessages } from "@/config/messages/episodes";
import { Button } from "@/common/components/controls/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FormError } from "@/common/components/form-error";
import { EpisodeFields } from "./episode-fields";

type EpisodeSettingsProps = {
  name: string;
  note: string | null;
  ended: boolean;
  busy: boolean;
  failed: boolean;
  deleting: boolean;
  deleteFailed: boolean;
  onClearDeleteError: () => void;
  onSave: (fields: { name: string; note: string }) => void;
  onToggleEnd: () => void;
  onDelete: () => void;
};

export function EpisodeSettings({
  name: savedName,
  note: savedNote,
  ended,
  busy,
  failed,
  deleting,
  deleteFailed,
  onClearDeleteError,
  onSave,
  onToggleEnd,
  onDelete,
}: EpisodeSettingsProps) {
  const t = episodesMessages(useT()).settings;
  const [nameDraft, setNameDraft] = useState<string>();
  const [noteDraft, setNoteDraft] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const name = nameDraft ?? savedName;
  const note = noteDraft ?? savedNote ?? "";
  const changed = name.trim() !== savedName || note.trim() !== (savedNote ?? "");

  if (!busy && nameDraft === savedName) setNameDraft(undefined);
  if (!busy && noteDraft === (savedNote ?? "")) setNoteDraft(undefined);

  function openDeleteDialog() {
    if (deleteFailed) onClearDeleteError();
    setConfirming(true);
  }

  return (
    <Section id="episode-settings" title={t.title} className="print:hidden">
      <form
        data-card
        className="space-y-4 rounded-xl border bg-card p-6"
        onSubmit={(event) => {
          event.preventDefault();
          setNameDraft(nameDraft?.trim());
          setNoteDraft(noteDraft?.trim());
          onSave({ name: name.trim(), note: note.trim() });
        }}
      >
        <EpisodeFields
          id="episode-settings"
          name={name}
          note={note}
          onNameChange={setNameDraft}
          onNoteChange={setNoteDraft}
        />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy || !changed || !name.trim()}>
            {t.save}
          </Button>
          <Button type="button" variant="outline" disabled={busy} onClick={onToggleEnd}>
            {ended ? t.reopen : t.end}
          </Button>
          <Button type="button" variant="ghost" onClick={openDeleteDialog}>
            {t.delete}
          </Button>
        </div>
        {failed && <FormError message={t.failed} />}
      </form>
      <Dialog
        open={confirming}
        onOpenChange={(open) => {
          if (!deleting) setConfirming(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t.deleteDialog.title}</DialogTitle>
            <DialogDescription>{t.deleteDialog.description}</DialogDescription>
          </DialogHeader>
          {deleteFailed && <FormError message={t.deleteDialog.failed} />}
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={deleting}>
                {t.deleteDialog.cancel}
              </Button>
            </DialogClose>
            <Button variant="destructive" onClick={onDelete} disabled={deleting}>
              {deleting ? t.deleteDialog.deleting : t.deleteDialog.confirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}
