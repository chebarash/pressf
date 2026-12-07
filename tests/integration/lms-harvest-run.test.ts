import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clock = vi.hoisted(() => ({ t: 1_800_000_000_000 }));
const lms = vi.hoisted(() => ({ departments: vi.fn(), programs: vi.fn(), subject: vi.fn(), employee: vi.fn(), myList: vi.fn(), individualPlan: vi.fn() }));
const store = vi.hoisted(() => ({ harvestSession: vi.fn(), activeAccountIds: vi.fn(), sessionFor: vi.fn() }));
const semesters = vi.hoisted(() => ({ harvestSemesters: vi.fn() }));
vi.mock("@/lib/lms/client", async (orig) => ({ ...(await orig<object>()), ...lms }));
vi.mock("@/lib/lms/store", () => store);
vi.mock("@/lib/lms/semesters", async (orig) => ({ ...(await orig<object>()), ...semesters }));
vi.mock("@/server/decisions", async (orig) => ({ ...(await orig<object>()), settingIsOn: vi.fn(async () => false) }));
vi.mock("@/server/faculty", async (orig) => ({ ...(await orig<object>()), importFaculty: vi.fn(async () => ({ matched: 1, updated: 1, unmatched: 0, people: 1, failed: 0 })) }));

import { db } from "@/lib/db";
import { adminMarks, lmsCourses, lmsTeachers } from "@/lib/db/schema";
import { harvestRun, harvestSlice, type SliceOptions } from "@/lib/lms/harvest-run";
import { POST } from "@/app/api/cron/harvest/route";
import { resetDb } from "../fixtures/db";

const session = { token: "t" };
const course = (id: number) => ({ id: String(id), code: `CS${id}`, name: `Course ${id}`, employee: [{ employee_id: `e${id}`, first_name_en: "A", last_name_en: "B", sur_name_en: "C" }] });
const COURSES = new Set([1, 2, 3, 9]);

// Every LMS call "takes" 10 s of the fake clock, so a 60 s slice fits one batch of six.
const slow = <T,>(v: T) => { clock.t += 10_000; return Promise.resolve(v); };
const opts = (extra: Partial<SliceOptions> = {}): SliceOptions => ({ now: () => clock.t, sliceMs: 60_000, maxId: 200, stopGap: 12, ...extra });

async function runToEnd(first: SliceOptions) {
  const results = [await harvestSlice(first)];
  while (!("error" in results.at(-1)!) && !(results.at(-1) as { done: boolean }).done && results.length < 50) results.push(await harvestSlice(opts({ faculty: first.faculty })));
  return results;
}

beforeEach(async () => {
  await resetDb();
  lms.departments.mockResolvedValue([{ id: "2", name: "CS" }]);
  lms.programs.mockResolvedValue([{ id: "23", name: "SE", department_id: "2" }]);
  lms.subject.mockImplementation((_s, id: number) => slow(COURSES.has(id) ? course(id) : { id: String(id), employee: [] }));
  lms.employee.mockImplementation((_s, id: string) => slow({ employee_id: id, academicStatus: { name: "Professor" } }));
  lms.myList.mockResolvedValue({ semesters: [] });
  lms.individualPlan.mockResolvedValue([]);
  store.harvestSession.mockResolvedValue(session);
  store.activeAccountIds.mockResolvedValue(["u1", "u2"]);
  store.sessionFor.mockResolvedValue(session);
  semesters.harvestSemesters.mockResolvedValue({ semesters: 4, calendars: 2 });
});
afterEach(() => vi.clearAllMocks());

describe("harvestSlice", () => {
  it("walks the LMS across several time-boxed slices, resuming where each stopped", async () => {
    const faculty = vi.fn(async () => ({ matched: 3 }));
    const results = await runToEnd(opts({ start: true, faculty }));
    const last = results.at(-1)!;
    expect(results.length).toBeGreaterThan(3);
    expect(results.slice(0, -1).every((r) => "done" in r && !r.done)).toBe(true);
    expect(last).toMatchObject({ done: true, phase: "done", departments: 1, programs: 1, courses: 4, lastCourseId: 9, teacherDetails: 4, semesters: 4, calendars: 2, newuu: { matched: 3 } });
    // No subject id was read twice: each slice resumed, none restarted.
    const ids = lms.subject.mock.calls.map((c) => c[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Math.max(...ids)).toBeLessThanOrEqual(9 + 12 + 6);
    expect(lms.departments).toHaveBeenCalledTimes(1);
    expect(faculty).toHaveBeenCalledTimes(1);
    expect(store.sessionFor).toHaveBeenCalledTimes(2);
    expect(await db().select().from(lmsCourses)).toHaveLength(4);
    expect((await db().select().from(lmsTeachers)).every((t) => t.position === "Professor")).toBe(true);
    // The lease is given back.
    const [mark] = await db().select().from(adminMarks);
    expect(mark.until).toBeNull();
  });

  it("answers busy, without touching the LMS, while another slice holds the lease", async () => {
    await db().insert(adminMarks).values({ kind: "harvest", target: "run", data: {}, until: new Date(clock.t + 60_000) });
    expect(await harvestSlice(opts({ start: true }))).toEqual({ done: false, busy: true });
    expect(lms.subject).not.toHaveBeenCalled();
  });

  it("takes over a lease left by a dead slice and keeps its cursor", async () => {
    await harvestSlice(opts({ start: true }));
    const cursor = (await harvestRun())!;
    expect(cursor.phase).toBe("catalog");
    // A slice died mid-way: its lease is still set but expired.
    await db().update(adminMarks).set({ until: new Date(clock.t - 1000) });
    lms.subject.mockClear();
    await harvestSlice(opts());
    expect(lms.subject.mock.calls[0][1]).toBe(cursor.nextId);
  });

  it("reports a finished run on a retried call, and only start begins a new one", async () => {
    await runToEnd(opts({ start: true }));
    lms.subject.mockClear();
    expect(await harvestSlice(opts())).toMatchObject({ done: true, courses: 4 });
    expect(lms.subject).not.toHaveBeenCalled();
    expect(await harvestSlice(opts({ start: true }))).toMatchObject({ done: false, phase: "catalog", slices: 1 });
    expect(lms.subject.mock.calls[0][1]).toBe(1);
  });

  it("fails with no_lms_account when there is no saved login", async () => {
    store.harvestSession.mockResolvedValue(null);
    expect(await harvestSlice(opts({ start: true }))).toEqual({ error: "no_lms_account" });
  });
});

describe("POST /api/cron/harvest", () => {
  const call = (auth?: string, query = "") =>
    POST(new Request(`https://x/api/cron/harvest${query}`, { method: "POST", headers: auth ? { authorization: auth } : {} }));

  it("needs the cron secret", async () => {
    expect((await call()).status).toBe(401);
    expect((await call("Bearer wrong")).status).toBe(401);
  });

  it("answers 200 with done:false per slice and 424 when there is no LMS login", async () => {
    const res = await call("Bearer cron-secret", "?start=1");
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("done");
    await resetDb();
    store.harvestSession.mockResolvedValue(null);
    expect((await call("Bearer cron-secret", "?start=1")).status).toBe(424);
  });
});
