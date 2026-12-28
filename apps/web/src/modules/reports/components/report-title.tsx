import { maxReportTitleLength } from "@mediwise/shared";
import { useRef, useState } from "react";
import { FormError } from "@/common/components/form-error";
import { getIntlTag, useT } from "@/common/hooks/use-locale";
import { reportMessages } from "@/config/messages/report";
import { Button } from "@/common/components/controls/button";
import { Input } from "@/common/components/controls/input";

type ReportTitleProps = {
  title: string;
  edited: boolean;
  saving: boolean;
  failed: boolean;
  onSave: (title: string, onSuccess: () => void) => void;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
};

export function ReportTitle({
  title,
  edited,
  saving,
  failed,
  onSave,
  editing,
  onEditingChange,
}: ReportTitleProps) {
  const t = reportMessages(useT());
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(title);
  const error = failed && <FormError message={t.rename.saveError} />;

  function save(next: string) {
    onSave(next, () => {
      if (form.current) onEditingChange(false);
    });
  }

  if (!editing) {
    return (
      <div className="space-y-2">
        <h1 className="font-display text-display text-balance wrap-anywhere">{title}</h1>
        {error}
      </div>
    );
  }

  return (
    <form
      ref={form}
      className="w-full max-w-md space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        const next = draft.trim();
        if (!next || saving) return;
        if (next === title) onEditingChange(false);
        else save(next);
      }}
    >
      <h1 className="sr-only">{title}</h1>
      <label htmlFor="report-title" className="text-sm font-medium">
        {t.rename.label}
      </label>
      <Input
        id="report-title"
        value={draft}
        maxLength={maxReportTitleLength}
        autoFocus
        aria-describedby="report-title-help"
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className="flex justify-between gap-4 text-sm text-muted-foreground">
        <p id="report-title-help">{t.rename.help}</p>
        <p className="shrink-0 tabular-nums">
          {t.rename.characters(
            draft.length.toLocaleString(getIntlTag()),
            maxReportTitleLength.toLocaleString(getIntlTag()),
          )}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={saving || !draft.trim()}>
          {t.rename.save}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => onEditingChange(false)}>
          {t.rename.cancel}
        </Button>
        {edited && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={() => save("")}
          >
            {t.rename.restore}
          </Button>
        )}
      </div>
      {error}
    </form>
  );
}
