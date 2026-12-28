import { ensureLoaderQuery } from "@/config/query-client";
import { meQuery } from "@/modules/me";
import { ensureProfiles } from "@/modules/profiles";

export function loadApp() {
  void ensureLoaderQuery(meQuery).catch(() => undefined);
  void ensureProfiles().catch(() => undefined);
}
