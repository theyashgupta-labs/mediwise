import { episodeFieldsSchema } from "@mediwise/shared";
import { z } from "zod";
import { uuidSchema } from "../../common/validate.js";

export const createEpisodeSchema = episodeFieldsSchema.partial({ note: true }).extend({
  reportIds: z.array(uuidSchema).min(1, "Select a report").max(100),
});

/** A null end date reopens the episode and an empty note clears it. */
export const updateEpisodeSchema = episodeFieldsSchema
  .extend({ endedOn: z.iso.date("Enter a date").nullable() })
  .partial();

/** Null detaches the report. */
export const reportEpisodeSchema = z.object({ episodeId: uuidSchema.nullable() });
