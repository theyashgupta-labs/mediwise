import {
  type QueryClient,
  type QueryState,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ProblemError } from "@/common/utils/problem-error-class";
import { discardQueries, dropRefused } from "@/config/query-client";
import { yearReviewQuery } from "@/modules/year-review";
import {
  createEpisode,
  deleteEpisode,
  dismissProposal,
  getEpisode,
  getEpisodes,
  setReportEpisode,
  updateEpisode,
} from "../api";
import type { EpisodeDetail, EpisodeList } from "../types";

export function episodesQuery(profileId: string | undefined) {
  return queryOptions({
    queryKey: ["episodes", "profile", profileId],
    queryFn: ({ client, queryKey }) => dropRefused(client, queryKey, getEpisodes(profileId ?? "")),
    enabled: Boolean(profileId),
  });
}

export function useEpisodes(profileId: string | undefined) {
  return useQuery(episodesQuery(profileId));
}

const reportDataRevisions = new WeakMap<QueryClient, ReadonlyMap<string, number>>();

export function watchReportData(client: QueryClient) {
  const revisions = reportDataRevisions.get(client);
  return (profileId: string) =>
    revisions?.get(profileId) === reportDataRevisions.get(client)?.get(profileId);
}

export function discardReportDerivedQueries(
  client: QueryClient,
  profileId: string,
  uncertainDeletion = false,
) {
  const revisions = new Map(reportDataRevisions.get(client));
  revisions.set(profileId, (revisions.get(profileId) ?? 0) + 1);
  reportDataRevisions.set(client, revisions);

  const { queryKey: listKey } = episodesQuery(profileId);
  const list = client.getQueryData<EpisodeList>(listKey);
  const episodeIds = new Set(list?.episodes?.map(({ id }) => id));
  discardQueries(client, {
    queryKey: listKey.slice(0, 1),
    predicate: (query) => {
      const [, id] = query.queryKey;
      if (query.queryKey.length !== 2 || typeof id !== "string") return false;
      const detail = client.getQueryData<EpisodeDetail | null>(query.queryKey);
      if (detail !== undefined) return detail?.profileId === profileId;
      return !uncertainDeletion && episodeIds.has(id);
    },
  });
  discardQueries(client, { queryKey: listKey, exact: true });
  discardQueries(client, { queryKey: yearReviewQuery(profileId).queryKey, exact: true });
}

function canAutoRefetchEpisode(state: QueryState | undefined) {
  const error = state?.error;
  return !(
    state?.data === undefined &&
    error instanceof ProblemError &&
    error.code === "episode_validation_failed"
  );
}

export function useEpisode(id: string) {
  const queryClient = useQueryClient();
  const detailKey = ["episodes", id];
  const options = queryOptions<Awaited<ReturnType<typeof getEpisode>>>({
    queryKey: detailKey,
    retryOnMount: canAutoRefetchEpisode(queryClient.getQueryState(detailKey)),
    refetchOnMount: ({ state }) => canAutoRefetchEpisode(state),
    refetchOnWindowFocus: ({ state }) => canAutoRefetchEpisode(state),
    refetchOnReconnect: ({ state }) => canAutoRefetchEpisode(state),
    queryFn: async ({ client, queryKey }) => {
      const filters = { queryKey, exact: true };
      const query = client.getQueryCache().find(filters);
      const pending = query?.promise;
      const isCurrent = watchReportData(client);
      const episode = await dropRefused(client, queryKey, getEpisode(id));
      if (
        episode &&
        !isCurrent(episode.profileId) &&
        query?.state.fetchStatus === "fetching" &&
        query.promise === pending
      ) {
        discardQueries(client, { ...filters, predicate: (match) => match === query });
      }
      return episode;
    },
  });
  return useQuery(options);
}

/**
 * Changes episodes, then loads every episode and trend again.
 *
 * @remarks
 * The trend tooltips name the episode of each point, so a change to an episode changes the trend pages too.
 */
export function useEpisodeMutations() {
  const queryClient = useQueryClient();
  const onSuccess = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["episodes"] }),
      queryClient.invalidateQueries({ queryKey: ["trends"] }),
    ]);
  return {
    create: useMutation({ mutationFn: createEpisode, onSuccess }),
    dismiss: useMutation({ mutationFn: dismissProposal, onSuccess }),
    update: useMutation({ mutationFn: updateEpisode, onSuccess }),
    remove: useMutation({ mutationFn: deleteEpisode, networkMode: "always", onSuccess }),
    setReport: useMutation({ mutationFn: setReportEpisode, onSuccess }),
  };
}
