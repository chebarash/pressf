import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { harvestSlice } from "@/lib/lms/harvest-run";
import { settingIsOn } from "@/server/decisions";
import { importFaculty } from "@/server/faculty";

/**
 * One slice (at most ~4 minutes) of the LMS catalog and curricula harvest;
 * guarded by CRON_SECRET. The host cuts a request at 5 minutes, so the caller
 * repeats the POST until `done: true`: `?start=1` on the first call begins a
 * new run, later calls resume it. `busy: true` means another slice is running
 * (wait and ask again). 200 is progress or success; anything else is a failure.
 */
export async function POST(request: Request) {
  const expected = Buffer.from(`Bearer ${env().CRON_SECRET ?? ""}`);
  const received = Buffer.from(request.headers.get("authorization") ?? "");
  if (!env().CRON_SECRET || expected.length !== received.length || !timingSafeEqual(expected, received)) {
    return new Response(null, { status: 401 });
  }
  // An admin paused syncing (System): the harvest makes no LMS calls either.
  if (await settingIsOn("sync-paused")) return Response.json({ paused: true, done: true });
  try {
    const result = await harvestSlice({
      start: new URL(request.url).searchParams.get("start") === "1",
      // Office, email, department and school from the university's faculty site, linked to the harvested teachers.
      // Its own failures keep the previous data and never fail the harvest.
      faculty: () => importFaculty()
        .then(({ matched, updated, unmatched, people, failed, error }) => ({ matched, updated, unmatched, people, failed, ...(error ? { error } : {}) }))
        .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })),
    });
    // No saved LMS login to harvest with: a real failure, not one to retry (502-504 are the host's).
    return Response.json(result, { status: "error" in result ? 424 : 200 });
  } catch (error) {
    console.error("Harvest failed", error);
    return Response.json({ error: "failed", message: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
