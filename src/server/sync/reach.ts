import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { userState, users } from "@/lib/db/schema";
import { snapshot } from "@/server/feed";
import type { Recipient } from "./deliver";

/**
 * Chats the bot can't write to. A student who never pressed Start ("chat not
 * found") or blocked the bot fails every send the same way, so after the
 * first failure the chat is paused: no alerts, digest or Today card go out
 * until the student writes to the bot again (/start, any message, a button),
 * which clears the mark. Once a month one send is tried anyway, in case that
 * update was missed.
 */

export const UNREACHABLE_KEY = "bot:unreachable";
export const PROBE_MS = 30 * 86_400_000;

export type UnreachableMark = { at: string; reason: string };

/** Whether a marked chat is still paused (false once the monthly probe is due). */
export function paused(mark: UnreachableMark | null | undefined, now: Date) {
  return !!mark && now.getTime() - Date.parse(mark.at) < PROBE_MS;
}

/** The recipient as the bot can reach it: no chat while it is paused. */
export async function reachable(to: Recipient, now: Date): Promise<Recipient> {
  if (!to.telegramId) return to;
  const mark = await snapshot<UnreachableMark>(to.userId, UNREACHABLE_KEY);
  return paused(mark, now) ? { ...to, telegramId: null } : to;
}

/** Pauses the chat after Telegram said it doesn't exist or is blocked. */
export async function markUnreachable(userId: string, now: Date, error: unknown) {
  const reason = (error instanceof Error ? error.message : String(error)).replace(/^Telegram \w+ failed: /, "").slice(0, 120);
  const value = JSON.stringify({ [UNREACHABLE_KEY]: { at: now.toISOString(), reason } satisfies UnreachableMark });
  await db()
    .insert(userState)
    .values({ userId, snapshot: JSON.parse(value) })
    .onConflictDoUpdate({ target: userState.userId, set: { snapshot: sql`${userState.snapshot} || ${value}::jsonb`, updatedAt: now } });
  console.warn("Bot chat unreachable, paused until the student starts the bot:", reason);
}

/** The student wrote to the bot (or linked a new account): sends resume. */
export async function markReachable(who: { userId: string } | { telegramId: number | string }) {
  const owner = "userId" in who
    ? eq(userState.userId, who.userId)
    : inArray(userState.userId, db().select({ id: users.id }).from(users).where(eq(users.telegramId, String(who.telegramId))));
  await db()
    .update(userState)
    .set({ snapshot: sql`${userState.snapshot} - ${UNREACHABLE_KEY}::text` })
    .where(and(owner, sql`jsonb_exists(${userState.snapshot}, ${UNREACHABLE_KEY}::text)`));
}
