import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { dropRefused } from "@/config/query-client";
import {
  createEpisode,
  deleteEpisode,
  dismissProposal,
  getEpisode,
  getEpisodes,
  setReportEpisode,
  updateEpisode,
} from "../api";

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

export function useEpisode(id: string) {
  return useQuery({
    queryKey: ["episodes", id],
    queryFn: ({ client, queryKey }) => dropRefused(client, queryKey, getEpisode(id)),
  });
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
