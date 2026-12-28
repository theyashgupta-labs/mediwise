-- Read-only. The first query counts done reports by lab page layout and stored value links.
-- The second query counts done reports with a kept file that has no page classes.
SELECT count(*) AS candidate_reports,
       count(*) FILTER (WHERE multiple_lab_pages) AS with_multiple_lab_pages_in_one_file,
       count(*) FILTER (WHERE uncited_file) AS with_uncited_lab_file
FROM (
  SELECT r.id,
         bool_or(cardinality(array_positions(f.page_classes, 'lab_panel')) > 1) AS multiple_lab_pages,
         bool_or(NOT (f.id = ANY (m.cited_files))) AS uncited_file
  FROM reports r
  JOIN report_files f ON f.report_id = r.id
  CROSS JOIN LATERAL (
    SELECT coalesce(array_agg(DISTINCT rm.report_file_id)
                      FILTER (WHERE rm.report_file_id IS NOT NULL), '{}'::uuid[]) AS cited_files,
           count(rm.note) > 0 AS has_note
    FROM report_markers rm
    WHERE rm.report_id = r.id
  ) m
  WHERE r.status = 'done'
    AND r.verdict IS NOT NULL
    AND r.verdict !~ 'We could not check ([0-9]+ (study )?pages?|any marker on this report against a calibrated range)\.'
    AND f.skip_reason IS NULL
    AND 'lab_panel' = ANY (f.page_classes)
    AND NOT EXISTS (
      SELECT 1 FROM report_files other
      WHERE other.report_id = r.id
        AND ((other.skip_reason = 'identity' AND other.page_classes IS NULL)
          OR (other.skip_reason IS NULL AND other.page_classes && ARRAY['other', 'raw_image']))
    )
  GROUP BY r.id
  HAVING NOT bool_or(
    cardinality(m.cited_files) > 0
    AND NOT (f.id = ANY (m.cited_files))
    AND NOT m.has_note
    AND NOT EXISTS (
      SELECT 1 FROM studies s WHERE s.report_id = r.id AND s.report_file_id = f.id
    )
  )
) candidates
WHERE multiple_lab_pages OR uncited_file;

SELECT count(*) AS done_reports_with_unclassified_files
FROM reports r
WHERE r.status = 'done'
  AND EXISTS (
    SELECT 1 FROM report_files f
    WHERE f.report_id = r.id AND f.skip_reason IS NULL AND f.page_classes IS NULL
  );
