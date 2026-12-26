import { z } from "zod";
import { uuidSchema } from "../../common/validate.js";

export const shareTokenParamsSchema = z.object({ token: z.string() });

export const shareParamsSchema = z.object({ id: uuidSchema, shareId: uuidSchema });

export const createShareSchema = z.object({ days: z.int().min(1).max(30).default(7) });
