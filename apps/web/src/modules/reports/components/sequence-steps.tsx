import { useT } from "@/common/hooks/use-locale";
import { reportMessages } from "@/config/messages/report";
import { formatShortPlainDate as date } from "@/common/utils/date";
import type { FindingSequence } from "../types";

type SequenceStepsProps = { sequence: FindingSequence };

export function SequenceSteps({ sequence }: SequenceStepsProps) {
  const t = reportMessages(useT());
  const later = date(sequence.later.date);
  const lab = sequence.later.labName;
  return (
    <div className="space-y-1 text-sm">
      <ol aria-label={t.sequence.steps} className="space-y-1">
        {[sequence.earlier, sequence.later].map((step) => (
          <li key={step.reportId}>
            <span className="font-medium tabular-nums">
              {step.labName ? `${date(step.date)}, ${step.labName}` : date(step.date)}
            </span>
            : {step.text}
          </li>
        ))}
      </ol>
      <p className="font-medium">
        {sequence.state === "settled"
          ? t.settled.settledBy(later, lab)
          : t.sequence.confirmedBy(later, lab)}
      </p>
    </div>
  );
}
