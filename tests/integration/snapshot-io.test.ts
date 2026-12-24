import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { feedItems, userState, users } from "@/lib/db/schema";
import { ingest, saveSnapshot, snapshot } from "@/server/feed";
import { RUN_CLOCK, saveSent, sentKeys } from "@/server/sync/deliver";
import { resetDb } from "../fixtures/db";

let userId: string;
const stamp = async () => (await db().select({ at: userState.updatedAt, s: userState.snapshot }).from(userState).where(eq(userState.userId, userId)))[0];

beforeEach(async () => {
  await resetDb();
  userId = (await db().insert(users).values({ email: "s.io@newuu.uz" }).returning())[0].id;
});

describe("snapshot keys", () => {
  it("reads and writes one key, keeps the others, and skips unchanged writes", async () => {
    expect(await snapshot(userId, "sent")).toBeNull();
    await saveSnapshot(userId, "lms", { big: "x".repeat(1000) });
    await saveSnapshot(userId, "sent", { a: "1" });
    expect(await snapshot(userId, "sent")).toEqual({ a: "1" });
    expect((await stamp()).s).toEqual({ lms: { big: "x".repeat(1000) }, sent: { a: "1" } });

    const first = (await stamp()).at;
    await new Promise((r) => setTimeout(r, 20));
    await saveSnapshot(userId, "sent", { a: "1" });
    expect((await stamp()).at).toEqual(first);

    await saveSnapshot(userId, "sent", { a: "2" });
    expect((await stamp()).at.getTime()).toBeGreaterThan(first.getTime());
    expect(await snapshot(userId, "lms")).toEqual({ big: "x".repeat(1000) });
  });

  it("saves the reminders clock alone only every 10 minutes", async () => {
    const t0 = new Date("2026-12-24T10:00:00Z");
    await saveSent(userId, { k: t0.toISOString(), [RUN_CLOCK]: t0.toISOString() }, t0);
    const before = await sentKeys(userId);
    const t1 = new Date(t0.getTime() + 60_000);
    await saveSent(userId, { ...before, [RUN_CLOCK]: t1.toISOString() }, t1, before);
    expect((await sentKeys(userId))[RUN_CLOCK]).toBe(t0.toISOString());
    // A new key is saved at once.
    await saveSent(userId, { ...before, x: t1.toISOString(), [RUN_CLOCK]: t1.toISOString() }, t1, before);
    expect(await sentKeys(userId)).toMatchObject({ x: t1.toISOString(), [RUN_CLOCK]: t1.toISOString() });
    // Ten minutes on, the clock alone is saved too.
    const now = await sentKeys(userId);
    const t2 = new Date(t1.getTime() + 10 * 60_000);
    await saveSent(userId, { ...now, [RUN_CLOCK]: t2.toISOString() }, t2, now);
    expect((await sentKeys(userId))[RUN_CLOCK]).toBe(t2.toISOString());
  });
});

describe("ingest", () => {
  it("does not rewrite items it already has", async () => {
    const item = { id: "g:1", kind: "grade" as const, title: "New grade", at: new Date("2026-12-20T10:00:00Z"), read: false, author: "Dr. A" };
    expect(await ingest(userId, [item])).toHaveLength(1);
    const row = async () => (await db().execute<{ xmin: string }>(`select xmin::text from feed_items where id = 'g:1'`)).rows[0].xmin;
    const v1 = await row();
    expect(await ingest(userId, [item])).toHaveLength(0);
    expect(await row()).toBe(v1);
    // An item stored without a course name still gains it.
    await db().update(feedItems).set({ courseName: null }).where(eq(feedItems.id, "g:1"));
    const v2 = await row();
    await ingest(userId, [{ ...item, courseName: "Databases" }]);
    expect(await row()).not.toBe(v2);
    expect((await db().select().from(feedItems))[0].courseName).toBe("Databases");
  });
});
