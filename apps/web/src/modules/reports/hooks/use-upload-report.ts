import { reportFilesSchema } from "@mediwise/shared";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { getT } from "@/common/hooks/use-locale";
import { AccountChangedError, watchAccount } from "@/common/utils/account-generation";
import { reportsMessages } from "@/config/messages/reports";
import { ProblemError } from "@/common/utils/problem-error-class";
import {
  cleanupDraft,
  createReport,
  getReport,
  markReportUploaded,
  stopUpload,
  uploadFile,
} from "../api";
import { toReportFile } from "./use-selected-files";

const pendingStops = new Set<string>();
const stopped = new Set<string>();
const pendingDeletes = new Set<string>();

let owner: AbortSignal | undefined;

function trackDrafts(signal: AbortSignal) {
  if (owner === signal) return;
  owner = signal;
  signal.addEventListener("abort", () => {
    pendingStops.clear();
    stopped.clear();
    pendingDeletes.clear();
  });
}

function hasStatus(error: unknown, ...statuses: number[]) {
  return error instanceof ProblemError && statuses.includes(error.status);
}

async function checkStoppedUpload(id: string) {
  const { signal } = watchAccount();
  const report = await getReport(id).catch(() => undefined);
  if (signal.aborted) return;
  if (report?.status === "failed" && report.canRetry && stopped.has(id)) {
    toast.info(reportsMessages(getT()).upload.earlierUploadStopped, {
      id: "earlier-upload-stopped",
    });
  }
}

async function deleteDraft(id: string) {
  const { check } = watchAccount();
  try {
    await cleanupDraft(id);
    check();
    pendingDeletes.delete(id);
  } catch (error) {
    check();
    if (error instanceof AccountChangedError) throw error;
    pendingDeletes.add(id);
  }
}

async function stop(id: string, required = false) {
  const { check } = watchAccount();
  const messages = reportsMessages(getT()).upload;
  pendingStops.delete(id);
  try {
    const result = await stopUpload(id);
    check();
    if (result === "stopped") stopped.add(id);
    return result;
  } catch (error) {
    check();
    if (error instanceof AccountChangedError) throw error;
    pendingStops.add(id);
    toast.info(messages.earlierUploadNotStopped);
    if (required) {
      throw error || new Error(messages.errors.failed);
    }
  }
}

/**
 * Creates a report, uploads its files in parallel and confirms the upload.
 *
 * @remarks
 * Resolves with the report id. `progress` holds one 0 to 1 fraction per file, in input order.
 */
export function useUploadReport() {
  const [progress, setProgress] = useState<number[]>([]);
  const pending = useRef<{
    id: string;
    files: File[];
    profileId: string;
    signal: AbortSignal;
  } | null>(null);

  const upload = useMutation({
    onMutate: () => watchAccount(),
    mutationFn: async ({ files, profileId }: { profileId: string; files: File[] }) => {
      const { check, signal } = watchAccount();
      check();
      trackDrafts(signal);
      const described = reportFilesSchema.parse(files.map(toReportFile));
      const previous = pending.current?.signal === signal ? pending.current : null;
      const sameFiles =
        previous &&
        files.length === previous.files.length &&
        files.every((file, index) => file === previous.files[index]);
      if (previous) pendingStops.delete(previous.id);
      await Promise.all([...pendingStops].map((id) => stop(id)));
      check();
      let kept = false;
      if (sameFiles && previous.profileId === profileId) {
        try {
          return await confirmUpload(previous.id, profileId);
        } catch (error) {
          if (!hasStatus(error, 404, 409)) throw error;
          check();
        }
      } else if (previous) {
        const result = await stop(previous.id, Boolean(sameFiles));
        check();
        if (result === "stopped") pending.current = null;
        kept = result === "kept";
      }
      setProgress(files.map(() => 0));
      await Promise.all([...pendingDeletes].map(deleteDraft));
      check();
      const { id, uploadUrls: urls } = await createReport({ files: described, profileId });
      check();
      pending.current = null;
      if (kept) toast.info(reportsMessages(getT()).upload.earlierUploadKept);
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort);
      try {
        await Promise.all(
          files.map((file, i) => {
            check();
            const errors = reportsMessages(getT()).upload.errors;
            if (!urls[i]) throw new Error(errors.failed);
            return uploadFile(urls[i], file, file.type, controller.signal, errors, (fraction) =>
              setProgress((current) => current.with(i, fraction)),
            );
          }),
        );
      } catch (error) {
        controller.abort();
        check();
        await deleteDraft(id);
        check();
        throw error;
      } finally {
        signal.removeEventListener("abort", abort);
      }
      check();
      return confirmUpload(id);

      async function confirmUpload(id: string, target?: string) {
        setProgress(files.map(() => 1));
        const confirm = () => markReportUploaded(id, target, stopped);
        try {
          try {
            await confirm();
          } catch (error) {
            if (error instanceof AccountChangedError) throw error;
            if (error instanceof ProblemError && error.status < 500) throw error;
            check();
            await confirm();
          }
        } catch (error) {
          if (signal.aborted && hasStatus(error, 401)) throw error;
          check();
          if (error instanceof AccountChangedError) throw error;
          if (hasStatus(error, 403, 409, 422)) {
            pending.current = null;
            await deleteDraft(id);
            check();
          } else {
            pending.current = { id, files: [...files], profileId, signal };
          }
          throw error;
        }
        check();
        stopped.clear();
        pending.current = null;
        return id;
      }
    },
    onSettled: async (_id, error, _input, account, { client }) => {
      if (account?.signal.aborted || error instanceof AccountChangedError) return;
      if (error) {
        for (const id of stopped) void checkStoppedUpload(id);
      }
      await Promise.all([
        client.invalidateQueries({ queryKey: ["reports"] }),
        client.invalidateQueries({ queryKey: ["me"] }),
      ]);
      account?.check();
    },
  });
  return { upload, progress };
}
