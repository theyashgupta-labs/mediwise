import type { Catalog } from ".";
import { markers } from "./en/markers";

export function markersMessages(catalog: Catalog) {
  return "markers" in catalog ? catalog.markers : markers;
}
