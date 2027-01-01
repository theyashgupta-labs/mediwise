import { ComparisonCaveat } from "@/common/components/comparison-caveat";
import { Section } from "@/common/components/section";
import { ValueChart } from "@/common/components/value-chart";
import { useT } from "@/common/hooks/use-locale";
import { markersMessages } from "@/config/messages/markers";
import { formatRange } from "@/common/utils/range-scale";
import type { Status } from "@/common/utils/status";
import { formatDelta } from "../config/marker";
import type { Bounds } from "../types";

type TrajectoryPoint = {
  key: string;
  day: string;
  date: string;
  value: number;
  status: Status;
  current: boolean;
  comparisonUnchecked?: true;
};

type TrajectoryProps = {
  points: TrajectoryPoint[];
  currentLabel: string;
  band: Bounds | null;
  unit?: string;
  precision: number;
  today: Date;
};

export function Trajectory({
  points,
  currentLabel,
  band,
  unit,
  precision,
  today,
}: TrajectoryProps) {
  const t = markersMessages(useT());
  const index = points.findIndex((point) => point.current);
  const current = points[index];
  const previous = points[index - 1];
  const unchecked = current?.comparisonUnchecked === true;
  const change = !unchecked && current && previous && (
    <p className="text-sm text-muted-foreground">
      <span className="font-mono font-medium text-foreground">
        {formatDelta(current.value, previous.value, precision)}
        {unit ? ` ${unit}` : ""}
      </span>{" "}
      {t.trajectory.since(previous.date)}
    </p>
  );
  const bandText =
    band && (band.low !== null || band.high !== null)
      ? t.trajectory.band(
          formatRange({ low: band.low ?? undefined, high: band.high ?? undefined }, unit),
        )
      : "";

  return (
    <Section
      id="trajectory"
      title={t.page.trajectory}
      action={change && <div className="hidden lg:block">{change}</div>}
    >
      {points.length < 2 ? (
        <p data-card className="rounded-xl border bg-card p-5 text-muted-foreground">
          {t.trajectory.first}
        </p>
      ) : (
        <div data-card className="space-y-3 rounded-xl border bg-card p-5 lg:p-6">
          {change && <div className="lg:hidden">{change}</div>}
          {unchecked && <ComparisonCaveat className="block text-sm text-muted-foreground" />}
          <ValueChart
            points={points}
            currentLabel={currentLabel}
            band={band}
            bandLabel={bandText}
            unit={unit}
            precision={precision}
            today={today}
          />
        </div>
      )}
    </Section>
  );
}
