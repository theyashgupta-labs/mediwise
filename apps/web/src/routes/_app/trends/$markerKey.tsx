import { createFileRoute } from "@tanstack/react-router";
import { TrendContainer, validateTrendSearch } from "@/modules/trends";

export const Route = createFileRoute("/_app/trends/$markerKey")({
  validateSearch: validateTrendSearch,
  component: TrendContainer,
});
