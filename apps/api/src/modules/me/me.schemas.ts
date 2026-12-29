import { z } from "zod";
import { uuidSchema } from "../../common/validate.js";

export const exportQuerySchema = z.object({ files: z.literal("1").optional() });

export const questionPackSchema = z.object({ requestId: uuidSchema });
