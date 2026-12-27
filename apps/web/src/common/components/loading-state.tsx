import { Skeleton } from "@/components/ui/skeleton";
import { LoadingState as LoadingLayout } from "./loading-layout";

type LoadingStateProps = {
  variant: "list" | "card" | "page";
};

export function LoadingState({ variant }: LoadingStateProps) {
  return <LoadingLayout variant={variant} skeleton={Skeleton} />;
}
