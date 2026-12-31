import type { ProfileInput, ProfileUpdate } from "@mediwise/shared";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatLocalDate } from "@/common/utils/date";
import { downloadFile } from "@/common/utils/download";
import { requestFailed } from "@/common/utils/problem-error";
import { ensureLoaderQuery } from "@/config/query-client";
import { discardReportDerivedQueries } from "@/modules/episodes";
import { createProfile, deleteProfile, exportProfileCsv, getProfiles, updateProfile } from "../api";
import type { Profile } from "../types";

const profilesQuery = queryOptions({ queryKey: ["profiles"], queryFn: getProfiles });

export function ensureProfiles() {
  return ensureLoaderQuery(profilesQuery);
}

export function useProfiles() {
  return useQuery(profilesQuery);
}

/**
 * Create, update and delete mutations that refresh the profile list on success.
 *
 * @remarks
 * Also refreshes `me`, whose name is the self profile's name shown in the shell.
 */
export function useProfileMutations() {
  const queryClient = useQueryClient();
  const onSuccess = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["profiles"] }),
      queryClient.invalidateQueries({ queryKey: ["me"] }),
    ]);
  return {
    create: useMutation({
      mutationFn: (input: ProfileInput) => {
        if (navigator.onLine === false) requestFailed();
        return createProfile(input);
      },
      networkMode: "always",
      onSuccess,
    }),
    update: useMutation({
      mutationFn: ({ id, input }: { id: string; input: ProfileUpdate }) => {
        if (navigator.onLine === false) requestFailed();
        return updateProfile(id, input);
      },
      networkMode: "always",
      onSuccess,
    }),
    remove: useMutation({
      mutationFn: (id: string) => {
        if (navigator.onLine === false) requestFailed();
        return deleteProfile(id);
      },
      networkMode: "always",
      meta: { keepCacheOnDeletionRefusal: true },
      onSuccess: (_data, id) => {
        discardReportDerivedQueries(queryClient, id);
        return onSuccess();
      },
    }),
  };
}

/** Downloads a profile's values as a CSV file named after the profile and today's date. */
export function useProfileCsv() {
  return useMutation({
    mutationFn: (profile: Pick<Profile, "id" | "name">) => exportProfileCsv(profile.id),
    onSuccess: (blob, profile) =>
      downloadFile(blob, `mediwise-${profile.name}-values-${formatLocalDate(new Date())}.csv`),
  });
}

/**
 * Records the permission and guardian ticks of several family profiles in one go.
 *
 * @remarks
 * The Home prompt confirms every pending profile at once, so one pending state covers all the updates.
 */
export function useConfirmConsent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (updates: { id: string; input: ProfileUpdate }[]) =>
      Promise.all(updates.map(({ id, input }) => updateProfile(id, input))),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["profiles"] }),
  });
}
