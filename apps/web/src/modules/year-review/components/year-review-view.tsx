import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { FormError } from "@/common/components/form-error";
import { Section } from "@/common/components/section";
import { StatusBadge } from "@/common/components/status-badge";
import { StatTile } from "@/common/components/surface/stat-tile";
import { getIntlTag, uncheckedMessage, useT } from "@/common/hooks/use-locale";
import { trendsMessages } from "@/config/messages/trends";
import { yearReviewMessages } from "@/config/messages/year-review";
import { Button } from "@/common/components/controls/button";
import { cn } from "@/lib/utils";
import { MarkerValue } from "@/modules/reports";
import { TrendConflict } from "@/modules/trends";
import { countedMoves, formatReviewDate, movedCount } from "../config/year-review";
import type { MarkerInfo, Reading, YearReview } from "../types";

type YearReviewViewProps = {
  review: YearReview;
  profileId: string;
  writingIntro: boolean;
  introError: boolean;
  onWriteIntro: () => void;
};

const directionStyles = {
  improved: "bg-optimal-soft text-optimal",
  worsened: "bg-risk-soft text-risk",
};

type ReadingCellProps = {
  marker: MarkerInfo;
  reading: Reading;
  status?: boolean;
};

function ReadingCell({ marker, reading, status = true }: ReadingCellProps) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <MarkerValue
        value={typeof reading.value === "number" ? reading.value : null}
        valueText={typeof reading.value === "string" ? reading.value : null}
        unit={marker.unit}
        precision={marker.precision}
        className="text-sm whitespace-nowrap"
      />
      {status && <StatusBadge status={reading.status} />}
    </span>
  );
}

type ConflictMarker = NonNullable<YearReview["conflicts"]>[number];
type MarkerNameProps = { marker: MarkerInfo | ConflictMarker; profileId: string };

function MarkerName({ marker, profileId }: MarkerNameProps) {
  if ("from" in marker && typeof marker.from.value === "string") return <span>{marker.name}</span>;
  return (
    <Link
      to="/trends/$markerKey"
      params={{ markerKey: marker.markerKey }}
      search={{ profileId }}
      className="font-medium underline-offset-4 hover:underline"
    >
      {marker.name}
    </Link>
  );
}

type ChangeListProps = {
  items: YearReview["moved" | "stillAtRisk"];
  profileId: string;
  status?: boolean;
};

type ComparisonProps = {
  item: ChangeListProps["items"][number];
  start: Reading;
  status?: boolean;
  label?: string;
  direction?: keyof typeof directionStyles;
};

function Comparison({ item, start, status = false, label, direction }: ComparisonProps) {
  const t = yearReviewMessages(useT());
  const pair = (
    <>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <ReadingCell marker={item} reading={start} status={status} />
        <ArrowRight className="size-4 text-muted-foreground" aria-label={t.to} />
        <ReadingCell marker={item} reading={item.to} status={status} />
      </span>
      {direction && (
        <span
          className={cn(
            "justify-self-start rounded-md px-1.5 py-0.5 text-xs font-medium whitespace-nowrap",
            directionStyles[direction],
          )}
        >
          {t.direction[direction]}
        </span>
      )}
    </>
  );
  if (!label) return pair;
  return (
    <div role="group" aria-label={label}>
      <div className="text-sm font-medium">{label}</div>
      <div className="text-sm text-muted-foreground">
        {t.period(formatReviewDate(start.date), formatReviewDate(item.to.date))}
      </div>
      <div className="flex flex-wrap items-center gap-2">{pair}</div>
    </div>
  );
}

function ChangeList({ items, profileId, status = true }: ChangeListProps) {
  const t = yearReviewMessages(useT());
  return (
    <ul data-card className="divide-y rounded-xl border bg-card">
      {items.map((item) => (
        <li
          key={item.markerKey}
          className="grid gap-2 px-4 py-3 break-inside-avoid sm:grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)_auto] sm:items-center sm:gap-4"
        >
          <MarkerName marker={item} profileId={profileId} />
          {"recentFrom" in item && item.recentFrom ? (
            <div className="space-y-3 sm:col-span-2">
              <Comparison item={item} start={item.from} label={t.risk.annual} />
              <Comparison
                item={item}
                start={item.recentFrom}
                label={t.risk.recent}
                direction="worsened"
              />
            </div>
          ) : (
            <Comparison
              item={item}
              start={item.from}
              status={status}
              direction={"direction" in item ? item.direction : undefined}
            />
          )}
        </li>
      ))}
    </ul>
  );
}

