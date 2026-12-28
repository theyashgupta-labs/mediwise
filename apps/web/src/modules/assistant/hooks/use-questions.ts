import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { requestFailed } from "@/common/utils/problem-error";
import { askQuestion, clearQuestions, flagQuestion, listQuestions } from "../api";
import type { Question } from "../types";

const pendingIds = new Map<string, { id: string }>();
const inFlight = new Map<string, number>();
const questionsKey = (profileId: string) => ["assistant", profileId] as const;

export function useQuestions(profileId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: questionsKey(profileId ?? ""),
    queryFn: () => listQuestions(profileId ?? ""),
    enabled: enabled && profileId !== undefined,
  });
}

/**
 * Sends one question and puts the stored answer at the top of the cached chat.
 *
 * @remarks
 * The list is newest first, like the API. `me` refetches without being awaited, because an answer can spend a
 * question and a 402 means `me` is stale, and an awaited refetch would keep the question pending.
 */
export function useAskQuestion(profileId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: Parameters<typeof askQuestion>[1]) => {
      const key = `${profileId}:${JSON.stringify([body.question, body.reportId])}`;
      const questionId = pendingIds.get(key)?.id ?? crypto.randomUUID();
      pendingIds.set(key, { id: questionId });
      inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
      try {
        const item = await askQuestion(profileId, { ...body, questionId });
        if (pendingIds.get(key)?.id === questionId) pendingIds.delete(key);
        return item;
      } finally {
        const remaining = (inFlight.get(key) ?? 1) - 1;
        if (remaining) inFlight.set(key, remaining);
        else inFlight.delete(key);
      }
    },
    onSuccess: (item) => {
      if (item.cleared) return;
      queryClient.setQueryData<Question[]>(questionsKey(profileId), (list = []) =>
        list.some(({ id }) => id === item.id) ? list : [item, ...list],
      );
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ["me"] }),
  });
}

export function useFlagQuestion(profileId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: flagQuestion,
    onError: (error) => toast.error(error.message),
    onSuccess: (flagged) =>
      queryClient.setQueryData<Question[]>(questionsKey(profileId), (list = []) =>
        list.map((item) => (item.id === flagged.id ? flagged : item)),
      ),
  });
}

export function useClearQuestions(profileId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => {
      if (navigator.onLine === false) requestFailed();
      return clearQuestions(profileId);
    },
    networkMode: "always",
    onMutate: () =>
      [...pendingIds].filter(([key]) => key.startsWith(`${profileId}:`) && !inFlight.has(key)),
    onSuccess: (_, __, attempts) => {
      for (const [key, attempt] of attempts) {
        if (pendingIds.get(key) === attempt) pendingIds.delete(key);
      }
      queryClient.setQueryData<Question[]>(questionsKey(profileId), []);
    },
  });
}
