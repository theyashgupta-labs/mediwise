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
 * A 500 or an unusable problem body gives the user no action to take, so both get a plain message.
 * Other 5xx problems, such as the 503 for paused uploads, carry a message the API wrote for the user.
 */
export async function problemError(res: { status: number; json(): Promise<unknown> }) {
  const body = await res.json().catch(() => undefined);
  const valid = isProblem(body);
  if (res.status === 500 || !valid || !body.title.trim()) {
    return new ProblemError(getT().common.requestFailed, res.status);
  }
  const { title, detail } = body;
  const separator = title.endsWith("।") ? " " : ". ";
  return new ProblemError([title, detail].filter(Boolean).join(separator), res.status);
}

export function requestFailed(): never {
  throw new Error(getT().common.requestFailed);
}
