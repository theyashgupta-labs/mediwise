import { db } from "./client.js";

export async function listRawCountUnits(client: Pick<typeof db, "execute"> = db) {
  const query = String.raw`SELECT id, report_id AS "reportId", unit
FROM public.report_markers
WHERE (marker_key IN ('wbc_count', 'rbc_count', 'platelet_count')
  OR marker_key ~ '^(neutrophils|lymphocytes|monocytes|eosinophils|basophils)_(abs|pct)$')
  AND regexp_replace(lower(unit), '[[:space:]]+', '', 'g')
    ~ ('^([a-z0-9×^³⁶*]*/cu[.]mm|[x×]10(\^[0-9]+|³|⁶|⁹|¹²)(/[a-zµμ.]+)?'
      || '|(10(\^[0-9]+|³|⁶)|k|m|million|lakh)/cumm|x10\^3/mm3)$')
ORDER BY id`;
  return client.execute<{ id: string; reportId: string; unit: string }>(query);
}

if (import.meta.main) {
  try {
    process.stdout.write(JSON.stringify(await listRawCountUnits()) + "\n");
  } finally {
    await db.$client.end();
  }
}
