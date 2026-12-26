import { getT } from "@/common/hooks/use-locale";

function isProblem(value: unknown): value is { title: string; detail?: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "title" in value &&
    typeof value.title === "string" &&
    (!("detail" in value) || value.detail === undefined || typeof value.detail === "string")
  );
}

export class ProblemError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Builds an Error from a failed API response, with the problem title and detail as its message.
 *
 * @remarks
 * A 500, or a 5xx without a problem body, gets one plain message, because it tells the user nothing they can act on.
 * Other 5xx problems, such as the 503 for paused uploads, carry a message the API wrote for the user.
 */
export async function problemError(res: { status: number; json(): Promise<unknown> }) {
  const body = await res.json().catch(() => undefined);
  const valid = isProblem(body);
  if (res.status >= 500 && (res.status === 500 || !valid)) {
    return new ProblemError(getT().common.requestFailed, res.status);
  }
  if (!valid) return new ProblemError(getT().common.httpError(res.status), res.status);
  const { title, detail } = body;
  const separator = title.endsWith("।") ? " " : ". ";
  return new ProblemError([title, detail].filter(Boolean).join(separator), res.status);
}
