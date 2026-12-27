import { Button } from "@/common/components/controls/button";
import { useT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";

type SharedFilesPromptProps = {
  files: File[];
  uploading: boolean;
  onAdd: () => void;
  onRemove: () => void;
};

export function SharedFilesPrompt({ files, uploading, onAdd, onRemove }: SharedFilesPromptProps) {
  const { upload } = reportsMessages(useT());
  if (files.length === 0) return null;

  return (
    <section data-card className="min-w-0 space-y-3 rounded-xl border bg-card p-4 text-sm">
      <h2 className="font-medium">{upload.sharedPrompt(files.length)}</h2>
      <ul className="space-y-1 text-muted-foreground">
        {files.map((file, index) => (
          <li key={index} className="wrap-anywhere" dir="auto">
            {file.name}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={uploading} onClick={onAdd}>
          {upload.addShared}
        </Button>
        <Button type="button" variant="outline" onClick={onRemove}>
          {upload.removeShared}
        </Button>
      </div>
    </section>
  );
}
