import { afterEach, expect, test, vi } from "vitest";
import {
  cleanQuestion,
  createReportSchema,
  deleteMeSchema,
  episodeFieldsSchema,
  giveConsentsSchema,
  guardianMessage,
  healthResponseSchema,
  isMinor,
  permissionMessage,
  profileInputSchema,
  profileUpdateSchema,
  reportFilesSchema,
  reportNoteSchema,
  reportTitleSchema,
  roundedTrendChange,
  updateMeSchema,
} from "./index";

test("trend changes keep at least two decimal places and respect higher precision", () => {
  expect(roundedTrendChange(0.002, 2)).toEqual({ digits: 2, absolute: 0 });
  expect(roundedTrendChange(-0.126, 0)).toEqual({ digits: 2, absolute: -0.13 });
  expect(roundedTrendChange(0.002, 3)).toEqual({ digits: 3, absolute: 0.002 });
});

test("healthResponseSchema accepts ok with an ISO time and rejects anything else", () => {
  expect(
    healthResponseSchema.safeParse({ status: "ok", time: new Date().toISOString() }).success,
  ).toBe(true);
  expect(
    healthResponseSchema.safeParse({ status: "down", time: new Date().toISOString() }).success,
  ).toBe(false);
  expect(healthResponseSchema.safeParse({ status: "ok", time: "yesterday" }).success).toBe(false);
});

const validProfile = {
  name: "Asha",
  relation: "parent",
  dateOfBirth: "1960-02-29",
  sex: "female",
  ancestry: "south_asian",
  permissionConfirmed: true,
};

afterEach(() => {
  vi.useRealTimers();
});

test("profileInputSchema accepts a complete profile and trims the name", () => {
  expect(profileInputSchema.parse({ ...validProfile, name: "  Asha " }).name).toBe("Asha");
});

test("a family profile without the permission tick is refused, the self profile needs no tick", () => {
  const issues = (input: object) =>
    profileInputSchema.safeParse(input).error?.issues.map((issue) => issue.message) ?? [];
  expect(issues({ ...validProfile, permissionConfirmed: undefined })).toEqual([permissionMessage]);
  expect(issues({ ...validProfile, permissionConfirmed: false })).toEqual([permissionMessage]);
  expect(issues({ ...validProfile, relation: "self", permissionConfirmed: undefined })).toEqual([]);
});

test("isMinor is true until the day of the 18th birthday", () => {
  const today = new Date("2026-10-13T06:00:00Z");
  expect(isMinor("2008-10-14", today)).toBe(true);
  expect(isMinor("2008-10-13", today)).toBe(false);
  expect(isMinor("2020-01-01", today)).toBe(true);
  expect(isMinor("1960-02-29", today)).toBe(false);
  expect(isMinor("2008-02-29", new Date("2026-02-28T06:00:00Z"))).toBe(true);
  expect(isMinor("2008-02-29", new Date("2026-03-01T06:00:00Z"))).toBe(false);
});

test("a family profile under 18 needs the guardian tick, one aged 18 does not", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-13T06:00:00Z"));
  const child = { ...validProfile, relation: "child", dateOfBirth: "2008-10-14" };
  expect(profileInputSchema.safeParse(child).error?.issues).toEqual([
    expect.objectContaining({ path: ["guardianConfirmed"], message: guardianMessage }),
  ]);
  expect(profileInputSchema.safeParse({ ...child, guardianConfirmed: true }).success).toBe(true);
  expect(profileInputSchema.safeParse({ ...child, dateOfBirth: "2008-10-13" }).success).toBe(true);
});

test("profileInputSchema rejects an unknown relation, a non ISO date and a future date", () => {
  expect(profileInputSchema.safeParse({ ...validProfile, relation: "cousin" }).success).toBe(false);
  expect(profileInputSchema.safeParse({ ...validProfile, dateOfBirth: "29/02/1960" }).success).toBe(
    false,
  );
  expect(profileInputSchema.safeParse({ ...validProfile, dateOfBirth: "2999-01-01" }).success).toBe(
    false,
  );
});

