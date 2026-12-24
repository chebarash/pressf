import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { DEFAULT_ALERTS, type AlertSettings, type FeedItem } from "@/core/notifications";
import { db } from "@/lib/db";
import { feedItems, userState } from "@/lib/db/schema";

/**
 * Stores feed items and returns only the ones that are new, so the bot sends
 * each event once however often the sync runs.
 */
export async function ingest(userId: string, items: FeedItem[]): Promise<FeedItem[]> {
  if (!items.length) return [];
  // One row per id: an upsert may not touch the same row twice.
  const unique = [...new Map(items.map((i) => [i.id, i])).values()];
  const rows = await db()
    .insert(feedItems)
    .values(unique.map((i) => ({ userId, id: i.id, kind: i.kind, title: i.title, body: i.body ?? null, courseId: i.courseId ?? null, href: i.href ?? null, at: i.at, read: i.read, needsAck: !!i.needsAck, author: i.author ?? null, courseName: i.courseName ?? null })))
    // Existing items only gain an author / course they were stored without; nothing else changes.
    .onConflictDoUpdate({
      target: [feedItems.userId, feedItems.id],
      set: { author: sql`coalesce(${feedItems.author}, excluded.author)`, courseName: sql`coalesce(${feedItems.courseName}, excluded.course_name)` },
      // Only when there is something to fill: otherwise every sync rewrote every item.
      setWhere: sql`(${feedItems.author} is null and excluded.author is not null) or (${feedItems.courseName} is null and excluded.course_name is not null)`,
    })
    // xmax = 0 only for rows this statement inserted.
    .returning({ id: feedItems.id, inserted: sql<boolean>`(xmax = 0)` });
  const fresh = new Set(rows.filter((r) => r.inserted).map((r) => r.id));
  return items.filter((i) => fresh.has(i.id));
}

export async function feed(userId: string, limit = 100): Promise<FeedItem[]> {
  const rows = await db().select().from(feedItems).where(eq(feedItems.userId, userId)).orderBy(desc(feedItems.at)).limit(limit);
  return rows.map((r) => ({ id: r.id, kind: r.kind as FeedItem["kind"], title: r.title, body: r.body ?? undefined, courseId: r.courseId ?? undefined, courseName: r.courseName ?? undefined, author: r.author ?? undefined, href: r.href ?? undefined, at: r.at, read: r.read, needsAck: r.needsAck }));
}

/** Reads items. `needsAck` stays: read + needsAck means the student confirmed it. */
export async function markRead(userId: string, ids: string[]) {
  if (!ids.length) return;
  await db()
    .update(feedItems)
    .set({ read: true })
    .where(and(eq(feedItems.userId, userId), inArray(feedItems.id, ids)));
}

export const markSent = (userId: string, ids: string[]) =>
  ids.length ? db().update(feedItems).set({ sentAt: new Date() }).where(and(eq(feedItems.userId, userId), inArray(feedItems.id, ids), isNull(feedItems.sentAt))) : Promise.resolve();

export async function alertSettings(userId: string): Promise<AlertSettings> {
  const [row] = await db().select({ alerts: userState.alerts }).from(userState).where(eq(userState.userId, userId));
  return { ...DEFAULT_ALERTS, ...(row?.alerts ?? {}) };
}

export async function setAlerts(userId: string, patch: Partial<AlertSettings>) {
  const next = { ...(await alertSettings(userId)), ...patch };
  await db().insert(userState).values({ userId, alerts: next }).onConflictDoUpdate({ target: userState.userId, set: { alerts: next, updatedAt: new Date() } });
  return next;
}

/** Last-seen snapshot (grades, absences) for change detection. */
// One key of the snapshot, read and written in the database: the whole snapshot
// is ~120 kB (the LMS sync), and the hot keys (sent reminders, the widget) are a
// few hundred bytes, read and saved every minute.
export async function snapshot<T>(userId: string, key: string): Promise<T | null> {
  const [row] = await db().select({ v: sql<unknown>`${userState.snapshot} -> ${key}::text` }).from(userState).where(eq(userState.userId, userId));
  return (row?.v ?? null) as T | null;
}

/** Sets one key; an unchanged value writes nothing. */
export async function saveSnapshot(userId: string, key: string, value: unknown) {
  const json = JSON.stringify(value ?? null);
  await db()
    .insert(userState)
    .values({ userId, snapshot: { [key]: value ?? null } })
    .onConflictDoUpdate({
      target: userState.userId,
      set: { snapshot: sql`${userState.snapshot} || jsonb_build_object(${key}::text, ${json}::jsonb)`, updatedAt: new Date() },
      setWhere: sql`${userState.snapshot} -> ${key}::text is distinct from ${json}::jsonb`,
    });
}
