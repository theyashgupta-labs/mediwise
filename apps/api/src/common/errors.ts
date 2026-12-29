import type { ContentfulStatusCode } from "hono/utils/http-status";
import { monthLimitMessage, type ProblemText } from "./problem-copy.js";

export class ClaimLostError extends Error {
  constructor(readonly reportStatus?: "done" | "missing") {
    super("The worker lost its job claim.");
    this.name = "ClaimLostError";
  }
}

export class ToolRefusalError extends Error {
  constructor(toolName: string) {
    super(`Claude declined the ${toolName} call`);
    this.name = "ToolRefusalError";
  }
}

export class ReadStoppedError extends Error {
  constructor(reason: "daily_limit" | "month_limit" | "refusal" | "max_tokens") {
    const message: ProblemText =
      reason === "daily_limit"
        ? "You reached your limit for reading reports today. After the limit resets, upload the report again."
        : reason === "month_limit"
          ? monthLimitMessage
          : "We could not read this report. Upload clearer photos or a smaller PDF.";
    super(message);
    this.name = "ReadStoppedError";
  }
}

/** Services cannot import Hono, so handleError translates these failures into HTTP problems. */
export class AppError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    message: ProblemText,
    readonly extensions?: Record<string, string>,
  ) {
    super(message);
  }
}
