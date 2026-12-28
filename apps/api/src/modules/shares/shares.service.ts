import type { TextLocale } from "@mediwise/engine";
import { createHash, randomBytes } from "node:crypto";
import { AppError } from "../../common/errors.js";
import { dayMs } from "../../config/constants.js";
import { findSignInEmail } from "../../lib/supabase-users.js";
import { getOwnedProfile, limitProfileName } from "../profiles/index.js";
import { ageOn, getReport, getReportDetail } from "../reports/index.js";
import * as repo from "./shares.repo.js";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Show 32 random bytes as base64url once to keep links unguessable and URL-safe without storing credentials. */
export async function createShare(userId: string, reportId: string, days: number) {
  const report = await getReport(userId, reportId);
  if (report.status !== "done") {
    throw new AppError(409, "You can share a report only after MediWise reads it");
  }
  const token = randomBytes(32).toString("base64url");
  const share = await repo.insertShare({
    reportId,
    ownerUserId: userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + days * dayMs),
  });
  return { ...share, token };
}

export async function listShares(userId: string, reportId: string) {
  await getReport(userId, reportId);
  return repo.listOpenShares(userId, reportId);
}

export async function endShare(userId: string, reportId: string, shareId: string) {
  if (!(await repo.endShare(userId, reportId, shareId))) {
    throw new AppError(404, "We could not find this link");
  }
}

async function sharedFirstName(ownerUserId: string, profile: { name: string; isSelf: boolean }) {
  if (profile.isSelf) {
    const email = await findSignInEmail(ownerUserId);
    if (!email || profile.name.includes("@")) return "";
    const prefix = email.split("@")[0] ?? "";
    if (profile.name === prefix || profile.name === limitProfileName(prefix)) return "";
  }
  return profile.name.trim().split(/\s+/)[0] ?? "";
}

/** Limit identity to first name and age and replace filenames that could identify patients. */
export async function getSharedExport(token: string, locale: TextLocale = "en") {
  const share = /^[A-Za-z0-9_-]{43}$/.test(token)
    ? await repo.findOpenShare(hashToken(token))
    : undefined;
  if (!share) throw new AppError(404, "This link has ended");
  const report = await getReportDetail(share.ownerUserId, share.reportId, locale, { alone: true });
  const profile = await getOwnedProfile(share.ownerUserId, report.profileId);
  const firstName = await sharedFirstName(share.ownerUserId, profile);
  await repo.insertShareOpen(share.id);
  const { header } = report;
  return {
    expiresAt: share.expiresAt,
    person: {
      firstName,
      age:
        profile.dateOfBirth && !profile.dateOfBirthApproximate
          ? ageOn(profile.dateOfBirth, new Date().toISOString().slice(0, 10))
          : null,
    },
    report: {
      ...(report.unchecked && { unchecked: true as const }),
      ...(report.uncheckedCause && { uncheckedCause: report.uncheckedCause }),
      header: {
        title: header.title,
        labName: header.labName,
        collectedAt: header.collectedAt,
        reportedAt: header.reportedAt,
        markerCount: header.markerCount,
      },
      labs: report.labs,
      note: report.note,
      moveFirst: report.moveFirst,
      patterns: report.patterns,
      findings: report.findings,
      settled: report.settled,
      doctorQuestions: report.doctorQuestions,
      categories: report.categories,
      derived: report.derived,
      unmapped: report.unmapped,
      studies: report.studies.map((study) => ({ ...study, fileName: null, filmName: null })),
      files: { images: report.files.images.map((_name, index) => `Image ${index + 1}`) },
    },
  };
}