test("profileInputSchema accepts 1 January 1900 and names it as the earliest date of birth", () => {
  const parseBirthDate = (dateOfBirth: string) =>
    profileInputSchema.safeParse({ ...validProfile, dateOfBirth });

  expect(parseBirthDate("1900-01-01").success).toBe(true);
  expect(parseBirthDate("1899-12-31").error?.issues).toEqual([
    expect.objectContaining({
      path: ["dateOfBirth"],
      message: "Enter a date on or after 1 January 1900",
    }),
  ]);
});

const mb = 1024 * 1024;
const pdf = { name: "report.pdf", mime: "application/pdf", size: 3 * mb };
const photo = { name: "page.jpg", mime: "image/jpeg", size: 2 * mb };
const messages = (files: object[]) =>
  reportFilesSchema.safeParse(files).error?.issues.map((issue) => issue.message) ?? [];

test("reportFilesSchema accepts up to 20 PDFs and photos in any mix", () => {
  expect(messages([pdf])).toEqual([]);
  expect(messages([...Array(10).fill(pdf), ...Array(10).fill(photo)])).toEqual([]);
  expect(
    messages([pdf, { ...photo, mime: "image/png" }, { ...photo, mime: "image/webp" }]),
  ).toEqual([]);
});

test("reportFilesSchema refuses HEIC photos", () => {
  expect(messages([{ ...photo, name: "photo.heic", mime: "image/heic" }])).toEqual([
    "Upload a PDF or photos in JPEG, PNG or WebP",
  ]);
});

test("reportFilesSchema refuses 21 files, a 30 MB file, 101 MB in total and a wrong type", () => {
  expect(messages(Array(21).fill(photo))).toEqual(["Upload up to 20 files"]);
  expect(messages([{ ...photo, size: 30 * mb }])).toEqual(["page.jpg is larger than 25 MB"]);
  expect(messages([...Array(4).fill({ ...pdf, size: 25 * mb }), { ...photo, size: mb }])).toEqual([
    "These files are larger than 100 MB together",
  ]);
  expect(messages([{ ...photo, mime: "image/gif" }])).toEqual([
    "Upload a PDF or photos in JPEG, PNG or WebP",
  ]);
  expect(messages([])).toEqual(["Add a PDF or photos of your report"]);
});

test("a question of only zero-width characters and spaces cleans to an empty string", () => {
  expect(cleanQuestion(" \u200B\u200C\u200D\u2060\uFEFF \n")).toBe("");
  expect(cleanQuestion("  Which\u200B reports?  ")).toBe("Which reports?");
});

test("a profile update accepts no fields or a child without consent ticks", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-13T00:00:00Z"));
  const child = { relation: "child", dateOfBirth: "2020-04-01" };
  expect(profileUpdateSchema.parse({})).toEqual({});
  expect(profileUpdateSchema.parse(child)).toEqual(child);
});

test("a profile update keeps the profile choices and requires boolean consent ticks", () => {
  const profile = { ...validProfile, guardianConfirmed: false };
  expect(profileUpdateSchema.parse(profile)).toEqual(profile);
  expect(profileUpdateSchema.safeParse({ permissionConfirmed: "yes" }).success).toBe(false);
  expect(profileUpdateSchema.safeParse({ guardianConfirmed: "yes" }).success).toBe(false);
});

test.each([
  ["relation", "other", "cousin", "Choose a relation"],
  ["sex", "other", "unspecified", "Choose a sex"],
  ["ancestry", "unknown", "other", "Choose an ancestry"],
])("a profile update refuses an unknown %s", (field, accepted, refused, message) => {
  expect(profileUpdateSchema.parse({ [field]: accepted })).toEqual({ [field]: accepted });
  const result = profileUpdateSchema.safeParse({ [field]: refused });
  expect(result.error?.issues[0]?.message).toBe(message);
});

