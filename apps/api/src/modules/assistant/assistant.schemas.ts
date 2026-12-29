import { cleanQuestion } from "@mediwise/shared";
import { z } from "zod";
import { uuidSchema } from "../../common/validate.js";

export const askQuestionSchema = z.object({
  question: z
    .string()
    .transform(cleanQuestion)
    .pipe(
      z
        .string()
        .min(1, "Write a question")
        .max(500, "Write 500 characters or fewer")
        .refine(
          (text) => !text.includes("\u0000"),
          "Remove the hidden characters from the question",
        ),
    ),
  questionId: uuidSchema.optional(),
  reportId: uuidSchema.optional(),
});
export type AskQuestionInput = z.infer<typeof askQuestionSchema>;
