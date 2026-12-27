import { reportFilesSchema } from "@mediwise/shared";
import { useMutation } from "@tanstack/react-query";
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

function hasStatus(error: unknown, ...statuses: number[]) {
  return error instanceof ProblemError && statuses.includes(error.status);
}

function deleteDraft(id: string) {
  return cleanup(id).then(
    () => {
      pendingDeletes.delete(id);
    },
    () => {
      pendingDeletes.add(id);
    },
  );
}

function cleanup(id: string, replacement?: boolean) {
  const request = replacement
    ? deleteReportDraft(id).catch(async (error: unknown) => {
        if (!hasStatus(error, 404)) throw error;
        const report = await getReport(id).catch((lookupError: unknown) => {
          if (!hasStatus(lookupError, 409)) throw lookupError;
        });
        if (!report) return;
        if (report.status === "done") return true;
        return deleteReport(id);
      })
    : deleteReport(id);
  return new Promise<boolean | void>((resolve, reject) => {
    const timer = setTimeout(reject, 10_000);
    void request.then(resolve, reject).then(() => clearTimeout(timer));
  }).catch((error: unknown) => {
    if (hasStatus(error, 409)) return true;
    if (hasStatus(error, 404)) return;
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
  const [progress, setProgress] = useState<number[]>([]);
  const pending = useRef<{ id: string; files: File[]; profileId: string } | null>(null);

  const upload = useMutation({
    mutationFn: async ({ files, profileId }: { profileId: string; files: File[] }) => {
      const described = reportFilesSchema.parse(files.map(toReportFile));
      const previous = pending.current;
      const sameFiles =
        previous &&
        files.length === previous.files.length &&
        files.every((file, index) => file === previous.files[index]);
      let kept: boolean | void = undefined;
      if (sameFiles) {
        if (previous.profileId === profileId) {
          try {
            return await confirmUpload(previous.id, profileId);
          } catch (error) {
            if (!hasStatus(error, 404, 409)) throw error;
          }
        } else {
          kept = await cleanup(previous.id, true);
        }
      }
      setProgress(files.map(() => 0));
      if (!sameFiles && previous) kept = await cleanup(previous.id, true).catch(() => false);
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
    onSuccess: (_id, _input, _result, { client }) =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["reports"] }),
        client.invalidateQueries({ queryKey: ["me"] }),
      ]),
  });
  return { upload, progress };
}
