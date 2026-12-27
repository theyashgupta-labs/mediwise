import { CircleAlert } from "lucide-react";
import { useT } from "@/common/hooks/use-locale";
import { EmptyState } from "./empty-state";

export function OfflineState({ level }: { level?: 1 | 2 | 4 }) {
  const t = useT();
  return (
    <div data-testid="shell-offline" className="mb-6">
      <EmptyState
        level={level}
        icon={CircleAlert}
        title={t.shell.offline.title}
        body={t.shell.offline.body}
      />
    </div>
  );
}
