import { getRouteApi, Link } from "@tanstack/react-router";
import { CalendarRange, Printer, Upload } from "lucide-react";
import { EmptyState } from "@/common/components/empty-state";
import { ErrorState } from "@/common/components/error-state";
import { LoadingState } from "@/common/components/loading-state";
import { PageHeader } from "@/common/components/page-header";
import { useInFlight } from "@/common/hooks/use-in-flight";
import { useT } from "@/common/hooks/use-locale";
import { yearReviewMessages } from "@/config/messages/year-review";
import { Button } from "@/common/components/controls/button";
import { useActiveProfile } from "@/modules/profiles";
import { YearReviewView } from "../components/year-review-view";
import { formatReviewDate } from "../config/year-review";
import { useWriteYearReviewIntro, useYearReview } from "../hooks/use-year-review";

const route = getRouteApi("/_app/year-review");

export function YearReviewContainer() {
  const search = route.useSearch();
  const { profile: active, profiles, profileError } = useActiveProfile();
  const profile = profiles.find((p) => p.id === search.profileId) ?? active;
  const review = useYearReview(profile?.id);
  const data = review.data;
  const t = yearReviewMessages(useT());
  const writeIntro = useWriteYearReviewIntro();
  const write = useInFlight(() => writeIntro.mutateAsync(profile?.id ?? ""));

  return (
    <>
      <PageHeader
        title={t.title}
        description={
          data && profile
            ? `${profile.name} · ${t.period(formatReviewDate(data.from), formatReviewDate(data.to))}`
            : profile?.name
        }
        actions={
          data && (
            <Button variant="outline" className="print:hidden" onClick={() => window.print()}>
              <Printer aria-hidden />
              {t.page.print}
            </Button>
          )
        }
      />
      {!profile && profileError ? (
        <ErrorState {...profileError} />
      ) : (
        review.isPending && <LoadingState variant="list" />
      )}
      {review.isError && <ErrorState message={t.page.loadError} onRetry={() => review.refetch()} />}
      {data === null && (
        <EmptyState
          icon={CalendarRange}
          title={t.page.emptyTitle}
          body={t.page.emptyBody}
          action={
            <Button asChild>
              <Link to="/reports/upload">
                <Upload aria-hidden />
                {t.page.upload}
              </Link>
            </Button>
          }
        />
      )}
      {data && profile && (
        <YearReviewView
          review={data}
          profileId={profile.id}
          writingIntro={write.pending}
          introError={writeIntro.isError}
          onWriteIntro={() => void write.run()}
        />
      )}
    </>
  );
}
