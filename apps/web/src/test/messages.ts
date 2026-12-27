import type { Messages } from "@/config/messages";
import { en } from "@/config/messages/en";
import { assistant } from "@/config/messages/en/assistant";
import { dashboard } from "@/config/messages/en/dashboard";
import { episodes } from "@/config/messages/en/episodes";
import { markers } from "@/config/messages/en/markers";
import { payments } from "@/config/messages/en/payments";
import { profiles } from "@/config/messages/en/profiles";
import { report } from "@/config/messages/en/report";
import { reports } from "@/config/messages/en/reports";
import { trends } from "@/config/messages/en/trends";
import { yearReview } from "@/config/messages/en/year-review";
import { hi } from "@/config/messages/hi";

export const messages = {
  en: {
    common: en.common,
    assistant,
    shell: en.shell,
    auth: en.auth,
    credits: en.credits,
    dashboard,
    episodes,
    markers,
    me: en.me,
    payments,
    profiles,
    report,
    reports,
    settings: en.settings,
    trends,
    yearReview,
  } satisfies Messages,
  hi,
};
