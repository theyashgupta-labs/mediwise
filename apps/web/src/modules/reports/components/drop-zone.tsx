import { maxFileBytes, maxFiles, maxTotalBytes, reportMimes } from "@mediwise/shared";
import { FileUp } from "lucide-react";
import { type Ref, useState } from "react";
import { useT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";
import { cn } from "@/lib/utils";

type DropZoneProps = {
  ref?: Ref<HTMLInputElement>;
  disabled: boolean;
  onFiles: (files: File[]) => void;
};

const mb = 1024 * 1024;

export function MonoNumbers({ text }: { text: string }) {
  return text.split(/(\d+(?:\.\d+)?)/).map((part, index) =>
    index % 2 ? (
      <span key={index} className="font-mono">
        {part}
      </span>
    ) : (
      part
    ),
  );
}

export function DropZone({ ref, disabled, onFiles }: DropZoneProps) {
  const t = reportsMessages(useT());
  const [dragging, setDragging] = useState(false);
  return (
    <label
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(!disabled);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (!disabled) onFiles([...event.dataTransfer.files]);
      }}
      data-card={!dragging || undefined}
      className={cn(
        "flex cursor-pointer flex-col items-center gap-4 rounded-xl border-2 border-dashed bg-card px-6 py-10 text-center sm:py-14 transition-colors focus-within:ring-[3px] focus-within:ring-ring hover:border-primary/60 hover:bg-accent",
        dragging && "border-primary bg-primary/5",
        disabled && "pointer-events-none opacity-60",
      )}
    >
      <span className="flex size-12 items-center justify-center rounded-full bg-muted text-foreground">
        <FileUp className="size-6" aria-hidden />
      </span>
      <span className="space-y-1">
        <span className="block text-lg font-medium">{t.upload.drop}</span>
        <span className="block text-sm text-balance text-muted-foreground">
          <MonoNumbers text={t.upload.limits(maxFiles, maxFileBytes / mb, maxTotalBytes / mb)} />
        </span>
      </span>
      <input
        ref={ref}
        type="file"
        multiple
        accept={reportMimes.join(",")}
        disabled={disabled}
        className="sr-only"
        data-testid="upload-input"
        onChange={(event) => {
          onFiles([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
    </label>
  );
}