test("a profile update accepts ISO birth dates from 1 January 1900 through tomorrow in UTC", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-13T00:00:00Z"));
  const parseDate = (dateOfBirth: string) => profileUpdateSchema.safeParse({ dateOfBirth });
  const message = (date: string) => parseDate(date).error?.issues[0]?.message;

  expect(message("13/10/2026")).toBe("Enter a date of birth");
  expect(message("1899-12-31")).toBe("Enter a date on or after 1 January 1900");
  expect(parseDate("1900-01-01").success).toBe(true);
  expect(parseDate("2026-10-14").success).toBe(true);
  expect(message("2026-10-15")).toBe("Date of birth is in the future");
});

test.each([
  { subject: "A profile update", schema: profileUpdateSchema, fields: {} },
  { subject: "An account update", schema: updateMeSchema, fields: {} },
  { subject: "An episode", schema: episodeFieldsSchema, fields: { note: "" } },
])("$subject accepts names of 1 to 80 characters after trimming", ({ schema, fields }) => {
  const parseName = (name: string) => schema.safeParse({ ...fields, name });
  const longest = "A".repeat(80);

  expect(parseName(" A ").data?.name).toBe("A");
  expect(parseName("  ").error?.issues[0]?.message).toBe("Enter a name");
  expect(parseName(` ${longest} `).data?.name).toBe(longest);
  expect(parseName(longest + "A").error?.issues[0]?.message).toBe(
    "Enter a name of 80 characters or fewer",
  );
});

test("an account update requires the name and keeps only that profile field", () => {
  expect(updateMeSchema.safeParse({}).success).toBe(false);
  expect(updateMeSchema.parse(validProfile)).toEqual({ name: validProfile.name });
});

const profileId = "12345678-1234-4123-8123-123456789abc";
const report = { profileId, files: [pdf] };

test("a new report requires a profile UUID and a list of files", () => {
  expect(createReportSchema.parse(report)).toEqual(report);
  expect(createReportSchema.safeParse({ files: [pdf] }).success).toBe(false);
  expect(createReportSchema.safeParse({ profileId }).success).toBe(false);
  const invalid = { ...report, profileId: profileId.slice(1) };
  expect(createReportSchema.safeParse(invalid).success).toBe(false);
});

test.each(["name", "mime", "size"])("a new report requires a %s for each file", (field) => {
  const input = { profileId, files: [{ ...pdf, [field]: undefined }] };
  const result = createReportSchema.safeParse(input);
  expect(result.success).toBe(false);
  if (field === "mime") {
    expect(result.error?.issues[0]?.message).toBe("Upload a PDF or photos in JPEG, PNG or WebP");
  }
});

const parseFiles = (files: object[]) => createReportSchema.safeParse({ profileId, files });

test("a new report accepts file names of 1 to 255 characters", () => {
  const parseName = (name: string) => parseFiles([{ ...pdf, name }]);
  expect(parseName("").success).toBe(false);
  expect(parseName("a").success).toBe(true);
  expect(parseName("a".repeat(255)).success).toBe(true);
  expect(parseName("a".repeat(256)).success).toBe(false);
});

test("a new report accepts 1 to 20 files in the supported formats", () => {
  const files = [pdf, photo, { ...photo, mime: "image/png" }, { ...photo, mime: "image/webp" }];
  expect(parseFiles(files).success).toBe(true);
  expect(parseFiles([{ ...photo, mime: "image/heic" }]).error?.issues[0]?.message).toBe(
    "Upload a PDF or photos in JPEG, PNG or WebP",
  );
  expect(parseFiles([]).error?.issues[0]?.message).toBe("Add a PDF or photos of your report");
  expect(parseFiles([pdf]).success).toBe(true);
  expect(parseFiles(Array(20).fill(pdf)).success).toBe(true);
  expect(parseFiles(Array(21).fill(pdf)).error?.issues[0]?.message).toBe("Upload up to 20 files");
});

