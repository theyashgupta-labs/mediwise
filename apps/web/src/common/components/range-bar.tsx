import { useId } from "react";
import { useT } from "@/common/hooks/use-locale";
import { cn } from "@/lib/utils";
import { type Band, formatRange, type Range, rangeScale } from "../utils/range-scale";
import { type Status, statusStyles } from "../utils/status";

type RangeBarProps = {
  value: number;
  unit?: string;
  status: Status;
  labRange?: Range;
  calibratedRange?: Range;
  legend?: boolean;
};

function BandRect({ band, className, edge }: { band: Band; className: string; edge?: boolean }) {
  return (
    <rect
      x={`${band.from}%`}
      width={`${band.to - band.from}%`}
      y={edge ? 3.5 : 3}
      height={edge ? 7 : 8}
      className={cn(className, edge && "fill-none")}
    />
  );
}

export function RangeBar({
  value,
  unit,
  status,
  labRange,
  calibratedRange,
  legend = true,
}: RangeBarProps) {
  const clipId = useId();
  const t = useT();
  const scale = rangeScale(value, labRange, calibratedRange);
  const separators = scale.lab
    ? [scale.lab.from, scale.lab.to].filter(
        (x) => scale.calibrated && scale.calibrated.from < x && x < scale.calibrated.to,
      )
    : [];
  const lab = labRange && scale.lab ? formatRange(labRange, unit) : undefined;
  const calibrated =
    calibratedRange && scale.calibrated ? formatRange(calibratedRange, unit) : undefined;
  const label = [
    t.common.range.barLabel(`${value}${unit ? ` ${unit}` : ""}`, t.common.status[status]),
    lab && t.common.range.labLabel(lab),
    calibrated && t.common.range.calibratedLabel(calibrated),
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="space-y-2.5">
      <svg role="img" aria-label={label} className="block h-3.5 w-full overflow-visible">
        <clipPath id={clipId}>
          <rect y="3" width="100%" height="8" rx="4" />
        </clipPath>
        <g clipPath={`url(#${clipId})`}>
          <rect y="3" width="100%" height="8" className="fill-muted" />
          {scale.lab && <BandRect band={scale.lab} className="fill-muted-foreground/25" />}
          {scale.calibrated && <BandRect band={scale.calibrated} className="fill-optimal/45" />}
          {scale.lab && <BandRect band={scale.lab} edge className="stroke-muted-foreground" />}
          {scale.calibrated && <BandRect band={scale.calibrated} edge className="stroke-optimal" />}
          {separators.map((x) => {
            const position = { x1: `${x}%`, x2: `${x}%`, y1: 3, y2: 11 };
            return (
              <g key={x}>
                <line {...position} strokeWidth="3" className="stroke-card" />
                <line {...position} className="stroke-muted-foreground" />
              </g>
            );
          })}
        </g>
        <circle
          cx={`${scale.value}%`}
          cy="7"
          r="6"
          strokeWidth="2"
          className={cn("stroke-card", statusStyles[status].fill)}
        />
      </svg>
      {legend && (lab || calibrated) && (
        <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground" aria-hidden>
          {lab && (
            <div className="flex items-center gap-1.5">
              <dt className="flex items-center gap-1.5">
                <span className="h-2 w-3 rounded-sm border border-muted-foreground bg-muted-foreground/25" />
                {t.common.range.lab}
              </dt>
              <dd className="text-foreground">{lab}</dd>
            </div>
          )}
          {calibrated && (
            <div className="flex items-center gap-1.5">
              <dt className="flex items-center gap-1.5">
                <span className="h-2 w-3 rounded-sm border border-optimal bg-optimal/45" />
                {t.common.range.calibrated}
              </dt>
              <dd className="text-foreground">{calibrated}</dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}
