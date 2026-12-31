import { getRouteApi, useLocation, useRouter } from "@tanstack/react-router";
import { LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { useT } from "@/common/hooks/use-locale";
import { reportMessages } from "@/config/messages/report";
import { useCrumbLabel } from "@/common/hooks/use-crumb-label";
import { AfterFirstPaint } from "@/common/components/after-first-paint";
import { ErrorState } from "@/common/components/error-state";
import { LoadingState } from "@/common/components/loading-state";
import { RouteNotFound } from "@/common/components/route-error";
import { errorStatus } from "@/config/query-client";
import { ReportEpisodeContainer } from "@/modules/episodes";
import { useMe } from "@/modules/me";
import { useEntityProfile } from "@/modules/profiles";
import { DeleteReportDialog, ReportDeletionUncertain } from "../components/delete-report-dialog";
import { ReportFolds } from "../components/report-folds";
import { ReportToolbar } from "../components/report-toolbar";
import { MoveFirstList } from "../components/move-first-list";
import { ReportFailed } from "../components/report-failed";
import { ReportFiles } from "../components/report-files";
import { ReportLinks } from "../components/report-links";
import { ReportNote } from "../components/report-note";
import { ReportSummary } from "../components/report-summary";
import { ReportTitle } from "../components/report-title";
import { uniqueLabels } from "../config/report";
import { useReportLinks } from "../hooks/use-report-links";
import { useReportTranslation } from "../hooks/use-report-translation";
import { useDeleteReport } from "../hooks/use-delete-report";
import { useReportDetail, useSiblings } from "../hooks/use-reports";
import { useRetryReport } from "../hooks/use-retry-report";
import { useUpdateReportNote } from "../hooks/use-update-report-note";
import { useUpdateReportTitle } from "../hooks/use-update-report-title";
import type { MarkerFilter } from "../types";
import { SharedLinksContainer } from "./shared-links-container";
import { ShareReportContainer } from "./share-report-container";

const route = getRouteApi("/_app/reports/$reportId");
export function ReportContainer() {
  const { params, search } = route.useMatch();
  const { reportId } = params;
  const router = useRouter();
  const t = reportMessages(useT());
  const { report, timedOut, retryLoad: reload } = useReportDetail(reportId);
  useCrumbLabel(`/reports/${reportId}`, report.data?.header.title);
  const retry = useRetryReport();
  const { isPending, reset, mutate, variables, uncertain, error, isError } = useDeleteReport();
  const removeMatches = variables?.id === reportId;
  const saveNote = useUpdateReportNote();
  const saveTitle = useUpdateReportTitle();
  const links = useReportLinks();
  const peers = useSiblings(report.data?.status === "done" ? report.data.profileId : undefined);
  const assistantOn = useMe().data?.assistant.enabled ?? false;
  useEntityProfile(report.data?.profileId);
  const translation = useReportTranslation(reportId, report.data?.translation);
  const [deletingId, setDeletingId] = useState<string>();
  const confirming = deletingId === reportId;
  const [renamingId, setRenamingId] = useState<string>();
  const renaming = renamingId === reportId;
  const actionsRef = useRef<HTMLButtonElement>(null);
  const hash = useLocation({ select: (location) => location.hash });
  if (renamingId && !renaming) setRenamingId(undefined);
  if (deletingId && !confirming && !isPending) setDeletingId(undefined);
  const detail = report.data;
  const missing = errorStatus(report.error) === 404;
  if (removeMatches && uncertain && error) return <ReportDeletionUncertain error={error} />;
  if (report.isPending || (missing && removeMatches && !isError))
    return <LoadingState variant="page" />;
  if (missing) return <RouteNotFound />;
  if (!detail || timedOut) return <ErrorState level={1} message={t.loadError} onRetry={reload} />;
  const { header, status, moveFirst } = detail;
  const excluded = new Set([reportId, ...detail.links.map((link) => link.other.id)]);
  const done = (peers.data ?? []).filter((item) => item.status === "done");
  const linkCandidates = [...uniqueLabels(done, "link")].flatMap(([id, label]) =>
    excluded.has(id) ? [] : [{ id, label }],
  );
  const latestLink = links.link.submittedAt > links.update.submittedAt ? links.link : links.update;
  const setFilter = (next: MarkerFilter) =>
    void router.navigate({
      to: "/reports/$reportId",
      params,
      search: next === "all" ? {} : { show: next },
      replace: true,
      resetScroll: false,
    });
  function confirmDelete() {
    if (!confirming || isPending) return;
    const onSuccess = () => {
      toast.success(t.deleted);
      const { pathname } = router.latestLocation;
      if (pathname.replace(/\/$/, "") !== `/reports/${reportId}`) return reset();
      void router.navigate({ to: "/reports" });
    };
    mutate({ id: reportId, profileId: detail.profileId }, { onSuccess });
  }
  function changeEditing(editing: boolean) {
    if (saveTitle.isError) saveTitle.reset();
    setRenamingId(editing ? reportId : undefined);
    if (!editing) actionsRef.current?.focus();
  }
  return (
    <>
      <ReportToolbar
        {...{ detail, reportId, assistantOn, actionsRef, deleteDisabled: isPending }}
        onRename={() => changeEditing(true)}
        onDelete={() => {
          if (isPending) return;
          reset();
          setDeletingId(reportId);
        }}
        title={
          <ReportTitle
            key={`${reportId}:${renaming}`}
            title={header.title ?? t.title}
            edited={header.titleEdited}
            saving={saveTitle.isPending}
            failed={saveTitle.isError && saveTitle.variables.reportId === reportId}
            onSave={(title, onSuccess) => saveTitle.mutate({ reportId, title }, { onSuccess })}
            editing={renaming}
            onEditingChange={changeEditing}
          />
        }
        share={<ShareReportContainer reportId={reportId} />}
      />
      {status === "failed" && (
        <ReportFailed
          message={report.data.error ?? t.readError}
          retrying={retry.variables === reportId && retry.isPending}
          retryError={retry.variables === reportId ? retry.error?.message : undefined}
          onRetry={report.data.canRetry ? () => retry.mutate(reportId) : undefined}
        />
      )}
      {status === "done" && (
        <div className="space-y-8" data-testid="report-done">
          {(translation.translating || translation.failed) && (
            <p className="flex items-center gap-3 text-sm text-muted-foreground" role="status">
              {translation.translating && (
                <LoaderCircle className="size-4 animate-spin" aria-hidden />
              )}
              {translation.translating ? t.translation.writing : t.translation.failed}
            </p>
          )}
          <ReportSummary header={header} verdict={detail.verdict} />
          {moveFirst.length > 0 && <MoveFirstList reportId={reportId} items={moveFirst} />}
          <AfterFirstPaint>
            <ReportFolds
              detail={detail}
              reportId={reportId}
              hash={hash}
              filter={search.show ?? "all"}
              onFilterChange={setFilter}
              hasLinkActions={linkCandidates.length > 0 || peers.failed}
              links={
                <ReportLinks
                  links={detail.links}
                  candidates={linkCandidates}
                  onRetry={peers.failed ? peers.refetch : undefined}
                  busy={links.link.isPending || links.update.isPending}
                  failed={latestLink.isError && latestLink.variables.reportId === reportId}
                  onUpdate={(linkId, state) => links.update.mutate({ reportId, linkId, state })}
                  onLink={(otherId, kind) => links.link.mutate({ reportId, otherId, kind })}
                />
              }
              note={
                <ReportNote
                  key={reportId}
                  note={detail.note}
                  saving={saveNote.isPending}
                  saved={saveNote.isSuccess && saveNote.variables.reportId === reportId}
                  failed={saveNote.isError && saveNote.variables.reportId === reportId}
                  onSave={(note) => saveNote.mutate({ reportId, note })}
                />
              }
              episode={
                <ReportEpisodeContainer bare reportId={reportId} profileId={detail.profileId} />
              }
            />
          </AfterFirstPaint>
        </div>
      )}
      <AfterFirstPaint>
        {status === "done" && (
          <div className="mt-12">
            <SharedLinksContainer reportId={reportId} />
          </div>
        )}
        <ReportFiles files={report.data.files} className="mt-12" />
      </AfterFirstPaint>
      <DeleteReportDialog
        key={reportId}
        open={confirming}
        assistantOn={assistantOn}
        deleting={isPending}
        error={removeMatches ? error?.message : undefined}
        onConfirm={confirmDelete}
        onOpenChange={() => setDeletingId(undefined)}
      />
    </>
  );
}
