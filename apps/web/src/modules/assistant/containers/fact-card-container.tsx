import { ErrorState } from "@/common/components/error-state";
import { useT } from "@/common/hooks/use-locale";
import { markersMessages } from "@/config/messages/markers";
import { useMarker } from "@/modules/markers";
import { FactCard } from "../components/fact-card";
import type { FactTarget } from "../types";

type FactCardContainerProps = { target: FactTarget };

export function FactCardContainer({ target }: FactCardContainerProps) {
  const t = markersMessages(useT());
  const marker = useMarker(target.reportId, target.markerKey);
  if (marker.isError && marker.data === undefined) {
    return <ErrorState message={t.page.loadError} onRetry={() => marker.refetch()} />;
  }
  return <FactCard detail={marker.data} pending={marker.isPending} />;
}
