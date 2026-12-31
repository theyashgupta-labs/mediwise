import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { memo } from "react";
import { CappedList } from "@/common/components/capped-list";
import { Section } from "@/common/components/section";
import { StatusBadge } from "@/common/components/status-badge";
import { uncheckedMessage, useT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { formatShortPlainDate } from "@/common/utils/date";
import { formatDelta } from "@/modules/markers";
import { MarkerValue } from "@/modules/reports";
import { roundsToNoChange } from "../config/trends";
import type { Trends, WatchItem } from "../types";
import { TrendConflict } from "./trend-conflict";

type WatchListProps = {
  items: WatchItem[];
  unchecked?: boolean;
  conflicts?: Trends["attentionConflicts"];
  uncheckedCause?: Trends["uncheckedCause"];
};

type WatchConflict = NonNullable<Trends["attentionConflicts"]>[number];

function WatchRow({ item, conflict }: { item: WatchItem; conflict?: WatchConflict }) {
  const t = trendsMessages(useT());
  const text = t.watch;
  const change =
    item.previous &&
    text.change(
      formatDelta(item.value, item.previous.value, item.precision),
      formatShortPlainDate(item.previous.date),
    );
  const worsening =
    item.direction === "worsening" &&
    item.previous &&
    !roundsToNoChange(item.value - item.previous.value, item.precision);
  const detail = change && worsening ? text.worsening(change) : change;
  const showChange = detail && (!conflict || worsening);
  return (
    <>
      <Link
        to="/trends/$markerKey"
        params={{ markerKey: item.markerKey }}
        data-testid="watch-row"
        className="flex min-h-14 items-center gap-3 py-3 pr-3 pl-4 transition-colors outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:ring-inset lg:gap-4"
      >
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 font-medium">{item.name}</span>
          <span className="block text-sm text-muted-foreground">
            {formatShortPlainDate(item.date)}
            {showChange && ` · ${detail}`}
          </span>
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1 lg:flex-row lg:items-center lg:gap-4">
          <MarkerValue
            value={item.value}
            valueText={null}
            unit={item.unit}
            precision={item.precision}
            className="text-sm"
          />
          <StatusBadge status={item.status} />
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </Link>
      {[conflict?.current, conflict?.previous].map((evidence, index) =>
        evidence ? (
          <div key={evidence.date} className="px-4 pb-3">
            <TrendConflict
              date={formatShortPlainDate(evidence.date)}
              earlier={index === 1}
              readings={evidence.readings}
            />
          </div>
        ) : null,
      )}
    </>
  );
}

export const WatchList = memo(function WatchList({
  items,
  unchecked = false,
  uncheckedCause,
  conflicts,
}: WatchListProps) {
  const t = trendsMessages(useT());
  return (
    <Section id="keep-an-eye" title={t.watch.title} count={items.length}>
      {(unchecked || items.length === 0) && (
        <p
          data-testid={items.length === 0 ? "watch-none" : undefined}
          data-card
          className="rounded-xl border bg-card p-4 text-muted-foreground"
        >
          {unchecked ? uncheckedMessage(t.watch, uncheckedCause) : t.watch.none}
        </p>
      )}
      {items.length > 0 && (
        <div className="space-y-3">
          <CappedList
            items={items}
            itemKey={(item) => item.markerKey}
            data-card
            className="overflow-hidden rounded-xl border bg-card"
          >
            {(item) => (
              <WatchRow
                item={item}
                conflict={conflicts?.find(({ markerKey }) => markerKey === item.markerKey)}
              />
            )}
          </CappedList>
          <p className="text-sm text-muted-foreground">{t.watch.description}</p>
        </div>
      )}
    </Section>
  );
});
