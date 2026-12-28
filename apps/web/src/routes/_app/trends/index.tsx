import { createFileRoute } from "@tanstack/react-router";
import { loadTrends, TrendsContainer, validateTrendsSearch } from "@/modules/trends";

export const Route = createFileRoute("/_app/trends/")({
  validateSearch: validateTrendsSearch,
  loader: loadTrends,
  component: TrendsContainer,
});
