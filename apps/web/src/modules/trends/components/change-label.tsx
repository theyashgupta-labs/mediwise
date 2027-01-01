import { ArrowDown, ArrowRight, ArrowUp } from "lucide-react";
import { ComparisonCaveat } from "@/common/components/comparison-caveat";
import { useLocale, useT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { cn } from "@/lib/utils";
import { displayDirection, formatChange, roundedChange } from "../config/trends";
import type { Change, TrendDetail } from "../types";

type ChangeLabelProps = {
  change: Change;
  precision: number;
  unit: string | null;
  stable?: boolean;
  className?: string;
};

export function ChangeLabel({ change, precision, unit, stable, className }: ChangeLabelProps) {
  useLocale();
  const { absolute } = roundedChange(change, precision);
  const Arrow = absolute === 0 ? ArrowRight : absolute > 0 ? ArrowUp : ArrowDown;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 font-mono text-sm font-medium whitespace-nowrap",
        className,
      )}
    >
      {!stable && <Arrow className="size-4 shrink-0" aria-hidden />}
      {formatChange(change, precision, unit, stable)}
    </span>
  );
}

type TrendDetailChangeProps = { trend: TrendDetail };

export function TrendDetailChange({ trend }: TrendDetailChangeProps) {
  const t = trendsMessages(useT());
  const direction = displayDirection(trend);
  if (trend.comparisonUnchecked === true) {
    return (
      <p className="space-y-1">
        {direction === "worsening" && (
          <span className="block text-risk">{t.direction.worsening}</span>
        )}
        <ComparisonCaveat className="text-sm text-muted-foreground" />
      </p>
    );
  }

  if (!trend.change || !direction) return null;
  const showChange = !trend.points.slice(-2).some((point) => point.conflict?.primary);
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="text-muted-foreground">{t.direction[direction]}</span>
      {showChange && (
        <ChangeLabel
          stable={direction === "stable"}
          change={trend.change}
          precision={trend.precision}
          unit={trend.unit}
          className={cn(
            "text-base",
            direction === "stable"
              ? "text-muted-foreground"
              : direction === "worsening"
                ? "text-risk"
                : "text-optimal",
          )}
        />
      )}
      <span className="text-muted-foreground">{t.detail.sinceBefore}</span>
    </p>
  );
}
