import { reportFilesSchema } from "@mediwise/shared";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { getT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";
import { ProblemError } from "@/common/utils/problem-error";
import {
  createReport,
  deleteFailedReport,
  deleteReport,
  deleteReportDraft,
  getReport,
  markReportUploaded,
  uploadFile,
} from "../api";
import { toReportFile } from "./use-selected-files";

const pendingStops = new Set<string>();
const stopped = new Set<string>();
const pendingDeletes = new Set<string>();

function hasStatus(error: unknown, ...statuses: number[]) {
  return error instanceof ProblemError && statuses.includes(error.status);
}

function timed<T>(request: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(reject, 10_000);
    void request.then(resolve, reject).then(() => clearTimeout(timer));
  });
}

async function deleteDraft(id: string) {
  try {
    await timed(deleteReport(id));
  } catch (error) {
    if (!hasStatus(error, 404, 409)) {
      pendingDeletes.add(id);
      return;
    }
  }
  pendingDeletes.delete(id);
}

async function stopUpload(id: string) {
  try {
    await deleteReportDraft(id);
    return "stopped";
  } catch (error) {
    if (hasStatus(error, 409)) return "saved";
    if (!hasStatus(error, 404)) throw error;
    const report = await getReport(id).catch((lookupError: unknown) => {
      if (!hasStatus(lookupError, 409)) throw lookupError;
    });
    if (!report) return;
    if (report.status === "done") return "kept";
    await deleteReport(id);
  }
}

async function stop(id: string, required = false) {
  const messages = reportsMessages(getT()).upload;
  pendingStops.delete(id);
  try {
    const result = await timed(stopUpload(id));
    if (result === "stopped") stopped.add(id);
    if (result === "saved") toast.info(messages.earlierUploadKept);
    return result;
  } catch (error) {
    if (hasStatus(error, 409)) return "kept";
    if (hasStatus(error, 404)) return;
    pendingStops.add(id);
    toast.info(messages.earlierUploadNotStopped);
    if (required) {
      if (error instanceof Error && error.message) throw error;
      throw new Error(messages.errors.failed, { cause: error });
    }
  }
}

async function checkStopped(confirmed?: string) {
  let failed = false;
  await Promise.all(
    [...stopped].map(async (id) => {
      if (confirmed) stopped.delete(id);
      if (id === confirmed) return;
      const report = await timed(getReport(id)).catch((error: unknown) => {
        if (hasStatus(error, 404)) stopped.delete(id);
      });
      if (!report) return;
      if (report.status !== "failed") {
        stopped.delete(id);
        return;
      }
      if (confirmed) await timed(deleteFailedReport(id)).catch(() => undefined);
      else failed = true;
    }),
  );
  if (failed) toast.info(reportsMessages(getT()).upload.earlierUploadStopped);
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
    saved?: boolean;
  } | null>(null);

  const upload = useMutation({
    mutationFn: async ({ files, profileId }: { profileId: string; files: File[] }) => {
      const described = reportFilesSchema.parse(files.map(toReportFile));
      const previous = pending.current;
      const sameFiles =
        previous &&
        files.length === previous.files.length &&
        files.every((file, index) => file === previous.files[index]);
      if (previous) pendingStops.delete(previous.id);
      await Promise.all([...pendingStops].map((id) => stop(id)));
      let kept = false;
      if (sameFiles && previous.profileId === profileId) {
        try {
          return await confirmUpload(previous.id, profileId);
        } catch (error) {
          if (!hasStatus(error, 404, 409)) throw error;
        }
      } else if (previous && !previous.saved) {
        const result = await stop(previous.id, Boolean(sameFiles));
        if (result === "stopped") pending.current = null;
        if (result === "saved") previous.saved = true;
        kept = result === "kept";
      }
      setProgress(files.map(() => 0));
      await Promise.all([...pendingDeletes].map(deleteDraft));
      const { id, uploadUrls: urls } = await createReport({ files: described, profileId });
      pending.current = null;
      if (kept) toast.info(reportsMessages(getT()).upload.earlierUploadKept);
      const controller = new AbortController();
      try {
        await Promise.all(
          files.map((file, i) => {
            const errors = reportsMessages(getT()).upload.errors;
            if (!urls[i]) throw new Error(errors.failed);
            return uploadFile(urls[i], file, file.type, controller.signal, errors, (fraction) =>
              setProgress((current) => current.with(i, fraction)),
            );
          }),
        );
      } catch (error) {
        controller.abort();
        await deleteDraft(id);
        throw error;
      }
      return confirmUpload(id);

      async function confirmUpload(id: string, target?: string) {
        setProgress(files.map(() => 1));
        try {
          try {
            await markReportUploaded(id, target);
          } catch (error) {
            if (error instanceof ProblemError && error.status < 500) throw error;
            await markReportUploaded(id, target);
          }
        } catch (error) {
          if (hasStatus(error, 403, 409, 422)) {
            pending.current = null;
            await deleteDraft(id);
          } else {
            pending.current = { id, files: [...files], profileId };
          }
          throw error;
        }
        pending.current = null;
        return id;
      }
    },
    onSettled: async (id, _error, _input, _result, { client }) => {
      await checkStopped(id);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["reports"] }),
        client.invalidateQueries({ queryKey: ["me"] }),
      ]);
    },
  });
  return { upload, progress };
}
