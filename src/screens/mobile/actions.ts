"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { parseQr, qrOutcome, type QrOutcome } from "@/core/qr";
import { getUser } from "@/lib/auth";
import { activateQr, LmsError } from "@/lib/lms/client";
import { sessionFor } from "@/lib/lms/store";
import { dismissAsk } from "@/server/ratings";
import { markAllRead, readNotification } from "@/server/sync/actions";
import { syncNowFor } from "@/server/sync/manual";
import { courseAttendance } from "@/server/views/progress";

/**
 * Mutations behind Today, Notifications and the QR check-in. Each checks the
 * signed-in student itself; the screens update optimistically and these
 * confirm. Feed write-back to the LMS is shared with the bot (server/sync).
 */

async function student() {
  const user = await getUser();
  if (!user) throw new Error("Not signed in");
  return user;
}

const refresh = () => {
  revalidatePath("/");
  revalidatePath("/notifications");
};

const cleanId = (id: unknown) => (typeof id === "string" && id.length > 0 && id.length < 200 ? id : null);

/**
 * Opening a notification: read here at once, and in the LMS after the response
 * (with the acknowledgement, when the LMS asked the student to confirm it).
 */
export async function markFeedRead(id: string) {
  const user = await student();
  const clean = cleanId(id);
  if (!clean) return;
  await readNotification(user.id, clean, { later: after }).catch(() => {});
  refresh();
}

/** "Mark all read" (announcements the LMS wants confirmed stay until opened). */
export async function markAllFeedRead() {
  const user = await student();
  await markAllRead(user.id);
  refresh();
}

export async function dismissRating(term: string) {
  const user = await student();
  await dismissAsk(user.id, String(term).slice(0, 40));
  revalidatePath("/");
}

/** "Retry" on the LMS-not-answering banner: one fresh sync, then the page re-renders. */
export async function retrySync(): Promise<{ ok: boolean }> {
  const user = await student();
  const result = await syncNowFor(user.id).catch(() => null);
  revalidatePath("/", "layout");
  return { ok: result?.status === "synced" || result?.status === "recent" };
}

/** `absencesLeft` on a mark: "N absences left in this course" (Figma 10.3), from the stored snapshot. */
export type CheckIn =
  | Exclude<QrOutcome, { kind: "marked" }>
  | (Extract<QrOutcome, { kind: "marked" }> & { absencesLeft?: number | null })
  | { kind: "offline" }
  | { kind: "signin" }
  | { kind: "invalid" };

/** Absences left in the course a check-in counted for: the LMS reply names it, else the class on now. */
async function absencesLeft(userId: string, names: Array<string | null | undefined>): Promise<number | null> {
  for (const name of names) {
    if (!name) continue;
    const hit = await courseAttendance(userId, name).catch(() => null);
    if (hit) return hit.absences?.left ?? null;
  }
  return null;
}

/**
 * Sends a scanned classroom code to the LMS with the student's own session.
 * The scan was checked on the device; it is checked again here so only the
 * LMS attendance link can ever be called.
 */
export async function checkIn(text: string, course?: string | null): Promise<CheckIn> {
  const user = await getUser();
  if (!user) return { kind: "signin" };
  const parsed = parseQr(String(text).slice(0, 2000));
  if (!parsed.ok) {
    // Host and path only: the query is the classroom code.
    console.warn("[qr] not a classroom code", parsed.reason, qrShape(text));
    return { kind: "invalid" };
  }
  const session = await sessionFor(user.id).catch(() => null);
  if (!session) return { kind: "signin" };
  try {
    const { status, body } = await activateQr(session, parsed.path);
    const outcome = qrOutcome(status, body as Parameters<typeof qrOutcome>[1]);
    if (outcome.kind !== "marked") {
      console.warn("[qr] check-in", outcome.kind, status, qrShape(text));
      return outcome;
    }
    const hint = typeof course === "string" ? course.slice(0, 200) : null;
    return { ...outcome, absencesLeft: await absencesLeft(user.id, [outcome.subject, hint]) };
  } catch (e) {
    if (e instanceof LmsError && e.status === 401) return { kind: "signin" };
    if (e instanceof LmsError && e.status === 0) return { kind: "offline" };
    console.warn("[qr] check-in failed", e instanceof LmsError ? e.status : "?", qrShape(text));
    return { kind: "error", message: "LMS error" };
  }
}

/** "host/path?keys" of a scanned text, for logs, without the code's values. */
function qrShape(text: string): string {
  try {
    const u = new URL(String(text).trim());
    return `${u.hostname}${u.pathname}${u.search ? `?${[...u.searchParams.keys()].join("&")}` : ""}`;
  } catch {
    return `not a URL (${String(text).length} chars)`;
  }
}

/** Live search for the mobile Search screen: results without a page navigation, so the field keeps focus. */
export async function searchLive(q: string) {
  const user = await getUser();
  const { search } = await import("@/server/views");
  return search(String(q ?? "").slice(0, 120), user ? { userId: user.id } : null);
}
