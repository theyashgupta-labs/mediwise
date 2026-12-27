import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { meQuery } from "@/modules/me";
import { takeQuestionPack } from "../api";

const pendingIds = new Map<string, string>();

/** Spends 1 credit on 20 questions, then refetches `me` for the new credits and questions left. */
export function useQuestionPack(userId: string, questionsLeft: number) {
  const queryClient = useQueryClient();
  const meUpdates = () => queryClient.getQueryState(meQuery.queryKey)?.dataUpdateCount ?? 0;
  useEffect(() => {
    if (questionsLeft > 0) pendingIds.delete(userId);
  }, [userId, questionsLeft]);

  return useMutation({
    mutationFn: async () => {
      const requestId = pendingIds.get(userId) ?? crypto.randomUUID();
      pendingIds.set(userId, requestId);
      const result = await takeQuestionPack(requestId);
      return { ...result, requestId };
    },
    onSuccess: async ({ requestId }) => {
      const before = meUpdates();
      await queryClient.invalidateQueries({ queryKey: meQuery.queryKey });
      if (meUpdates() > before && pendingIds.get(userId) === requestId) pendingIds.delete(userId);
    },
    onError: () => void queryClient.invalidateQueries({ queryKey: meQuery.queryKey }),
  });
}
