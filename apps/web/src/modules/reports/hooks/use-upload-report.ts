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

async function cleanup(id: string, replacement = false) {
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(reject, 10_000);
      }),
    ]);
  } catch (error) {
    if (hasStatus(error, 404)) return false;
    if (hasStatus(error, 409)) return true;
    if (error instanceof Error && error.message) throw error;
    throw new Error(reportsMessages(getT()).upload.errors.failed, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

async function deleteDraft(id: string) {
  try {
    await cleanup(id);
    pendingDeletes.delete(id);
  } catch {
    pendingDeletes.add(id);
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
  const pending = useRef<{ id: string; files: File[]; profileId: string } | null>(null);

  async function confirmUpload(id: string, files: File[], profileId: string, retry = false) {
    setProgress(files.map(() => 1));
    try {
      const confirm = () => markReportUploaded(id, retry ? profileId : undefined);
      await confirm().catch((error: unknown) => {
        if (error instanceof ProblemError && error.status < 500) throw error;
        return confirm();
      });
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

  const upload = useMutation({
    mutationFn: async ({ profileId, files }: { profileId: string; files: File[] }) => {
      const described = reportFilesSchema.parse(files.map(toReportFile));
      const previous = pending.current;
      const sameFiles =
        files.length === previous?.files.length &&
        files.every((file, index) => file === previous.files[index]);
      let kept: boolean | void = false;
      if (sameFiles && previous.profileId !== profileId) {
        kept = await cleanup(previous.id, true);
      } else if (sameFiles) {
        try {
          return await confirmUpload(previous.id, files, profileId, true);
        } catch (error) {
          if (!hasStatus(error, 404, 409)) throw error;
        }
      }

      setProgress(files.map(() => 0));
      if (previous && !sameFiles) {
        kept = await cleanup(previous.id, true).catch(() => false);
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
    onSuccess: (_id, _input, _result, { client }) =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["reports"] }),
        client.invalidateQueries({ queryKey: ["me"] }),
      ]),
  });
  return { upload, progress };
}
