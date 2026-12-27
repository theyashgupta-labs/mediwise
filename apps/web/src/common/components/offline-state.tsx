import { CircleAlert } from "lucide-react";
import { useT } from "@/common/hooks/use-locale";
import { EmptyState } from "./empty-state";

export function OfflineState({ heading }: { heading?: "h1" | "h2" }) {
  const t = useT();
  return (
    <div data-testid="shell-offline" className="mb-6">
      <EmptyState
        heading={heading}
        icon={CircleAlert}
        title={t.shell.offline.title}
        body={t.shell.offline.body}
      />
    </div>
  );
}
