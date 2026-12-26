import { reportLinkKinds } from "@mediwise/shared";
import { z } from "zod";
import { uuidSchema } from "../../common/validate.js";

export const linkParamsSchema = z.object({ id: uuidSchema, linkId: uuidSchema });

export const createLinkSchema = z.object({
  reportId: z.uuid("Select a report").toLowerCase(),
  kind: z.enum(reportLinkKinds),
});

export const linkStateSchema = z.object({ state: z.enum(["confirmed", "dismissed"]) });
