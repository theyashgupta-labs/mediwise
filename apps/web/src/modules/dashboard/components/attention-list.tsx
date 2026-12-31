import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { CappedList } from "@/common/components/capped-list";
import { Section } from "@/common/components/section";
import { StatusBadge } from "@/common/components/status-badge";
import { uncheckedMessage, useT } from "@/common/hooks/use-locale";
import { dashboardMessages } from "@/config/messages/dashboard";
import { trendsMessages } from "@/config/messages/trends";
import { formatShortPlainDate } from "@/common/utils/date";
import { Button } from "@/common/components/controls/button";
import { formatDelta } from "@/modules/markers";
import { MarkerValue, markerLink, studiesLink } from "@/modules/reports";
import {
  type AttentionFilter,
  attentionFilters,
  matchesFilter,
  showsNoChange,
} from "../config/attention-filter";
import { reportDateLabel } from "../config/report-date";
import type { AttentionItem, Dashboard } from "../types";
import { TrendsLink } from "./trends-link";

type AttentionListProps = {
  items: AttentionItem[];
  latestUnchecked?: boolean;
  uncheckedCause?: Dashboard["uncheckedCause"];
  conflicts?: NonNullable<Dashboard["conflicts"]>["markers"];
  first: number;
};

function AttentionRow({ item }: { item: AttentionItem }) {
  const text = dashboardMessages(useT()).attention;
  const date = reportDateLabel(item.date, item.uploaded);
  let detail = item.kind === "alert" ? text.study : undefined;
  if (item.kind === "marker" && item.previous) {
    const previousDate = formatShortPlainDate(item.previous.date);
    const change = text.change(
      formatDelta(item.value, item.previous.value, item.precision),
      item.previous.uploaded ? text.uploadedReport(previousDate) : previousDate,
    );
    detail = showsNoChange(item)
      ? text.stable(change)
      : item.direction === "worsening"
        ? text.worsening(change)
        : change;
  }
  return (
    <Link
      {...(item.kind === "marker"
        ? markerLink(item.reportId, item.markerKey)
        : studiesLink(item.reportId))}
      data-testid="attention-row"
      className="flex min-h-14 items-center gap-3 py-3 pr-3 pl-4 transition-colors outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:ring-inset lg:gap-4"
    >
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 lg:gap-x-4">
        <span className="min-w-0 flex-1 basis-24">
          <span className="line-clamp-2 font-medium break-words">{item.name}</span>
          <span className="block text-sm break-words text-muted-foreground">
            {date}
            {detail && ` · ${detail}`}
          </span>
        </span>
        <span className="ml-auto flex max-w-full shrink-0 flex-col items-end gap-1 lg:flex-row lg:items-center lg:gap-4">
          {item.kind === "marker" && (
            <MarkerValue
              value={item.value}
              valueText={null}
              unit={item.unit}
              precision={item.precision}
              className="text-right text-sm whitespace-normal"
            />
          )}
          <StatusBadge status={item.kind === "alert" ? "risk" : item.status} />
        </span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </Link>
  );
}

export function AttentionList({
  items,
  first,
  latestUnchecked = false,
  uncheckedCause,
  conflicts,
}: AttentionListProps) {
  const catalog = useT();
  const text = dashboardMessages(catalog).attention;
  const [picked, setFilter] = useState<AttentionFilter>("all");
  const filterable = items.length > first;
  const filter = filterable ? picked : "all";
  const shown = items.filter((item) => matchesFilter(item, filter));
  const count = items.length + (conflicts?.length ?? 0);
  return (
    <Section id="needs-attention" title={text.title} count={count} action={<TrendsLink />}>
      {(latestUnchecked || count === 0) && (
        <p data-card className="rounded-xl border bg-card p-4 text-muted-foreground">
          {latestUnchecked ? uncheckedMessage(text, uncheckedCause) : text.none}
        </p>
      )}
      {items.length > 0 && (
        <div className="space-y-3">
          {filterable && (
            <div role="group" aria-label={text.filter} className="flex flex-wrap gap-2">
              {attentionFilters.map((key) => (
                <Button
                  key={key}
                  size="sm"
                  variant={filter === key ? "secondary" : "ghost"}
                  aria-pressed={filter === key}
                  data-testid={`attention-filter-${key}`}
                  onClick={() => setFilter(key)}
                >
                  {text.filters[key]}
                </Button>
              ))}
            </div>
          )}
          {shown.length === 0 ? (
            <p data-card className="rounded-xl border bg-card p-4 text-muted-foreground">
              {text.noneInFilter}
            </p>
          ) : (
            <CappedList
              items={shown}
              first={first}
              itemKey={(item) => `${item.kind}-${item.markerKey ?? item.name}`}
              data-card
              className="overflow-hidden rounded-xl border bg-card"
            >
              {(item) => <AttentionRow item={item} />}
            </CappedList>
          )}
          <p className="text-sm text-muted-foreground">{text.source}</p>
        </div>
      )}
      {conflicts?.map(({ markerKey, name, date }) => (
        <Link
          key={`${markerKey}:${date}`}
          to="/trends/$markerKey"
          params={{ markerKey }}
          className="block rounded-xl border bg-card p-4 underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:ring-inset"
          data-card
        >
          {name} · {formatShortPlainDate(date)} · {trendsMessages(catalog).conflict}
        </Link>
      ))}
    </Section>
  );
}
