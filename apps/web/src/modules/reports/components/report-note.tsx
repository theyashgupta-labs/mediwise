import { maxReportNoteLength } from "@mediwise/shared";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Textarea } from "@/common/components/controls/textarea";
import { getIntlTag, useT } from "@/common/hooks/use-locale";
import { reportMessages } from "@/config/messages/report";
import { cn } from "@/lib/utils";
import { changedNote, noteStatus } from "../config/note";

type ReportNoteProps = {
  note: string | null;
  saving: boolean;
  saved: boolean;
  failed: boolean;
  onSave: (note: string) => void;
};

export function ReportNote({ note, saving, saved, failed, onSave }: ReportNoteProps) {
  const t = reportMessages(useT());
  const [draft, setDraft] = useState(note ?? "");
  const edited = useRef(false);
  const pendingBlur = useRef(false);
  const lastSent = useRef<string | undefined>(undefined);
  const next = changedNote(draft, note);
  const changed = next !== undefined;
  const status = noteStatus({ saving, failed, saved, changed });

  useEffect(() => {
    if (saving || !pendingBlur.current) return;
    pendingBlur.current = false;
    if (next === undefined || (failed && next === lastSent.current)) return;
    lastSent.current = next;
    onSave(next);
  }, [saving, next, failed, onSave]);

  const flushPendingBlur = useEffectEvent(() => {
    if (!pendingBlur.current) return;
    pendingBlur.current = false;
    const pending = changedNote(draft, lastSent.current ?? note);
    if (pending !== undefined) onSave(pending);
  });

  useEffect(() => () => flushPendingBlur(), []);

  return (
    <section className="max-w-measure space-y-2">
      <label htmlFor="report-note" className="sr-only">
        {t.note.label}
      </label>
      <p id="report-note-help" className="text-sm text-muted-foreground">
        {t.note.help}
      </p>
      <Textarea
        id="report-note"
        value={draft}
        maxLength={maxReportNoteLength}
        rows={3}
        placeholder={t.note.placeholder}
        aria-describedby="report-note-help report-note-status"
        onChange={(event) => {
          edited.current = true;
          setDraft(event.target.value);
        }}
        onFocus={() => {
          pendingBlur.current = false;
        }}
        onBlur={() => {
          if (saving) {
            pendingBlur.current = edited.current;
          } else if (next !== undefined) {
            lastSent.current = next;
            onSave(next);
          }
        }}
        className="min-h-20"
      />
      <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-sm">
        <p
          id="report-note-status"
          aria-live="polite"
          className={cn(failed && changed ? "text-destructive" : "text-muted-foreground")}
        >
          {status}
        </p>
        <p className="ml-auto shrink-0 text-muted-foreground tabular-nums">
          {t.note.characters(
            draft.length.toLocaleString(getIntlTag()),
            maxReportNoteLength.toLocaleString(getIntlTag()),
          )}
        </p>
      </div>
    </section>
  );
}
