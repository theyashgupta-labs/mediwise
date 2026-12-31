import { watchAccount } from "@/common/utils/account-generation";
import { ProblemError } from "@/common/utils/problem-error-class";
import type { Messages } from "@/config/messages";
import { api, request, send } from "@/lib/api";
import type { CreateReportInput, ReportNoteInput, ReportTitleInput } from "@mediwise/shared";
import type { LinkInput, UpdateLinkInput } from "./types";

export async function createReport(input: CreateReportInput) {
  return request(api.reports.$post({ json: input }));
}

export async function createShare(reportId: string) {
  return request(api.reports[":id"].share.$post({ param: { id: reportId }, json: { days: 7 } }));
}

export async function deleteReport(id: string) {
  return send(api.reports[":id"].$delete({ param: { id } }));
}

function timed<T>(request: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(reject, 10_000);
    void request.then(resolve, reject).then(() => clearTimeout(timer));
  });
}

function cleanupStatus(error: unknown) {
  if (error instanceof ProblemError && [404, 409].includes(error.status)) return error.status;
  throw error;
}

export function cleanupDraft(id: string) {
  return timed(removeDraft(id));
}

function removeDraft(id: string) {
  return deleteReport(id).catch(cleanupStatus);
}

export function stopUpload(id: string) {
  return timed(requestStop(id));
}

async function requestStop(id: string) {
  const { check } = watchAccount();
  try {
    await send(api.reports[":id"].draft.$delete({ param: { id }, query: { keep: "1" } }));
    return "stopped";
  } catch (error) {
    if (cleanupStatus(error) === 409) return "kept";
  }

  check();
  const report = await getReport(id).catch(cleanupStatus);
  check();
  if (typeof report === "number") return;
  if (report.status === "done") return "kept";
  if ((await removeDraft(id)) === 409) return "kept";
}

export async function endShare({ reportId, shareId }: { reportId: string; shareId: string }) {
  return send(
    api.reports[":id"].share[":shareId"].$delete({
      param: { id: reportId, shareId },
    }),
  );
}

export async function getReport(id: string) {
  return request(api.reports[":id"].$get({ param: { id } }));
}

export async function getReports(profileId: string, cursor?: string) {
  return request(api.reports.$get({ query: { profileId, cursor } }));
}

export async function getReportSiblings(profileId: string) {
  return request(api.reports.siblings.$get({ query: { profileId } }));
}

export async function getSharedReport(token: string) {
  return request(api.share[":token"].$get({ param: { token } }));
}

export async function getShares(reportId: string) {
  return request(api.reports[":id"].share.$get({ param: { id: reportId } }));
}

export async function linkReports({
  reportId,
  otherId,
  kind,
}: {
  reportId: string;
  otherId: LinkInput["reportId"];
  kind: LinkInput["kind"];
}) {
  return request(
    api.reports[":id"].links.$post({
      param: { id: reportId },
      json: { reportId: otherId, kind },
    }),
  );
}

export async function updateLink({
  reportId,
  linkId,
  state,
}: UpdateLinkInput & {
  reportId: string;
  linkId: string;
}) {
  return request(
    api.reports[":id"].links[":linkId"].$patch({
      param: { id: reportId, linkId },
      json: { state },
    }),
  );
}

export async function markReportUploaded(
  id: string,
  profileId: string | undefined,
  stopped: ReadonlySet<string>,
) {
  const replaces = stopped.size ? [...stopped].slice(-20).join(",") : undefined;
  return request(
    api.reports[":id"].uploaded.$post({ param: { id }, query: { profileId, replaces } }),
  );
}

export async function retryReport(id: string) {
  return request(api.reports[":id"].retry.$post({ param: { id } }));
}

export async function translateReport(id: string) {
  return request(api.reports[":id"].translation.$post({ param: { id } }));
}

export async function updateReportNote({ reportId, note }: ReportNoteInput & { reportId: string }) {
  return request(api.reports[":id"].note.$put({ param: { id: reportId }, json: { note } }));
}

export async function updateReportTitle({
  reportId,
  title,
}: ReportTitleInput & { reportId: string }) {
  return request(api.reports[":id"].title.$put({ param: { id: reportId }, json: { title } }));
}

/**
 * PUTs one file to a signed storage URL and reports progress from 0 to 1.
 *
 * @remarks
 * Uses XMLHttpRequest because `fetch` has no upload progress event in Safari or Firefox.
 */
export function uploadFile(
  url: string,
  file: File,
  mime: string,
  signal: AbortSignal,
  errors: Messages["reports"]["upload"]["errors"],
  onProgress: (fraction: number) => void,
) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    signal.addEventListener("abort", () => xhr.abort());
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", mime);
    xhr.upload.onprogress = (event) => {
      if (!signal.aborted && event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () =>
      xhr.status < 300 ? resolve() : reject(new Error(errors.notUploaded(file.name)));
    xhr.onerror = () => reject(new Error(errors.offline(file.name)));
    xhr.onabort = () => reject(signal.reason);
    xhr.send(file);
  });
}
