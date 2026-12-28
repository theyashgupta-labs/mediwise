import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { meQuery } from "@/modules/me";
import { takeQuestionPack } from "../api";

const pendingPacks = new Map<string, { requestId: string; meUpdatedAtOnConfirmation?: number }>();

/** Spends 1 credit on 20 questions, then refetches `me` for the new credits and questions left. */
export function useQuestionPack(userId: string, questionsLeft: number) {
  const queryClient = useQueryClient();
  const meUpdatedAt = () => queryClient.getQueryState(meQuery.queryKey)?.dataUpdatedAt ?? 0;
  useEffect(() => {
    if (questionsLeft > 0) pendingPacks.delete(userId);
  }, [userId, questionsLeft]);

  return useMutation({
    mutationFn: async () => {
      let pack = pendingPacks.get(userId);
      const confirmedAt = pack?.meUpdatedAtOnConfirmation;
      if (!pack || (confirmedAt !== undefined && meUpdatedAt() > confirmedAt)) {
        pack = { requestId: crypto.randomUUID() };
        pendingPacks.set(userId, pack);
      }
      const result = await takeQuestionPack(pack.requestId);
      await queryClient.cancelQueries({ queryKey: meQuery.queryKey });
      pack.meUpdatedAtOnConfirmation ??= meUpdatedAt();
      return result;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: meQuery.queryKey }),
    onError: () => void queryClient.invalidateQueries({ queryKey: meQuery.queryKey }),
  });
}
