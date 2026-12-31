SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
LOCK TABLE public.jobs IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.read_usage_numbers(usage jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(jsonb_object_agg(step.key, projected.fields), '{}'::jsonb)
  FROM jsonb_each(
    CASE WHEN jsonb_typeof(usage) = 'object' THEN usage ELSE '{}'::jsonb END
  ) AS step
  CROSS JOIN LATERAL (
    SELECT coalesce(jsonb_object_agg(field.name, step.value -> field.name), '{}'::jsonb) AS fields
    FROM (VALUES
      ('model'),
      ('inputTokens'),
      ('cachedInputTokens'),
      ('cacheWriteTokens'),
      ('outputTokens'),
      ('longInputTokens'),
      ('longCachedInputTokens'),
      ('longCacheWriteTokens'),
      ('longOutputTokens'),
      ('unrecordedCalls'),
      ('unrecordedInputTokens'),
      ('unrecordedOutputTokens'),
      ('unrecordedCacheWriteTokens'),
      ('longUnrecordedCacheWriteTokens')
    ) AS field(name)
    WHERE CASE
      WHEN field.name = 'model' THEN
        jsonb_typeof(step.value -> 'model') = 'string'
        AND (step.value ->> 'model') COLLATE "C" ~ '^claude-(opus|sonnet|haiku|fable)-[0-9][0-9-]{0,40}$'
      ELSE jsonb_typeof(step.value -> field.name) = 'number'
    END
  ) AS projected
  WHERE step.key COLLATE "C" IN ('classify', 'extract', 'map', 'narrative', 'findings', 'studies', 'studyScans', 'translate');
$$;
--> statement-breakpoint
WITH patches AS (
  SELECT r.id, jsonb_object_agg(step.key, step.value || patch.fields) AS steps
  FROM public.read_usage r
  JOIN public.jobs j ON j.id = r.id
  CROSS JOIN LATERAL jsonb_each(
    CASE WHEN jsonb_typeof(r.usage) = 'object' THEN r.usage ELSE '{}'::jsonb END
  ) AS step
  CROSS JOIN LATERAL (
    SELECT jsonb_object_agg(field.name, j.usage -> step.key -> field.name) AS fields
    FROM (VALUES ('unrecordedCacheWriteTokens'), ('longUnrecordedCacheWriteTokens')) AS field(name)
    WHERE NOT (step.value ? field.name)
      AND jsonb_typeof(j.usage -> step.key -> field.name) = 'number'
  ) AS patch
  WHERE j.kind = 'process_report'
    AND jsonb_typeof(j.usage) = 'object'
    AND step.key COLLATE "C" IN ('classify', 'extract', 'map', 'narrative', 'findings', 'studies', 'studyScans')
    AND jsonb_typeof(step.value) = 'object'
    AND patch.fields IS NOT NULL
  GROUP BY r.id
)
UPDATE public.read_usage r
SET usage = r.usage || patches.steps
FROM patches
WHERE r.id = patches.id;
