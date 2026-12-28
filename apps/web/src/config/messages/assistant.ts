import type { Catalog } from ".";
import { assistant } from "./en/assistant";

export function assistantMessages(catalog: Catalog) {
  return "assistant" in catalog ? catalog.assistant : assistant;
}
