import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tg = vi.hoisted(() => ({ send: vi.fn(), sendWidget: vi.fn(), sendQuietMessage: vi.fn(), editWidgetData: vi.fn(), editMessage: vi.fn(), pinMessage: vi.fn(), unpinMessage: vi.fn(), deleteMessage: vi.fn() }));
vi.mock("@/lib/telegram/api", async (orig) => ({ ...(await orig<object>()), ...tg }));
vi.mock("next/server", async (original) => ({ ...(await original<typeof import("next/server")>()), after: () => undefined }));

import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { userState } from "@/lib/db/schema";
import { TelegramError } from "@/lib/telegram/api";
import { handleUpdate } from "@/lib/telegram/bot";
import { PROBE_MS, UNREACHABLE_KEY } from "@/server/sync/reach";
import { runReminders } from "@/server/sync/reminders";
import { resetDb } from "../fixtures/db";
import { seedStudent, snapshot, unix } from "../fixtures/student";

const noChat = () => new TelegramError("sendMessage", 400, "Bad Request: chat not found");
/** 07:35 Monday in Tashkent: the digest window. */
const MORNING = new Date("2026-11-02T02:35:00Z");
let userId: string;
const mark = async () => ((await db().select().from(userState).where(eq(userState.userId, userId)))[0].snapshot[UNREACHABLE_KEY] ?? null) as { at: string; reason: string } | null;

beforeEach(async () => {
  await resetDb();
  for (const f of Object.values(tg)) f.mockReset();
  tg.sendWidget.mockRejectedValue(noChat());
  tg.sendQuietMessage.mockRejectedValue(noChat());
  tg.send.mockRejectedValue(noChat());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  userId = await seedStudent({ snapshot: snapshot({ homework: [{ id: 5, subject: "Physics 1", theme_name: "Lab 6 report", time: unix("2026-11-02T13:30:00+05:00"), status_name: "Not ready" }] }) });
});
afterEach(() => vi.restoreAllMocks());

describe("a chat the bot can't reach", () => {
  it("is paused after the first 'chat not found' and resumes when the student starts the bot", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await runReminders(userId, MORNING);
    // One send failed (the digest); the widget was never tried, nothing logged as an error.
    expect(tg.send).toHaveBeenCalledTimes(1);
    expect(tg.sendWidget).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(await mark()).toEqual({ at: MORNING.toISOString(), reason: "Bad Request: chat not found" });

    // Later runs send nothing at all.
    await runReminders(userId, new Date(MORNING.getTime() + 5 * 60_000));
    await runReminders(userId, new Date("2026-11-02T04:47:00Z"));
    expect(tg.send).toHaveBeenCalledTimes(1);

    // The student presses Start: the mark is gone and the next run sends again.
    tg.send.mockReset();
    tg.send.mockResolvedValue({ message_id: 1 });
    await handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 111, type: "private" }, from: { id: 111 }, text: "/start" } });
    expect(await mark()).toBeNull();
    tg.send.mockClear();
    await runReminders(userId, new Date("2026-11-02T04:47:00Z")); // 09:47, 15 min before Calculus
    expect(tg.send).toHaveBeenCalledTimes(1);
  });

  it("tries the chat once more after a month", async () => {
    await runReminders(userId, MORNING);
    expect(tg.send).toHaveBeenCalledTimes(1);
    tg.send.mockClear();
    const month = new Date(MORNING.getTime() + PROBE_MS + 60_000);
    await runReminders(userId, month);
    expect(tg.send.mock.calls.length + tg.sendWidget.mock.calls.length).toBeGreaterThan(0);
    expect((await mark())?.at).toBe(month.toISOString());
  });
});
