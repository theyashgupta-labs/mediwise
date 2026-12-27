import { reportFilesSchema } from "@mediwise/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { getT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";
import { ProblemError } from "@/common/utils/problem-error";
import {
  createReport,
  deleteReport,
  deleteReportDraft,
  getReport,
  markReportUploaded,
  uploadFile,
} from "../api";
import { toReportFile } from "./use-selected-files";

const pendingDeletes = new Set<string>();

async function withDeleteTimeout<T>(request: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(reject, 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function deleteDraft(id: string) {
  try {
    await withDeleteTimeout(deleteReport(id));
  } catch (error) {
    if (!(error instanceof ProblemError && [404, 409].includes(error.status))) {
      pendingDeletes.add(id);
      return;
    }
  }
  pendingDeletes.delete(id);
}

async function deleteUnlessRead(id: string) {
  const report = await getReport(id).catch((error: unknown) => {
    if (error instanceof ProblemError && [404, 409].includes(error.status)) return;
    throw error;
  });
  if (!report) return false;
  if (report.status === "done") return true;
  await deleteReport(id);
  return false;
}

async function deleteReplacedUpload(id: string) {
  try {
    await deleteReportDraft(id);
    return false;
  } catch (error) {
    if (error instanceof ProblemError && error.status === 404) return deleteUnlessRead(id);
    throw error;
  }
}

function cleanupReplacement(id: string) {
  return withDeleteTimeout(deleteReplacedUpload(id)).catch((error: unknown) => {
    if (error instanceof ProblemError && error.status === 404) return false;
    if (error instanceof ProblemError && error.status === 409) return true;
    if (error instanceof Error && error.message) throw error;
    throw new Error(reportsMessages(getT()).upload.errors.failed, { cause: error });
  });
}

/**
 * Creates a report, uploads its files in parallel and confirms the upload.
 *
 * @remarks
 * Resolves with the report id. `progress` holds one 0 to 1 fraction per file, in input order.
 */
export function useUploadReport() {
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<number[]>([]);
  const pending = useRef<{ id: string; files: File[]; profileId: string } | null>(null);

  async function confirmUpload(id: string, files: File[], profileId: string, retry = false) {
    setProgress(files.map(() => 1));
    try {
      await markReportUploaded(id, retry ? profileId : undefined);
    } catch (error) {
      if (error instanceof ProblemError && [403, 409, 422].includes(error.status)) {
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

  const upload = useMutation({
    mutationFn: async ({ profileId, files }: { profileId: string; files: File[] }) => {
      const described = reportFilesSchema.parse(files.map(toReportFile));
      const previous = pending.current;
      const sameFiles =
        previous !== null &&
        files.length === previous.files.length &&
        files.every((file, index) => file === previous.files[index]);
      let kept = false;
      if (sameFiles && previous.profileId !== profileId) {
        kept = await cleanupReplacement(previous.id);
      } else if (sameFiles) {
        try {
          return await confirmUpload(previous.id, files, profileId, true);
        } catch (error) {
          if (!(error instanceof ProblemError && [404, 409].includes(error.status))) throw error;
        }
      }

      setProgress(files.map(() => 0));
      if (previous && !sameFiles) {
        kept = await cleanupReplacement(previous.id).catch(() => false);
      }
      if (pendingDeletes.size) await Promise.all([...pendingDeletes].map(deleteDraft));
      const { id, uploadUrls } = await createReport({ profileId, files: described });
      pending.current = null;
      if (kept) toast.info(reportsMessages(getT()).upload.earlierUploadKept);
      const controller = new AbortController();
      try {
        await Promise.all(
          files.map((file, i) => {
            const url = uploadUrls[i];
            const mime = described[i]?.mime;
            const { errors } = reportsMessages(getT()).upload;
            if (!url || !mime) throw new Error(errors.failed);
            return uploadFile(url, file, mime, controller.signal, errors, (fraction) =>
              setProgress((current) => current.with(i, fraction)),
            );
          }),
        );
      } catch (error) {
        controller.abort();
        await deleteDraft(id);
        throw error;
      }
      return confirmUpload(id, files, profileId);
    },
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["reports"] }),
        queryClient.invalidateQueries({ queryKey: ["me"] }),
      ]),
  });
  return { upload, progress };
}
