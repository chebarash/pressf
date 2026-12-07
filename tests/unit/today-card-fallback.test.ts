import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tg = vi.hoisted(() => ({
  sendWidget: vi.fn(), editWidgetData: vi.fn(), sendQuietMessage: vi.fn(), editMessage: vi.fn(),
  pinMessage: vi.fn(async () => true), unpinMessage: vi.fn(async () => true), deleteMessage: vi.fn(async () => true),
}));
const store = vi.hoisted(() => ({ data: {} as Record<string, unknown> }));
const reach = vi.hoisted(() => ({ markUnreachable: vi.fn(async () => undefined) }));
vi.mock("@/lib/telegram/api", async (orig) => ({ ...(await orig<object>()), ...tg }));
vi.mock("@/server/feed", () => ({
  snapshot: vi.fn(async (_: string, key: string) => store.data[key] ?? null),
  saveSnapshot: vi.fn(async (_: string, key: string, value: unknown) => { store.data[key] = JSON.parse(JSON.stringify(value)); }),
}));
vi.mock("@/server/sync/reach", async (orig) => ({ ...(await orig<object>()), ...reach }));

import { DEFAULT_ALERTS } from "@/core/notifications";
import { isUnreachable, send, TelegramError } from "@/lib/telegram/api";
import { widgetData, widgetText } from "@/lib/telegram/widget";
import { paused, PROBE_MS } from "@/server/sync/reach";
import { syncWidget, WIDGET_RETRY_MS, type WidgetState } from "@/server/sync/widget";
import type { ClassView } from "@/server/views/classes";

const refused = () => new TelegramError("sendWidget", 400, "Bad Request: INPUT_MEDIA_WIDGET_NOT_ALLOWED");
const noChat = () => new TelegramError("sendMessage", 400, "Bad Request: chat not found");
const blocked = () => new TelegramError("sendMessage", 403, "Forbidden: bot was blocked by the user");

/** 09:00 Monday in Tashkent: the morning window. */
const MORNING = new Date("2026-11-02T04:00:00Z");
const cls = (start: string, end: string, name: string, room = "B-204"): ClassView =>
  ({ key: `${name}@${start}`, courseId: "101", code: "MATH111", name, kind: "lecture", start, end, time: "", endTime: "", room, teacher: null, changedFrom: null, lessonIds: [], status: "later" }) as ClassView;
const classes = [cls("2026-11-02T05:00:00Z", "2026-11-02T06:20:00Z", "Calculus 1"), cls("2026-11-02T06:30:00Z", "2026-11-02T07:50:00Z", "Physics 1", "A-108")];
const to = () => ({ userId: "u1", telegramId: "111", alerts: { ...DEFAULT_ALERTS } });
const run = (now: Date, maySend = true, recipient = to()) => syncWidget({ to: recipient, classes, infos: new Map(), work: [], now, maySend });
const state = () => store.data.widget as WidgetState;
const hours = (h: number) => new Date(MORNING.getTime() + h * 3600_000);

beforeEach(() => {
  store.data = {};
  for (const f of Object.values(tg)) f.mockReset();
  tg.pinMessage.mockResolvedValue(true);
  tg.unpinMessage.mockResolvedValue(true);
  tg.deleteMessage.mockResolvedValue(true);
  reach.markUnreachable.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("Telegram errors", () => {
  it("tells a chat the bot can't reach from other failures", () => {
    expect(isUnreachable(noChat())).toBe(true);
    expect(isUnreachable(blocked())).toBe(true);
    expect(isUnreachable(new TelegramError("sendMessage", 403, "Forbidden: user is deactivated"))).toBe(true);
    expect(isUnreachable(new Error("Telegram sendMessage failed: Bad Request: chat not found"))).toBe(true);
    expect(isUnreachable(refused())).toBe(false);
    expect(isUnreachable(new TelegramError("sendMessage", 400, "Bad Request: can't parse entities"))).toBe(false);
    expect(isUnreachable(new TelegramError("sendMessage", 429, "Too Many Requests: retry after 5"))).toBe(false);
    expect(noChat().message).toBe("Telegram sendMessage failed: Bad Request: chat not found");
  });

  it("keeps a chat paused for a month after it failed, then probes it once", () => {
    const mark = { at: MORNING.toISOString(), reason: "Bad Request: chat not found" };
    expect(paused(mark, hours(24))).toBe(true);
    expect(paused(mark, new Date(MORNING.getTime() + PROBE_MS + 1))).toBe(false);
    expect(paused(null, MORNING)).toBe(false);
  });

  it("doesn't retry a rich message as text when the chat doesn't exist", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }));
    vi.stubGlobal("fetch", fetch);
    await expect(send("111", { text: "hi", rich: "<p>hi</p>", effect: "1" })).rejects.toSatisfy(isUnreachable);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});

