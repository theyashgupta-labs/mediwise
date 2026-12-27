import type { Catalog } from ".";
import { episodes } from "./en/episodes";

export function episodesMessages(catalog: Catalog) {
  return "episodes" in catalog ? catalog.episodes : episodes;
}
