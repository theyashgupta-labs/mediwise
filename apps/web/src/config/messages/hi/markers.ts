import type { Messages } from "..";
import { review } from "../review";

export const markers: Messages["markers"] = {
  noChange: "कोई बदलाव नहीं",
  side: { above: "से ऊपर", below: "से नीचे", outside: "से बाहर" },
  rangeName: { watch: review("ध्यान दें रेंज"), lab: review("लैब रेंज") },
  sentence: {
    optimal: (name: string) => review(`आपका ${name} आपकी प्रोफ़ाइल के लिए सबसे अच्छी रेंज में है।`),
    watch: (name: string, side: string) =>
      review(`आपका ${name} सबसे अच्छी रेंज ${side} है, पर ध्यान दें रेंज में है।`),
    risk: (name: string, side: string, range: string) =>
      review(`आपका ${name} ${range} ${side} है। इस मान के बारे में डॉक्टर से बात करें।`),
    withheld: review(
      "लैब रिपोर्ट पर फ़्लैग के कारण MediWise ने इस मान को स्कोर नहीं किया। अपने डॉक्टर से इसके बारे में पूछें।",
    ),
    urgent: review("इस नतीजे पर तुरंत ध्यान दें। आज ही डॉक्टर से मिलें।"),
    missing: review("इस मान के बारे में डॉक्टर से बात करें।"),
    scoredUnknown: review(
      "MediWise लैब की रेंज नहीं पढ़ सका। आपके स्कोर में हम इस मान के लिए 20 अंक गिन सकते हैं।",
    ),
    unknown: review(
      "MediWise इस मान की जाँच नहीं कर सका। आपकी प्रोफ़ाइल पर कोई कैलिब्रेटेड रेंज लागू नहीं होती।",
    ),
  },
  header: {
    labRange: (range: string) => review(`लैब रेंज: ${range}`),
    unreadLabRange: (low: string, high: string) =>
      review(`लैब ने ${low} से ${high} तक की रेंज छापी है। इस रेंज के दोनों सिरे गलत क्रम में हैं।`),
    unreadLabRangeWithoutBounds: review("MediWise लैब रेंज नहीं पढ़ सका। इस रेंज के दोनों सिरे गलत क्रम में हैं।"),
    noLabRange: review("रिपोर्ट में कोई लैब रेंज नहीं है।"),
  },
  knowledge: {
    whatItIs: "यह क्या है",
    whyItMatters: "यह क्यों ज़रूरी है",
    whatMovesIt: "इसे क्या बदलता है",
  },
  nav: {
    label: "इस रिपोर्ट के दूसरे मार्कर",
    previous: "पिछला मार्कर",
    next: "अगला मार्कर",
  },
  trajectory: {
    first: "यह पहला मान है। अगली रिपोर्ट बदलाव की दिशा दिखाएगी।",
    since: (date: string) => `${date} की रिपोर्ट के बाद से।`,
    band: (range: string) => review(`सबसे अच्छी रेंज ${range}`),
  },
  sit: {
    optimal: (range: string) => review(`सबसे अच्छी रेंज ${range}।`),
    watch: (range: string) => review(`ध्यान दें रेंज ${range}।`),
    risk: (range: string) => review(`जोखिम रेंज ${range}।`),
    either: (first: string, second: string) => `${first} या ${second}`,
    calibratedSource: review("कैलिब्रेटेड रेंज का स्रोत"),
    noCalibrated: review(
      "आपकी प्रोफ़ाइल पर कोई कैलिब्रेटेड रेंज लागू नहीं होती। MediWise लैब रेंज का इस्तेमाल करता है।",
    ),
    noRange: review("आपकी प्रोफ़ाइल पर कोई रेंज लागू नहीं होती।"),
  },
  page: {
    loadError: "हम यह मार्कर लोड नहीं कर सके।",
    missingTitle: "यह मार्कर इस रिपोर्ट में नहीं है",
    missingBody: "रिपोर्ट के मार्कर देखने के लिए रिपोर्ट खोलें।",
    openReport: "रिपोर्ट खोलें",
    whereYouSit: "आपका मान कहाँ है",
    trajectory: "बदलाव का रुख",
    meaning: "आपके लिए इसका मतलब",
    knowledge: "जानकारी",
    calibratedFor: (who: string) => review(`आपके लिए कैलिब्रेट किया गया, ${who}`),
    sources: "स्रोत",
  },
};
