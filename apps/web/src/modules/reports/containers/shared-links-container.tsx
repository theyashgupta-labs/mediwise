import { toast } from "sonner";
import { toastError } from "@/common/utils/problem-error";
import { ErrorState } from "@/common/components/error-state";
import { Section } from "@/common/components/section";
import { useT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";
import { ShareList } from "../components/share-list";
import { useEndShare, useShares } from "../hooks/use-shares";

export function SharedLinksContainer({ reportId }: { reportId: string }) {
  const t = useT();
  const reportsText = reportsMessages(t);
  const shares = useShares(reportId);
  const end = useEndShare();
  if (shares.isPending) return null;
  if (shares.isError && shares.data === undefined) {
    return (
      <Section id="shared-links" title={reportsText.share.listTitle}>
        <ErrorState message={t.common.requestFailed} onRetry={() => shares.refetch()} />
      </Section>
    );
  }
  return (
    <ShareList
      links={shares.data}
      endingId={end.isPending ? end.variables.shareId : undefined}
      onEnd={(shareId) =>
        end.mutate(
          { reportId, shareId },
          {
            onSuccess: () => toast.success(reportsText.share.ended),
            onError: toastError,
          },
        )
      }
    />
  );
}