test("each new report file requires a whole number of bytes from 1 through 25 MB", () => {
  const parseSize = (size: number) => parseFiles([{ ...pdf, size }]);
  expect(parseSize(0).success).toBe(false);
  expect(parseSize(1).success).toBe(true);
  expect(parseSize(1.5).success).toBe(false);
  expect(parseSize(25 * mb).success).toBe(true);
  expect(parseSize(25 * mb + 1).error?.issues[0]?.message).toBe("report.pdf is larger than 25 MB");
});

test("a new report accepts 100 MB in total and refuses one more byte", () => {
  const files = Array(4).fill({ ...pdf, size: 25 * mb });
  expect(parseFiles(files).success).toBe(true);
  expect(parseFiles([...files, { ...photo, size: 1 }]).error?.issues[0]?.message).toBe(
    "These files are larger than 100 MB together",
  );
});

test("a report note is required and accepts up to 1,000 characters after trimming", () => {
  const note = "N".repeat(1000);
  expect(reportNoteSchema.safeParse({}).success).toBe(false);
  expect(reportNoteSchema.parse({ note: "  " }).note).toBe("");
  expect(reportNoteSchema.parse({ note: ` ${note} ` }).note).toBe(note);
  const result = reportNoteSchema.safeParse({ note: note + "N" });
  expect(result.error?.issues[0]?.message).toBe("Write 1,000 characters or fewer");
});

test("a report title is required and accepts up to 60 characters after trimming", () => {
  const title = "T".repeat(60);
  expect(reportTitleSchema.safeParse({}).success).toBe(false);
  expect(reportTitleSchema.parse({ title: "  " }).title).toBe("");
  expect(reportTitleSchema.parse({ title: ` ${title} ` }).title).toBe(title);
  const result = reportTitleSchema.safeParse({ title: title + "T" });
  expect(result.error?.issues[0]?.message).toBe("Write 60 characters or fewer");
});

test("an episode requires both a name and a note", () => {
  expect(episodeFieldsSchema.safeParse({ note: "" }).success).toBe(false);
  expect(episodeFieldsSchema.safeParse({ name: "Visit" }).success).toBe(false);
});

test("an episode note accepts up to 200 characters after trimming", () => {
  const parseNote = (note: string) => episodeFieldsSchema.safeParse({ name: "Visit", note });
  const note = "N".repeat(200);
  expect(parseNote("  ").data?.note).toBe("");
  expect(parseNote(` ${note} `).data?.note).toBe(note);
  expect(parseNote(note + "N").error?.issues[0]?.message).toBe("Write 200 characters or fewer");
});

test("account deletion requires the exact confirmation DELETE", () => {
  expect(deleteMeSchema.parse({ confirm: "DELETE" })).toEqual({ confirm: "DELETE" });
  for (const input of [{}, { confirm: "delete" }, { confirm: "DELETE " }]) {
    expect(deleteMeSchema.safeParse(input).error?.issues[0]?.message).toBe(
      'Type "DELETE" to confirm',
    );
  }
});

test("consent requires one to three entries of known kinds", () => {
  const kinds = ["terms", "health_data", "assistant_review"];
  expect(giveConsentsSchema.safeParse({}).success).toBe(false);
  const empty = giveConsentsSchema.safeParse({ kinds: [] });
  expect(empty.error?.issues[0]?.message).toBe("Choose at least one consent");
  expect(giveConsentsSchema.safeParse({ kinds: ["terms"] }).success).toBe(true);
  expect(giveConsentsSchema.parse({ kinds })).toEqual({ kinds });
  expect(giveConsentsSchema.safeParse({ kinds: [...kinds, "terms"] }).success).toBe(false);
  expect(giveConsentsSchema.safeParse({ kinds: ["marketing"] }).success).toBe(false);
});