describe("the Today card as text", () => {
  const data = widgetData({
    label: "Today",
    classes: classes.map((c, i) => ({ start: c.start, end: c.end, name: c.name, room: c.room, topic: i === 0 ? "Limits & <series>" : null })),
    due: [{ at: new Date("2026-11-02T18:59:00Z"), title: "Lab 6", course: "Databases" }],
  });

  it("shows what is next, the rest of the day and the nearest deadline", () => {
    expect(widgetText(data, MORNING)).toBe(
      "<b>Today</b>\n10:00–11:20 <b>Calculus 1</b> · B-204\n<i>Limits &amp; &lt;series&gt;</i>\n11:30–12:50 <b>Physics 1</b> · A-108\n\nDue 23:59 · Lab 6 · Databases",
    );
  });

  it("marks the class on now and drops the ones that ended", () => {
    expect(widgetText(data, new Date("2026-11-02T06:40:00Z"))).toBe("<b>Today</b>\n<b>Now</b> · 11:30–12:50 <b>Physics 1</b> · A-108\n\nDue 23:59 · Lab 6 · Databases");
    expect(widgetText(data, new Date("2026-11-02T08:00:00Z"))).toContain("No more classes");
  });
});

describe("the pinned Today card when Telegram refuses widgets", () => {
  it("pins a text card instead, and edits it rather than asking for a widget every run", async () => {
    tg.sendWidget.mockRejectedValue(refused());
    tg.sendQuietMessage.mockResolvedValue({ message_id: 40 });
    await run(MORNING);
    // One widget attempt (the bare retry is skipped for a refusal), then the card.
    expect(tg.sendWidget).toHaveBeenCalledTimes(1);
    expect(tg.sendQuietMessage).toHaveBeenCalledTimes(1);
    expect(tg.sendQuietMessage.mock.calls[0][1]).toContain("<b>Calculus 1</b>");
    expect(tg.pinMessage).toHaveBeenCalledWith("111", 40);
    expect(state()).toMatchObject({ kind: "card", messageId: 40, refusedAt: MORNING.toISOString() });
    expect(state().failedAt).toBeUndefined();

    // Later runs: nothing changed, nothing sent.
    await run(hours(0.5));
    expect(tg.editMessage).not.toHaveBeenCalled();
    // Calculus starts: the card is edited in place; still no widget call.
    await run(hours(1.1));
    expect(tg.editMessage).toHaveBeenCalledTimes(1);
    expect(tg.editMessage.mock.calls[0][2]).toContain("<b>Now</b> · 10:00–11:20");
    // Next morning: still within the week, so no new widget attempt and no new card.
    await run(hours(24));
    expect(tg.sendWidget).toHaveBeenCalledTimes(1);
    expect(tg.sendQuietMessage).toHaveBeenCalledTimes(1);
  });

  it("tries the widget again after a week and swaps the card for it when it works", async () => {
    store.data.widget = { v: 1, messageId: 40, data: null, kind: "card", text: "old", refusedAt: MORNING.toISOString() } satisfies WidgetState;
    tg.sendWidget.mockResolvedValue({ message_id: 41 });
    const later = new Date(MORNING.getTime() + WIDGET_RETRY_MS + 60_000);
    await run(later);
    expect(tg.sendWidget).toHaveBeenCalledTimes(1);
    expect(tg.unpinMessage).toHaveBeenCalledWith("111", 40);
    expect(tg.deleteMessage).toHaveBeenCalledWith("111", 40);
    expect(tg.pinMessage).toHaveBeenCalledWith("111", 41);
    expect(state()).toMatchObject({ kind: "widget", messageId: 41 });
    expect(state().refusedAt).toBeUndefined();
  });

  it("keeps the same card when the weekly retry is refused again", async () => {
    store.data.widget = { v: 1, messageId: 40, data: null, kind: "card", text: "old", refusedAt: MORNING.toISOString() } satisfies WidgetState;
    tg.sendWidget.mockRejectedValue(refused());
    const later = new Date(MORNING.getTime() + WIDGET_RETRY_MS + 60_000);
    await run(later);
    expect(tg.editMessage).toHaveBeenCalledTimes(1);
    expect(tg.sendQuietMessage).not.toHaveBeenCalled();
    expect(tg.deleteMessage).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ kind: "card", messageId: 40, refusedAt: later.toISOString() });
  });

  it("swaps a pinned widget for the card once edits are refused too", async () => {
    store.data.widget = { v: 1, messageId: 30, data: "{}" } satisfies WidgetState;
    tg.editWidgetData.mockRejectedValue(new TelegramError("editMessageWidgetData", 400, "Bad Request: INPUT_MEDIA_WIDGET_NOT_ALLOWED"));
    await run(hours(-2), false);
    expect(state().refusedAt).toBeDefined();
    tg.sendQuietMessage.mockResolvedValue({ message_id: 31 });
    await run(MORNING);
    expect(tg.sendWidget).not.toHaveBeenCalled();
    expect(tg.deleteMessage).toHaveBeenCalledWith("111", 30);
    expect(state()).toMatchObject({ kind: "card", messageId: 31 });
  });

  it("pauses a chat that doesn't exist instead of retrying it", async () => {
    tg.sendWidget.mockRejectedValue(noChat());
    await run(MORNING);
    expect(reach.markUnreachable).toHaveBeenCalledTimes(1);
    expect(tg.sendWidget).toHaveBeenCalledTimes(1);
    expect(tg.sendQuietMessage).not.toHaveBeenCalled();
    expect(store.data.widget).toBeUndefined();
  });
});
