import type { Catalog } from ".";
import { profiles } from "./en/profiles";

export function profilesMessages(catalog: Catalog) {
  return "profiles" in catalog ? catalog.profiles : profiles;
}
