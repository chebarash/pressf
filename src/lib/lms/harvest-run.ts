import { and, eq, isNull, lt, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { adminMarks } from "@/lib/db/schema";
import type { LmsSession } from "@/lib/lms/client";
import { harvestCatalog, harvestCurriculum, harvestEnrolledCourses, harvestTeacherDetails } from "@/lib/lms/harvest";
import { harvestSemesters } from "@/lib/lms/semesters";
import { activeAccountIds, harvestSession, sessionFor } from "@/lib/lms/store";
import { invalidateHarvest } from "@/server/views/cache";

/**
 * The weekly harvest, run in slices. The host's proxy cuts a request at five
 * minutes and the full walk (paced, so the weak LMS is never hammered) takes
 * longer, so each request works for at most `SLICE_MS`, saves where it got to
 * and answers `{ done: false }`; the caller asks again until `{ done: true }`.
 *
 * The cursor lives in `admin_marks` (kind `harvest`). Its `until` column is a
 * lease: one slice at a time, so a retried or overlapping request never walks
 * the LMS twice at once; a second caller gets `{ busy: true }`. A slice that
 * dies (deploy, crash) leaves the last saved cursor and its lease expires.
 */

/** Work per request: well under the proxy's 5 minutes, leaving room for the LMS calls in flight (20 s timeout). */
export const SLICE_MS = 4 * 60_000;
/** A slice holds the lease this long at most, then a dead slice's run can be picked up. */
const LEASE_MS = 5 * 60_000 + 30_000;
/** A run untouched this long is abandoned; the next request starts afresh. */
const STALE_MS = 24 * 3600_000;

const KIND = "harvest";
const TARGET = "run";

export type HarvestPhase = "catalog" | "accounts" | "teachers" | "semesters" | "faculty" | "done";

export type HarvestTotals = {
  departments: number; programs: number; courses: number; scannedTo: number; lastCourseId: number;
  curricula: number; enrolledCourses: number; teacherDetails: number; semesters: number; calendars: number;
};

export type HarvestRun = {
  phase: HarvestPhase;
  startedAt: string;
  updatedAt: string;
  slices: number;
  /** Catalog walk: next subject id and the last real one seen. */
  nextId: number;
  lastHit: number;
  /** Accounts phase: the saved logins at its start, and how many are done. */
  accounts: string[] | null;
  accountIndex: number;
  /** Teachers phase: how many teachers (in id order) are done. */
  teacherOffset: number;
  totals: HarvestTotals;
  /** The faculty-site import's summary (or its error). */
  newuu?: unknown;
};

export type SliceResult =
  | ({ done: boolean; busy?: false; phase: HarvestPhase; slices: number; startedAt: string; newuu?: unknown } & HarvestTotals)
  | { done: false; busy: true }
  | { error: "no_lms_account" };

export type SliceOptions = {
  /** Begin a new run, dropping an unfinished one's cursor. */
  start?: boolean;
  /** The faculty-site import, run as the last step; its failures must not throw. */
  faculty?: () => Promise<unknown>;
  sliceMs?: number;
  now?: () => number;
  maxId?: number;
  stopGap?: number;
};

const ZERO: HarvestTotals = { departments: 0, programs: 0, courses: 0, scannedTo: 0, lastCourseId: 0, curricula: 0, enrolledCourses: 0, teacherDetails: 0, semesters: 0, calendars: 0 };

const freshRun = (now: number): HarvestRun => ({
  phase: "catalog", startedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), slices: 0,
  nextId: 1, lastHit: 0, accounts: null, accountIndex: 0, teacherOffset: 0, totals: { ...ZERO },
});

const isRun = (v: unknown): v is HarvestRun => !!v && typeof v === "object" && "phase" in v && "totals" in v;

/** Takes the lease (or creates the row); null when another slice holds it. */
async function claim(now: number): Promise<{ run: HarvestRun | null } | null> {
  const at = new Date(now);
  const rows = await db()
    .insert(adminMarks)
    .values({ kind: KIND, target: TARGET, data: {}, until: new Date(now + LEASE_MS), at })
    .onConflictDoUpdate({
      target: [adminMarks.kind, adminMarks.target],
      set: { until: new Date(now + LEASE_MS) },
      setWhere: or(isNull(adminMarks.until), lt(adminMarks.until, at)),
    })
    .returning({ data: adminMarks.data });
  if (!rows.length) return null;
  return { run: isRun(rows[0].data) ? rows[0].data : null };
}

