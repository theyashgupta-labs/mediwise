import { getRouteApi, useLocation, useNavigate } from "@tanstack/react-router";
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
import { ProblemError } from "@/common/utils/problem-error";
import { ReportEpisodeContainer } from "@/modules/episodes";
import { useMe } from "@/modules/me";
import { useEntityProfile } from "@/modules/profiles";
import { DeleteReportDialog } from "../components/delete-report-dialog";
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
  const { reportId } = route.useParams();
  const { show } = route.useSearch();
  const navigate = useNavigate();
  const t = reportMessages(useT());
  const { report, timedOut, retryLoad } = useReportDetail(reportId);
  useCrumbLabel(`/reports/${reportId}`, report.data?.header.title);
  const retry = useRetryReport();
  const retryMatches = retry.variables === reportId;
  const remove = useDeleteReport();
  const saveNote = useUpdateReportNote();
  const saveTitle = useUpdateReportTitle();
  const links = useReportLinks();
  const peers = useSiblings(report.data?.status === "done" ? report.data.profileId : undefined);
  const assistantOn = useMe().data?.assistant.enabled ?? false;
  useEntityProfile(report.data?.profileId);
  const translation = useReportTranslation(reportId, report.data?.translation);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [renamingId, setRenamingId] = useState<string>();
  const renaming = renamingId === reportId;
  const actionsRef = useRef<HTMLButtonElement>(null);
  const hash = useLocation({ select: (location) => location.hash });
  if (renamingId && !renaming) setRenamingId(undefined);
  if (report.isPending) return <LoadingState variant="page" />;
  if (report.error instanceof ProblemError && report.error.status === 404) return <RouteNotFound />;
  if ((report.isError && report.data === undefined) || timedOut) {
    return <ErrorState level={1} message={t.loadError} onRetry={retryLoad} />;
  }
  const detail = report.data;
  const { header, status } = detail;
  const excluded = new Set([reportId, ...detail.links.map((link) => link.other.id)]);
  const done = (peers.data ?? []).filter((item) => item.status === "done");
  const linkCandidates = Array.from(uniqueLabels(done, "link"))
    .filter(([id]) => !excluded.has(id))
    .map(([id, label]) => ({ id, label }));
  const latestLink = links.link.submittedAt > links.update.submittedAt ? links.link : links.update;
  function setFilter(next: MarkerFilter) {
    void navigate({
      to: "/reports/$reportId",
      params: { reportId },
      search: next === "all" ? {} : { show: next },
      replace: true,
      resetScroll: false,
    });
  }
  function confirmDelete() {
    remove.mutate(
      { id: reportId, profileId: detail.profileId },
      {
        onSuccess: () => {
          toast.success(t.deleted);
          void navigate({ to: "/reports" });
        },
      },
    );
  }
  function changeEditing(editing: boolean) {
    if (saveTitle.isError) saveTitle.reset();
    setRenamingId(editing ? reportId : undefined);
    if (!editing) actionsRef.current?.focus();
  }
  return (
    <>
      <ReportToolbar
        detail={detail}
        reportId={reportId}
        assistantOn={assistantOn}
        actionsRef={actionsRef}
        onRename={() => changeEditing(true)}
        onDelete={() => {
          remove.reset();
          setConfirmingDelete(true);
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
          retrying={retryMatches && retry.isPending}
          retryError={retryMatches ? retry.error?.message : undefined}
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
          {detail.moveFirst.length > 0 && (
            <MoveFirstList reportId={reportId} items={detail.moveFirst} />
          )}
          <AfterFirstPaint>
            <ReportFolds
              detail={detail}
              reportId={reportId}
              hash={hash}
              filter={show ?? "all"}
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
        open={confirmingDelete}
        assistantOn={assistantOn}
        deleting={remove.isPending}
        error={remove.error?.message}
        onConfirm={confirmDelete}
        onOpenChange={setConfirmingDelete}
      />
    </>
  );
}
