SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
LOCK TABLE public.jobs IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.read_usage_numbers(usage jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(jsonb_object_agg(step.key, jsonb_strip_nulls(jsonb_build_object(
    'model', step.value->'model',
    'inputTokens', step.value->'inputTokens',
    'cachedInputTokens', step.value->'cachedInputTokens',
    'cacheWriteTokens', step.value->'cacheWriteTokens',
    'outputTokens', step.value->'outputTokens',
    'longInputTokens', step.value->'longInputTokens',
    'longCachedInputTokens', step.value->'longCachedInputTokens',
    'longCacheWriteTokens', step.value->'longCacheWriteTokens',
    'longOutputTokens', step.value->'longOutputTokens',
    'unrecordedCalls', step.value->'unrecordedCalls',
    'unrecordedInputTokens', step.value->'unrecordedInputTokens',
    'unrecordedOutputTokens', step.value->'unrecordedOutputTokens'
  ))), '{}'::jsonb)
  FROM jsonb_each(usage) AS step;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.keep_read_usage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND jsonb_typeof(OLD.usage) = 'object' THEN
    IF public.read_usage_numbers(OLD.usage) = public.read_usage_numbers(NEW.usage) THEN
      RETURN NEW;
    END IF;
  END IF;

  INSERT INTO public.read_usage AS kept (id, report_id, usage, created_at)
  VALUES (NEW.id, NEW.payload->>'reportId', public.read_usage_numbers(NEW.usage), NEW.created_at)
  ON CONFLICT (id) DO UPDATE SET usage =
    EXCLUDED.usage || jsonb_strip_nulls(jsonb_build_object('translate', kept.usage->'translate'));
  RETURN NEW;
END;
$$;
--> statement-breakpoint
UPDATE public.read_usage r
SET usage = r.usage || public.read_usage_numbers(j.usage - 'translate')
FROM public.jobs j
WHERE j.id = r.id
  AND j.kind = 'process_report'
  AND jsonb_typeof(j.usage) = 'object'
  AND r.usage IS DISTINCT FROM (r.usage || public.read_usage_numbers(j.usage - 'translate'));
