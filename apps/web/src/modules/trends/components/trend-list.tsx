import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { memo } from "react";
import { CappedList } from "@/common/components/capped-list";
import { ComparisonCaveat } from "@/common/components/comparison-caveat";
import { useT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { statusStyles } from "@/common/utils/status";
import { cn } from "@/lib/utils";
import { MarkerValue } from "@/modules/reports";
import { displayDirection, formatChange } from "../config/trends";
import type { TrendItem } from "../types";
import { Sparkline } from "./sparkline";
import { RecentTrendConflicts } from "./trend-conflict";

type TrendListProps = {
  items: TrendItem[];
};

const columns =
  "grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 @2xl:grid-cols-[minmax(0,1fr)_6rem_4rem_9rem_13rem_1rem] @2xl:gap-4";

const TrendRow = memo(function TrendRow({ item }: { item: TrendItem }) {
  const t = useT();
  const latest = item.points.at(-1);
  const primary = latest?.conflict?.primary;
  const status = primary?.status ?? item.latestStatus;
  const unchecked = item.comparisonUnchecked === true;
  const displayed = latest ? displayDirection(item) : null;
  const direction = displayed && trendsMessages(t).direction[displayed];
  const stable = displayed === "stable";
  const recent = item.points.slice(-2);
  const labName = primary ? primary.labName : latest?.labName;
  const showLab = labName && recent.some((point) => point.conflict);
  const showChange = displayed && !unchecked && !recent.some((point) => point.conflict?.primary);
  const shortChange =
    showChange && formatChange(item.change, item.precision, item.unit, stable, true);
  return (
    <div>
      <Link
        to="/trends/$markerKey"
        params={{ markerKey: item.markerKey }}
        data-testid="trend-row"
        className={cn(
          columns,
          "min-h-14 px-4 py-3 transition-colors outline-none [contain-intrinsic-size:auto_4.5rem] [content-visibility:auto] hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:ring-inset @2xl:min-h-12 @2xl:py-2 @2xl:[contain-intrinsic-size:auto_3rem]",
        )}
      >
        <span className="min-w-0">
          <span className="block font-medium break-words">{item.name}</span>
          {direction && (
            <span className="block text-sm text-muted-foreground @2xl:hidden">
              {direction}
              {shortChange && `, ${shortChange}`}
            </span>
          )}
        </span>
        <span className="hidden text-sm text-muted-foreground @2xl:block">{direction}</span>
        {latest && (
          <>
            <Sparkline
              values={item.points.map((point) => point.conflict?.primary?.value ?? point.value)}
              width={64}
              height={24}
            />
            <span className="flex min-w-24 items-center justify-end gap-1.5 text-right">
              <span
                className={cn("size-2 shrink-0 rounded-full", statusStyles[status].mark)}
                aria-hidden
              />
              <span className="sr-only">{t.common.status[status]}</span>
              <span>
                <MarkerValue
                  value={primary?.value ?? latest?.value ?? null}
                  valueText={null}
                  unit={primary?.unit ?? item.unit}
                  precision={item.precision}
                  className="text-sm whitespace-normal"
                />
                {showLab && <span className="block text-xs text-muted-foreground">{labName}</span>}
              </span>
            </span>
            <span className="hidden text-right font-mono text-sm text-muted-foreground @2xl:block">
              {showChange && formatChange(item.change, item.precision, item.unit, stable)}
            </span>
          </>
        )}
        <ChevronRight className="hidden size-4 text-muted-foreground @2xl:block" aria-hidden />
        {unchecked && <ComparisonCaveat className="col-span-full text-sm text-muted-foreground" />}
      </Link>
      <RecentTrendConflicts item={item} />
    </div>
  );
});

export const TrendList = memo(function TrendList({ items }: TrendListProps) {
  const t = trendsMessages(useT());
  return (
    <div data-card className="@container overflow-hidden rounded-xl border bg-card">
      <div
        aria-hidden
        className={cn(
          columns,
          "hidden border-b px-4 py-2 text-xs font-medium text-muted-foreground @2xl:grid",
        )}
      >
        <span>{t.columns.marker}</span>
        <span>{t.controls.direction}</span>
        <span>{t.columns.trend}</span>
        <span className="text-right">{t.columns.latest}</span>
        <span className="text-right">{t.columns.lastChange}</span>
      </div>
      <CappedList
        items={items}
        first={10 + items.filter((item) => item.textConflicts?.length).length}
        itemKey={(item) => item.markerKey}
      >
        {(item) => <TrendRow item={item} />}
      </CappedList>
    </div>
  );
});
