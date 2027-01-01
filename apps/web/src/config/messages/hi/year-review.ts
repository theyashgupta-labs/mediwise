import type { Messages } from "..";
import { plural } from "../plural";
import { review } from "../review";
import { formatCount } from "../locales";

export const yearReview: Messages["yearReview"] = {
  title: "साल का सार",
  period: (from: string, to: string) => `${from} से ${to}`,
  card: {
    moved: (n: number) =>
      plural("hi", n, {
        one: `${formatCount("hi", n)} मार्कर बदला`,
        other: `${formatCount("hi", n)} मार्कर बदले`,
      }),
    stillAtRisk: (n: number) => review(`${formatCount("hi", n)} अब भी जोखिम में`),
  },
  direction: { improved: review("बेहतर स्थिति"), worsened: review("ज़्यादा खराब") },
  to: "से",
  noScore: "कोई स्कोर नहीं",
  stats: { score: "स्कोर", reports: "रिपोर्ट", labs: "लैब", moved: review("बदले मार्कर") },
  moved: {
    title: "जो मार्कर बदले",
  },
  risk: {
    annual: review("पहली और आखिरी रीडिंग"),
    recent: review("हाल की दो रीडिंग"),
    title: review("जो मार्कर अब भी जोखिम में हैं"),
    empty: review("कोई भी मार्कर लगातार जोखिम में नहीं रहा।"),
  },
  conflicts: { numericReading: review("संख्यात्मक रीडिंग") },
  once: {
    title: "एक बार मापे गए मार्कर",
    titleOn: (date: string) => review(`${date} को एक बार मापे गए मार्कर`),
  },
  page: {
    print: "प्रिंट करें",
    loadError: "हम साल का सार लोड नहीं कर सके।",
    emptyTitle: "अभी साल का सार नहीं है",
    emptyBody:
      "साल के सार के लिए एक साल की दो रिपोर्ट चाहिए। क्या बदला, यह देखने के लिए दूसरी रिपोर्ट अपलोड करें।",
    upload: "रिपोर्ट अपलोड करें",
    writeIntro: "परिचय लिखें",
    introError: "हम परिचय नहीं लिख सके। फिर से कोशिश करें।",
  },
};
