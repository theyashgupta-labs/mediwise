import { en } from "./en";
import type { assistant } from "./en/assistant";
import type { dashboard } from "./en/dashboard";
import type { episodes } from "./en/episodes";
import type { markers } from "./en/markers";
import type { payments } from "./en/payments";
import type { profiles } from "./en/profiles";
import type { report } from "./en/report";
import type { reports } from "./en/reports";
import type { trends } from "./en/trends";
import type { yearReview } from "./en/year-review";
import type { Locale } from "./locales";

export type Messages = typeof en & {
  assistant: typeof assistant;
  dashboard: typeof dashboard;
  episodes: typeof episodes;
  markers: typeof markers;
  payments: typeof payments;
  profiles: typeof profiles;
  report: typeof report;
  reports: typeof reports;
  trends: typeof trends;
  yearReview: typeof yearReview;
};

export type Catalog = typeof en | Messages;

let hindi: Messages | undefined;

export const messages: Record<Locale, Catalog> = {
  en,
  get hi() {
    return hindi ?? en;
  },
};

export async function loadHindi() {
  hindi ??= (await import("./hi")).hi;
}

export { defaultLocale, intlTag, isLocale, localeNames, locales, type Locale } from "./locales";
