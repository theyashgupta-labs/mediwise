import { ErrorState } from "@/common/components/error-state";
import { useT } from "@/common/hooks/use-locale";
import { useMarker } from "@/modules/markers";
import { FactCard } from "../components/fact-card";
import type { FactTarget } from "../types";

type FactCardContainerProps = { target: FactTarget };

export function FactCardContainer({ target }: FactCardContainerProps) {
  const t = useT();
  const marker = useMarker(target.reportId, target.markerKey);
  if (marker.isError && marker.data === undefined) {
    return <ErrorState message={t.markers.page.loadError} onRetry={() => marker.refetch()} />;
  }
  return <FactCard detail={marker.data} pending={marker.isPending} />;
}
