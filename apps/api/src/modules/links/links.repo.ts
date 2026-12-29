import { isCountMarker, isWhiteCell, markers } from "@mediwise/engine";
import type { ReportLinkKind } from "@mediwise/shared";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { lockActiveAccount, type Tx } from "../../db/deleted-accounts.js";
import { visitDate } from "../../db/fragments.js";
import { profiles, reportLinks, reportMarkers, reports } from "../../db/schema.js";
import { cipherForReport } from "../../db/user-keys.js";

const linkColumns = {
  id: reportLinks.id,
  earlierReportId: reportLinks.earlierReportId,
  laterReportId: reportLinks.laterReportId,
  kind: reportLinks.kind,
  createdBy: reportLinks.createdBy,
  state: reportLinks.state,
};

export async function findOwnedReport(ownerUserId: string, id: string) {
  const [row] = await db
    .select({
      id: reports.id,
      profileId: reports.profileId,
      status: reports.status,
      date: visitDate,
      createdAt: reports.createdAt,
    })
    .from(reports)
    .innerJoin(profiles, eq(profiles.id, reports.profileId))
    .where(and(eq(reports.id, id), eq(profiles.ownerUserId, ownerUserId)));
  return row;
}

export async function listNearReports(
  profileId: string,
  reportId: string,
  date: string,
  days: number,
) {
  return db
    .select({ id: reports.id, date: visitDate, createdAt: reports.createdAt })
    .from(reports)
    .where(
      and(
        eq(reports.profileId, profileId),
        eq(reports.status, "done"),
        ne(reports.id, reportId),
        sql`abs(${visitDate}::date - ${date}::date) <= ${days}`,
      ),
    )
    .orderBy(visitDate, reports.id);
}

const countKeys = markers
  .map(({ key }) => key)
  .filter((key) => isCountMarker(key) || isWhiteCell(key));
const uncheckedNumber = sql<boolean>`exists (
  select 1 from ${reportMarkers} m
  where m.report_id = ${reports}.${sql.identifier("id")}
    and ${inArray(sql`m.marker_key`, countKeys)}
    and m.value is not null and m.status is null
)`;

export async function listReportsAfter(
  profileId: string,
  reportId: string,
  date: string,
  days: number,
) {
  return db
    .select({ id: reports.id })
    .from(reports)
    .where(
      and(
        eq(reports.profileId, profileId),
        eq(reports.status, "done"),
        ne(reports.id, reportId),
        sql`${visitDate}::date >= ${date}::date`,
        or(sql`${visitDate}::date - ${date}::date <= ${days}`, uncheckedNumber),
      ),
    )
    .orderBy(visitDate, reports.id);
}

export async function listDatedReports(profileId: string) {
  return db
    .select({ id: reports.id, date: visitDate, uncheckedNumber })
    .from(reports)
    .where(and(eq(reports.profileId, profileId), eq(reports.status, "done")))
    .orderBy(visitDate, reports.id);
}

export async function listVisitDates(profileId: string) {
  const rows = await db
    .selectDistinct({ date: visitDate })
    .from(reports)
    .where(and(eq(reports.profileId, profileId), eq(reports.status, "done")))
    .orderBy(visitDate);
  return rows.map(({ date }) => date);
}

/** Writes the links the detector found as confirmed, so the user only acts to undo one. */
export async function insertDetectedLinks(
  ownerUserId: string,
  rows: { earlierReportId: string; laterReportId: string; kind: ReportLinkKind }[],
) {
  if (rows.length === 0) return;
  await db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    await tx
      .insert(reportLinks)
      .values(
        rows.map((row) => ({
          ...row,
          createdBy: "detector" as const,
          state: "confirmed" as const,
        })),
      )
      .onConflictDoNothing();
  });
}

export async function deleteDetectedLinks(tx: Tx, reportId: string) {
  await tx
    .delete(reportLinks)
    .where(
      and(
        eq(reportLinks.createdBy, "detector"),
        eq(reportLinks.state, "confirmed"),
        or(eq(reportLinks.earlierReportId, reportId), eq(reportLinks.laterReportId, reportId)),
      ),
    );
}

/** Writes a link the user made, and turns a proposed or dismissed row of the same pair into a confirmed one. */
export async function upsertUserLink(
  ownerUserId: string,
  row: {
    earlierReportId: string;
    laterReportId: string;
    kind: ReportLinkKind;
  },
) {
  return db.transaction(async (tx) => {
    await lockActiveAccount(tx, ownerUserId);
    const [link] = await tx
      .insert(reportLinks)
      .values({ ...row, createdBy: "user", state: "confirmed" })
      .onConflictDoUpdate({
        target: [reportLinks.earlierReportId, reportLinks.laterReportId],
        set: { kind: row.kind, createdBy: "user", state: "confirmed" },
      })
      .returning(linkColumns);
    if (!link) throw new Error("upsert into report_links returned no row");
    return link;
  });
}

export async function updateLinkState(
  reportId: string,
  id: string,
  state: "confirmed" | "dismissed",
) {
  const [link] = await db
    .update(reportLinks)
    .set({ state })
    .where(
      and(
        eq(reportLinks.id, id),
        or(eq(reportLinks.earlierReportId, reportId), eq(reportLinks.laterReportId, reportId)),
      ),
    )
    .returning(linkColumns);
  return link;
}

async function loadLinkedReports(reportId: string) {
  const links = await db
    .select(linkColumns)
    .from(reportLinks)
    .where(
      and(
        ne(reportLinks.state, "dismissed"),
        or(eq(reportLinks.earlierReportId, reportId), eq(reportLinks.laterReportId, reportId)),
      ),
    );
  const others = links.map((link) =>
    link.earlierReportId === reportId ? link.laterReportId : link.earlierReportId,
  );
  const rows =
    others.length === 0
      ? []
      : await db
          .select({
            id: reports.id,
            labName: reports.labName,
            title: reports.title,
            date: visitDate,
          })
          .from(reports)
          .where(inArray(reports.id, others));
  return { links, others, rows };
}

export async function listLinks(reportId: string, verifiedOwnerId?: string) {
  const [{ links, others, rows }, cipher] = await Promise.all([
    loadLinkedReports(reportId),
    cipherForReport(reportId, verifiedOwnerId),
  ]);
  return links.flatMap((link, index) => {
    const other = rows.find(({ id }) => id === others[index]);
    return other && cipher
      ? [{ ...link, other: { ...other, title: cipher.decrypt(other.title) } }]
      : [];
  });
}

export async function listProfileLinks(profileId: string) {
  return db
    .select({
      earlierReportId: reportLinks.earlierReportId,
      laterReportId: reportLinks.laterReportId,
    })
    .from(reportLinks)
    .innerJoin(reports, eq(reports.id, reportLinks.earlierReportId))
    .where(and(eq(reports.profileId, profileId), ne(reportLinks.state, "dismissed")));
}
