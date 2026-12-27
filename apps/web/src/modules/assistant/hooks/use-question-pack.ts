import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { takeQuestionPack } from "../api";

const pendingIds = new Map<string, string>();

/** Spends 1 credit on 20 questions, then refetches `me` for the new credits and questions left. */
export function useQuestionPack(userId: string, questionsLeft: number) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (questionsLeft > 0) pendingIds.delete(userId);
  }, [userId, questionsLeft]);

  return useMutation({
    mutationFn: async () => {
      const requestId = pendingIds.get(userId) ?? crypto.randomUUID();
      pendingIds.set(userId, requestId);
      const result = await takeQuestionPack(requestId);
      if (pendingIds.get(userId) === requestId) pendingIds.delete(userId);
      return result;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["me"] }),
    onError: () => void queryClient.invalidateQueries({ queryKey: ["me"] }),
  });
}
