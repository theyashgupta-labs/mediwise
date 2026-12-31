import { toast } from "sonner";
import { getT } from "@/common/hooks/use-locale";
import { AccountChangedError } from "./account-generation";

export function toastError(error: Error) {
  if (!(error instanceof AccountChangedError)) toast.error(error.message);
}

type ProblemResponse = { status: number; json(): Promise<unknown> };

export function isSignInOutage(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "AuthRetryableFetchError"
  );
}

function isProblem(value: unknown): value is { title: string; detail?: string; code?: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "title" in value &&
    typeof value.title === "string" &&
    (!("detail" in value) || value.detail === undefined || typeof value.detail === "string")
  );
}

async function readProblem(res: ProblemResponse) {
  const body = await res.json().catch(() => undefined);
  return isProblem(body) && body.title.trim() ? body : undefined;
}

export async function signInUnavailableDetail(res: ProblemResponse) {
  const body = await readProblem(res);
  if (body?.code === "sign_in_unavailable" && body.detail?.trim()) return body.detail;
}

export class ProblemError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/**
 * Builds an Error from a failed API response, with the problem title and detail as its message.
 *
 * @remarks
 * A 500 or an unusable problem body gives the user no action to take, so both get a plain message.
 * Other 5xx problems, such as the 503 for paused uploads, carry a message the API wrote for the user.
 */
export async function problemError(res: ProblemResponse) {
  const body = await readProblem(res);
  const code = typeof body?.code === "string" ? body.code : undefined;
  if (res.status === 500 || !body) {
    return new ProblemError(getT().common.requestFailed, res.status, code);
  }
  const { title, detail } = body;
  const separator = title.endsWith("।") ? " " : ". ";
  return new ProblemError([title, detail].filter(Boolean).join(separator), res.status, code);
}

export function requestFailed(): never {
  throw new Error(getT().common.requestFailed);
}
