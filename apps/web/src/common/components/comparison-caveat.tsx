import { useLocale } from "@/common/hooks/use-locale";

const copy = {
  en: "MediWise could not check one of these results against a range, so this change may not be real. Ask your doctor to check both results.",
  hi: "MediWise इनमें से एक नतीजे को रेंज से नहीं जाँच सका, इसलिए यह बदलाव असली न भी हो। अपने डॉक्टर से दोनों नतीजे जाँचने को कहें।",
};

export const improvementSentence =
  /^[^.।]+ (?:moves toward your optimal range\. |आपकी सबसे अच्छी रेंज की ओर बढ़ रहा है। )/;

type ComparisonCaveatProps = { className?: string };

export function ComparisonCaveat({ className }: ComparisonCaveatProps) {
  return <span className={className}>{copy[useLocale()]}</span>;
}
