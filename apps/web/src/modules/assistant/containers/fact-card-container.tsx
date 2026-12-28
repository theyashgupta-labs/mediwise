import { ErrorState } from "@/common/components/error-state";
import { useT } from "@/common/hooks/use-locale";
import { useRefusedQuery } from "@/common/hooks/use-refused-query";
import { markersMessages } from "@/config/messages/markers";
import { useMarker } from "@/modules/markers";
import { FactCard } from "../components/fact-card";
import type { FactTarget } from "../types";

type FactCardContainerProps = { target: FactTarget };

export function FactCardContainer({ target }: FactCardContainerProps) {
  const t = markersMessages(useT());
  const marker = useMarker(target.reportId, target.markerKey);
  const refused = useRefusedQuery(marker);
  if (!marker.isPending && (marker.data === undefined || refused)) {
    return <ErrorState message={t.page.loadError} onRetry={() => marker.refetch()} />;
  }
  return <FactCard detail={marker.data} pending={marker.isPending} />;
}
