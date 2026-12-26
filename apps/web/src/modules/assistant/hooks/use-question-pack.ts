import { useMutation, useQueryClient } from "@tanstack/react-query";
import { takeQuestionPack } from "../api";

const pendingIds = new Map<string, string>();

/** Spends 1 credit on 20 questions, then refetches `me` for the new credits and questions left. */
export function useQuestionPack(userId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const requestId = pendingIds.get(userId) ?? crypto.randomUUID();
      pendingIds.set(userId, requestId);
      const result = await takeQuestionPack(requestId);
      if (pendingIds.get(userId) === requestId) pendingIds.delete(userId);
      return result;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["me"] }),
  });
}