function Conflicts({ review, profileId }: { review: YearReview; profileId: string }) {
  const t = yearReviewMessages(useT());
  return (
    <ul data-card className="divide-y rounded-xl border bg-card">
      {review.conflicts?.map((marker) => {
        const { markerKey, days } = marker;
        const disputed = review.moved.find(
          (item) => item.markerKey === markerKey && item.direction === "improved",
        );
        return (
          <li key={markerKey} className="space-y-2 px-4 py-3 break-inside-avoid">
            <MarkerName marker={marker} profileId={profileId} />
            {days.map(({ date, readings }) => (
              <TrendConflict key={date} date={formatReviewDate(date)} readings={readings} />
            ))}
            {disputed && (
              <Comparison item={disputed} start={disputed.from} status label={t.risk.annual} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function YearReviewView({
  review,
  profileId,
  writingIntro,
  introError,
  onWriteIntro,
}: YearReviewViewProps) {
  const catalog = useT();
  const t = yearReviewMessages(catalog);
  const trends = trendsMessages(catalog);
  const { score, stillAtRisk, measuredOnce, conflicts } = review;
  const hasConflict = Boolean(conflicts?.length);
  const moved = countedMoves(review);
  const intro = hasConflict ? trends.conflict : review.intro?.join(" ");
  const onceDates = new Set(measuredOnce.map(({ date }) => date));
  const onceDate = onceDates.size === 1 ? measuredOnce[0]?.date : undefined;
  const scoreText = (
    <span className="text-xl whitespace-nowrap sm:text-2xl">
      {score.from !== null && score.to !== null ? `${score.from} → ${score.to}` : t.noScore}
    </span>
  );
  return (
    <div className="space-y-10 print:space-y-6">
      <div className="space-y-6">
        {review.unchecked && <p>{uncheckedMessage(trends.watch, review.uncheckedCause)}</p>}
        {intro !== undefined ? (
          <p className="max-w-measure text-lg text-pretty">{intro}</p>
        ) : (
          <div className="space-y-2 print:hidden">
            <Button variant="outline" size="sm" disabled={writingIntro} onClick={onWriteIntro}>
              {t.page.writeIntro}
            </Button>
            {introError && <FormError message={t.page.introError} />}
          </div>
        )}
        <dl className="grid grid-cols-2 gap-2 sm:max-w-2xl sm:grid-cols-4">
          <StatTile label={t.stats.score} value={scoreText} className="px-3 py-2" />
          <StatTile
            label={t.stats.reports}
            value={review.reportCount.toLocaleString(getIntlTag())}
            className="px-3 py-2"
          />
          <StatTile
            label={t.stats.labs}
            value={review.labCount.toLocaleString(getIntlTag())}
            className="px-3 py-2"
          />
          <StatTile
            label={t.stats.moved}
            value={movedCount(review, moved).toLocaleString(getIntlTag())}
            className="px-3 py-2"
          />
        </dl>
      </div>

      {moved.length > 0 && (
        <Section id="review-moved" title={t.moved.title} count={moved.length}>
          <ChangeList items={moved} profileId={profileId} />
        </Section>
      )}

      {hasConflict && <Conflicts review={review} profileId={profileId} />}

      {((!review.unchecked && !hasConflict) || stillAtRisk.length > 0) && (
        <Section id="review-risk" title={t.risk.title} count={stillAtRisk.length || undefined}>
          {stillAtRisk.length > 0 ? (
            <ChangeList items={stillAtRisk} profileId={profileId} status={false} />
          ) : (
            <p className="text-muted-foreground">{t.risk.empty}</p>
          )}
        </Section>
      )}

      {measuredOnce.length > 0 && (
        <Section
          id="review-once"
          title={onceDate ? t.once.titleOn(formatReviewDate(onceDate)) : t.once.title}
          count={measuredOnce.length}
        >
          <ul data-card className="divide-y rounded-xl border bg-card">
            {measuredOnce.map((item) => (
              <li
                key={item.markerKey}
                className="grid gap-2 px-4 py-3 break-inside-avoid sm:grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)_auto] sm:items-center sm:gap-4"
              >
                <MarkerName marker={item} profileId={profileId} />
                <ReadingCell marker={item} reading={item} />
                {!onceDate && (
                  <span className="text-sm text-muted-foreground">
                    {formatReviewDate(item.date)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}
