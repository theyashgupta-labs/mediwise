import { z } from "zod";
import { uuidSchema } from "../../common/validate.js";

export const trendsQuerySchema = z.object({ profileId: uuidSchema });

export const trendParamsSchema = z.object({
  markerKey: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
});

export const compareQuerySchema = z
  .object({ a: uuidSchema.optional(), b: uuidSchema.optional(), profileId: uuidSchema.optional() })
  .refine(({ b, profileId }) => b !== undefined || profileId !== undefined, {
    message: "Enter the report ID (b) or the profile ID (profileId)",
  });

export const earlierQuerySchema = z.object({ reportId: uuidSchema });

export type CompareQuery = z.infer<typeof compareQuerySchema>;
