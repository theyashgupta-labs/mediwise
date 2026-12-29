import { ErrorState } from "@/common/components/error-state";
import { useT } from "@/common/hooks/use-locale";
import { episodesMessages } from "@/config/messages/episodes";
import { LoadingState } from "@/common/components/loading-state";
import { ReportEpisode } from "../components/report-episode";
import { useEpisodeMutations, useEpisodes } from "../hooks/use-episodes";

type ReportEpisodeContainerProps = {
  reportId: string;
  profileId: string;
  bare?: boolean;
};

export function ReportEpisodeContainer({ reportId, profileId, bare }: ReportEpisodeContainerProps) {
  const t = episodesMessages(useT());
  const episodes = useEpisodes(profileId);
  const { create, setReport } = useEpisodeMutations();
  if (episodes.isPending) return <LoadingState variant="card" />;
  if (episodes.isError && episodes.data === undefined) {
    return <ErrorState message={t.loadError} onRetry={() => episodes.refetch()} />;
  }
  const current = episodes.data.episodes.find((episode) => episode.reportIds.includes(reportId));
  return (
    <ReportEpisode
      key={current?.id ?? "none"}
      bare={bare}
      current={current}
      episodes={episodes.data.episodes}
      busy={create.isPending || setReport.isPending}
      failed={create.isError || setReport.isError}
      onAdd={(episodeId) => {
        create.reset();
        setReport.mutate({ reportId, episodeId });
      }}
      onCreate={(name) => {
        setReport.reset();
        create.mutate({ profileId, name, reportIds: [reportId] });
      }}
      onRemove={() => {
        create.reset();
        setReport.mutate({ reportId, episodeId: null });
      }}
    />
  );
}
