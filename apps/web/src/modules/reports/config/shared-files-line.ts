import { getT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";

/** Tells the user how many shared files we added and what to do next. */
export function sharedFilesLine(count: number) {
  return reportsMessages(getT()).upload.shared(count);
}