/** Saves the cursor and gives the lease back. */
async function release(run: HarvestRun | null) {
  await db()
    .update(adminMarks)
    .set({ until: null, ...(run ? { data: run as unknown as Record<string, unknown>, at: new Date(run.updatedAt) } : {}) })
    .where(and(eq(adminMarks.kind, KIND), eq(adminMarks.target, TARGET)));
}

/** The current or last run, for the admin and tests. */
export async function harvestRun(): Promise<HarvestRun | null> {
  const [row] = await db().select({ data: adminMarks.data }).from(adminMarks).where(and(eq(adminMarks.kind, KIND), eq(adminMarks.target, TARGET)));
  return isRun(row?.data) ? row.data : null;
}

const report = (run: HarvestRun): SliceResult => ({
  done: run.phase === "done", phase: run.phase, slices: run.slices, startedAt: run.startedAt, ...run.totals,
  ...(run.newuu !== undefined ? { newuu: run.newuu } : {}),
});

/**
 * One slice of the harvest: departments, programs and the course walk, then
 * each saved student's curriculum and enrolled courses, then every teacher's
 * profile, then semesters (and the public pages refresh), then the faculty
 * site. Every phase stops between LMS batches when the slice's time is up.
 */
export async function harvestSlice(opts: SliceOptions = {}): Promise<SliceResult> {
  const now = opts.now ?? Date.now;
  const began = now();
  const deadline = began + (opts.sliceMs ?? SLICE_MS);
  const timeUp = () => now() >= deadline;

  const claimed = await claim(began);
  if (!claimed) return { done: false, busy: true };
  let run = claimed.run;
  try {
    // A finished run is reported as is: only `start` begins another (a retried last request must not).
    if (run?.phase === "done" && !opts.start) return report(run);
    if (!run || opts.start || began - Date.parse(run.updatedAt) > STALE_MS) run = freshRun(began);
    const r = run;
    r.slices++;

    let session: LmsSession | null = null;
    const lms = async () => (session ??= await harvestSession());
    let worked = false;

    while (r.phase !== "done" && !timeUp()) {
      if (r.phase === "catalog") {
        const s = await lms();
        if (!s) return { error: "no_lms_account" };
        const c = await harvestCatalog(s, { maxId: opts.maxId, stopGap: opts.stopGap, from: { id: r.nextId, lastHit: r.lastHit }, timeUp });
        r.totals.departments += c.departments;
        r.totals.programs += c.programs;
        r.totals.courses += c.courses;
        r.totals.scannedTo = c.scannedTo;
        r.totals.lastCourseId = c.lastCourseId;
        if (c.next) Object.assign(r, { nextId: c.next.id, lastHit: c.next.lastHit });
        else r.phase = "accounts";
      } else if (r.phase === "accounts") {
        r.accounts ??= await activeAccountIds();
        while (r.accountIndex < r.accounts.length && !timeUp()) {
          // One account failing never stops the rest.
          const s = await sessionFor(r.accounts[r.accountIndex]).catch(() => null);
          if (s) {
            r.totals.curricula += (await harvestCurriculum(s).catch(() => ({ curricula: 0 }))).curricula;
            r.totals.enrolledCourses += await harvestEnrolledCourses(s).catch(() => 0);
          }
          r.accountIndex++;
        }
        if (r.accountIndex >= r.accounts.length) r.phase = "teachers";
      } else if (r.phase === "teachers") {
        const s = await lms();
        if (!s) return { error: "no_lms_account" };
        const t = await harvestTeacherDetails(s, { offset: r.teacherOffset, timeUp }).catch(() => ({ teacherDetails: 0, next: null }));
        r.totals.teacherDetails += t.teacherDetails;
        if (t.next != null) r.teacherOffset = t.next;
        else r.phase = "semesters";
      } else if (r.phase === "semesters") {
        const s = await lms();
        if (!s) return { error: "no_lms_account" };
        Object.assign(r.totals, await harvestSemesters(s).catch(() => ({ semesters: 0, calendars: 0 })));
        // Public pages (courses, professors, curricula) refresh on the next visit.
        invalidateHarvest();
        r.phase = "faculty";
      } else {
        // The faculty site has its own pacing and no time box: it gets a slice to itself.
        if (worked) break;
        if (opts.faculty) r.newuu = await opts.faculty();
        r.phase = "done";
      }
      worked = true;
      r.updatedAt = new Date(now()).toISOString();
    }
    return report(r);
  } finally {
    await release(run);
  }
}
