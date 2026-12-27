import { z } from "zod";
import { uuidSchema } from "../../common/validate.js";

export const listReportsQuerySchema = z.object({
  profileId: z.uuid(),
  cursor: z.iso
    .datetime()
    .max(27)
    .refine((cursor) => !cursor.startsWith("0000"))
    .optional(),
});

export const siblingsQuerySchema = listReportsQuerySchema.pick({ profileId: true });

export const markerParamsSchema = z.object({
  id: uuidSchema,
  markerKey: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
});
