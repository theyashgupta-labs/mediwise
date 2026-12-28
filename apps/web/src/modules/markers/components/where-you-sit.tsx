import { useId } from "react";
import { useT } from "@/common/hooks/use-locale";
import { markersMessages } from "@/config/messages/markers";
import { formatRange, type Range, rangeScale } from "@/common/utils/range-scale";
import { type Status, statusStyles } from "@/common/utils/status";
import { cn } from "@/lib/utils";
import { bandSegments, type BandSegment, formatValue } from "../config/marker";
import type { Bounds } from "../types";

type WhereYouSitProps = {
  value: number;
  unit?: string;
  precision: number;
  status: Status;
  optimal: Bounds | null;
  watch: Bounds | null;
  lab: Bounds | null;
  calibrated: boolean;
  withheld?: boolean;
  unreadLabRange?: boolean;
};

type Kind = Exclude<BandSegment["kind"], "none">;

const toRange = (bounds: Bounds | null): Range | undefined =>
  bounds ? { low: bounds.low ?? undefined, high: bounds.high ?? undefined } : undefined;

const kinds: Kind[] = ["optimal", "watch", "risk"];

const fills: Record<BandSegment["kind"], string> = {
  optimal: "fill-optimal/70",
  watch: "fill-watch/40",
  risk: "fill-risk/55",
  none: "fill-muted",
};

const edges: Record<Kind, string> = {
  optimal: "stroke-optimal",
  watch: "stroke-watch",
  risk: "stroke-risk",
};

const swatches: Record<Kind, string> = {
  optimal: "border-optimal bg-optimal/70",
  watch: "border-watch bg-watch/40",
  risk: "border-risk bg-risk/55",
};

function anchor(pct: number) {
  if (pct < 5) return "start";
  return pct > 95 ? "end" : "middle";
}

export function WhereYouSit({
  value,
  unit,
  precision,
  status,
  optimal,
  watch,
  lab,
  calibrated,
  withheld,
  unreadLabRange,
}: WhereYouSitProps) {
  const clipId = useId();
  const t = useT();
  const markersText = markersMessages(t);
  const scale = rangeScale(value, toRange(lab), toRange(optimal), toRange(watch));
  const segments = bandSegments(optimal, watch)
    .map((segment) => ({
      ...segment,
      from: segment.low === undefined ? 0 : scale.pct(segment.low),
      to: segment.high === undefined ? 100 : scale.pct(segment.high),
    }))
    .filter((segment) => segment.to > segment.from);
  const cuts = segments.slice(1).flatMap((segment) => segment.low ?? []);
  const legend = kinds.flatMap((kind) => {
    const parts = segments
      .filter((segment) => segment.kind === kind)
      .map((segment) => formatRange({ low: segment.low, high: segment.high }));
    return parts.length > 0 ? [{ kind, range: parts.reduce(markersText.sit.either) }] : [];
  });
  const shown = formatValue(value, precision);
  const label = [
    t.common.range.barLabel(`${shown}${unit ? ` ${unit}` : ""}`, t.common.status[status]),
    ...legend.map(({ kind, range }) => markersText.sit[kind](unit ? `${range} ${unit}` : range)),
    lab && t.common.range.labLabel(formatRange(toRange(lab) ?? {}, unit)),
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div data-card className="space-y-4 rounded-xl border bg-card p-5 lg:p-6">
      <div className="space-y-2">
        <svg role="img" aria-label={label} className="block h-22 w-full overflow-visible">
          <text
            x={`${scale.value}%`}
            y="14"
            textAnchor={anchor(scale.value)}
            className="fill-foreground font-mono text-sm font-medium"
          >
            {shown}
          </text>
          <line
            x1={`${scale.value}%`}
            x2={`${scale.value}%`}
            y1="21"
            y2="33"
            strokeWidth="2"
            strokeLinecap="round"
            className="stroke-primary"
          />
          <clipPath id={clipId}>
            <rect y="40" width="100%" height="12" rx="6" />
          </clipPath>
          <g clipPath={`url(#${clipId})`}>
            <rect y="40" width="100%" height="12" className="fill-muted" />
            {segments.map(({ from, to, kind }, index) => (
              <svg key={from} x={`${from}%`} width={`${to - from}%`} y="40" height="12">
                <rect width="100%" height="100%" className={fills[kind]} />
                {kind !== "none" && (
                  <>
                    <rect
                      width="100%"
                      height="100%"
                      strokeWidth="2"
                      className={cn("fill-none", edges[kind])}
                    />
                    {index > 0 && <line y2="100%" strokeWidth="4" className={edges[kind]} />}
                    {index < segments.length - 1 && (
                      <line x1="100%" x2="100%" y2="100%" strokeWidth="4" className={edges[kind]} />
                    )}
                  </>
                )}
              </svg>
            ))}
            {segments.slice(1).map((segment) => (
              <line
                key={segment.from}
                x1={`${segment.from}%`}
                x2={`${segment.from}%`}
                y1="40"
                y2="52"
                strokeWidth="2"
                className="stroke-card"
              />
            ))}
          </g>
          <circle
            cx={`${scale.value}%`}
            cy="46"
            r="8"
            strokeWidth="3"
            className={cn("stroke-card", statusStyles[status].fill)}
          />
          {cuts.map((n) => (
            <text
              key={n}
              x={`${scale.pct(n)}%`}
              y="72"
              textAnchor={anchor(scale.pct(n))}
              className="fill-muted-foreground font-mono text-xs"
            >
              {formatValue(n, precision)}
            </text>
          ))}
          {scale.lab && (
            <>
              <rect y="84" width="100%" height="4" rx="2" className="fill-muted" />
              <rect
                x={`${scale.lab.from}%`}
                width={`${Math.max(scale.lab.to - scale.lab.from, 1)}%`}
                y="84"
                height="4"
                rx="2"
                className="fill-muted-foreground"
              />
            </>
          )}
        </svg>
        {scale.lab && (
          <p className="text-xs text-muted-foreground" aria-hidden>
            {t.common.range.lab}
          </p>
        )}
      </div>
      {legend.length > 0 && (
        <dl
          className="grid grid-cols-3 gap-3 border-t pt-4 text-[0.8125rem] leading-[1.125rem]"
          aria-hidden
        >
          {legend.map(({ kind, range }) => (
            <div key={kind} className="space-y-0.5">
              <dt className="flex items-center gap-1.5 text-muted-foreground">
                <span className={cn("h-2 w-3 rounded-sm border", swatches[kind])} />
                {t.common.status[kind]}
              </dt>
              <dd>{range}</dd>
            </div>
          ))}
        </dl>
      )}
      {!withheld && !calibrated && (optimal || !unreadLabRange) && (
        <p className="text-sm text-muted-foreground">
          {optimal ? markersText.sit.noCalibrated : markersText.sit.noRange}
        </p>
      )}
    </div>
  );
}
