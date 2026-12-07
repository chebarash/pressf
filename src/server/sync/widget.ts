import { addDays, localDay, shortDate, weekdayName } from "@/core/time";
import type { Deadline } from "@/core/deadlines";
import { deleteMessage, editMessage, editWidgetData, isUnreachable, pinMessage, sendQuietMessage, sendWidget, unpinMessage, type InlineKeyboard } from "@/lib/telegram/api";
import { openButton } from "@/lib/telegram/messages";
import { WIDGET_HEIGHT, WIDGET_HTML, WIDGET_VERSION, widgetData, widgetText } from "@/lib/telegram/widget";
import { saveSnapshot, snapshot } from "@/server/feed";
import type { ClassView } from "@/server/views/classes";
import type { LessonInfo } from "@/server/views/lessons";
import type { Recipient } from "./deliver";
import { markUnreachable } from "./reach";

/**
 * Keeps the pinned "Today" card in the chat with the bot current: sent once
 * (in the morning, so it never arrives at night), then only edited when the
 * classes or deadlines it shows change.
 *
 * The card is an HTML widget where Telegram takes one. Since 13 Nov 2026
 * Telegram refuses widgets from general bots (INPUT_MEDIA_WIDGET_NOT_ALLOWED,
 * tdlib/telegram-bot-api#947), so a refused chat gets the same day as a pinned
 * text message instead, and the widget is tried again once a week (replacing
 * the text card when it works). Any other failure to send waits a day.
 */

const KEY = "widget";
const RETRY_MS = 86_400_000;
export const WIDGET_RETRY_MS = 7 * 86_400_000;

export type WidgetState = {
  v: number;
  messageId: number | null;
  data: string | null;
  /** What the pinned message is: the widget (the default) or the text card. */
  kind?: "widget" | "card";
  /** The card's last text, to edit it only on a change. */
  text?: string;
  /** When Telegram last refused a widget in this chat. */
  refusedAt?: string;
  failedAt?: string;
};

const since = (iso: string | undefined, now: Date) => (iso ? now.getTime() - Date.parse(iso) : Infinity);
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** The pinned message is gone (deleted by the student) or too old to edit. */
const gone = (message: string) => /not found|can't be edited|MESSAGE_ID_INVALID/i.test(message);
const refused = (error: unknown) => /WIDGET_NOT_ALLOWED/i.test(reason(error));

/** The day the widget shows: today while a class is left, else the next day with classes. */
export function widgetDay(classes: ClassView[], now: Date): { day: string; label: string; classes: ClassView[] } | null {
  const today = localDay(now);
  for (let i = 0; i < 7; i++) {
    const day = addDays(today, i);
    const list = classes.filter((c) => localDay(new Date(c.start)) === day);
    if (!list.length) continue;
    if (i === 0 && !list.some((c) => Date.parse(c.end) > now.getTime())) continue;
    const label = i === 0 ? "Today" : i === 1 ? "Tomorrow" : `${weekdayName(day).slice(0, 3)} ${shortDate(day)}`;
    return { day, label, classes: list.sort((a, b) => a.start.localeCompare(b.start)) };
  }
  return null;
}

export async function syncWidget(a: {
  to: Recipient;
  classes: ClassView[];
  infos: Map<string, LessonInfo>;
  work: Deadline[];
  now: Date;
  /** Whether a new card may be sent now (the digest window); edits go out any time. */
  maySend: boolean;
}) {
  const { to, now } = a;
  const chat = to.telegramId;
  if (!chat || to.alerts.digest === false) return;
  const state: WidgetState = (await snapshot<WidgetState>(to.userId, KEY)) ?? { v: 0, messageId: null, data: null };
  if (since(state.failedAt, now) < RETRY_MS) return;

  const shown = widgetDay(a.classes, now);
  const data = widgetData({
    label: shown?.label ?? "Today",
    classes: (shown?.classes ?? []).map((c) => {
      const info = a.infos.get(c.key);
      return { start: c.start, end: c.end, name: c.name, room: c.room, topic: info?.title ?? info?.syllabus?.replace(/^Week \d+ · /, "") ?? null };
    }),
    due: a.work.filter((d) => d.due > now && d.due.getTime() - now.getTime() < 2 * 86_400_000).sort((x, y) => x.due.getTime() - y.due.getTime()).map((d) => ({ at: d.due, title: d.title, course: d.course })),
  });
  const keyboard: InlineKeyboard = { inline_keyboard: [[openButton("Open Today", { to: "today" })]] };
  const save = (next: WidgetState) => saveSnapshot(to.userId, KEY, next);
  /** Telegram refused a widget here lately: don't ask again before the weekly retry. */
  const widgetsOff = since(state.refusedAt, now) < WIDGET_RETRY_MS;

  /** Brings the pinned text card up to date; false when it is gone and must be sent again. */
  const editCard = async (messageId: number, text: string) => {
    try {
      await editMessage(chat, messageId, text, keyboard);
      return true;
    } catch (error) {
      const message = reason(error);
      if (isUnreachable(error)) throw error;
      if (gone(message)) return false;
      if (!/not modified/i.test(message)) console.error("Today card edit failed", message);
      return true;
    }
  };

  try {
    // The text card: kept current until a weekly retry brings the widget back.
    if (state.messageId && state.kind === "card" && (widgetsOff || !a.maySend)) {
      const text = widgetText(data, now);
      if (state.text === text) return;
      await save((await editCard(state.messageId, text)) ? { ...state, data, text } : { ...state, messageId: null });
      return;
    }

    // The widget: only its data changes (once refused, the next morning swaps it for the card).
    if (state.messageId && state.kind !== "card" && state.v === WIDGET_VERSION && !widgetsOff) {
      if (state.data === data) return;
      try {
        await editWidgetData(chat, state.messageId, data);
        await save({ ...state, data });
      } catch (error) {
        const message = reason(error);
        if (isUnreachable(error)) throw error;
        if (refused(error)) await save({ ...state, refusedAt: now.toISOString() });
        // Deleted by the student (or too old to edit): send a fresh one next morning.
        else if (gone(message)) await save({ ...state, messageId: null });
        else if (!/not modified/i.test(message)) console.error("Widget edit failed", message);
      }
      return;
    }

    if (!a.maySend) return;
    let next: WidgetState = { ...state, v: WIDGET_VERSION, data, failedAt: undefined };
    let sent: { message_id: number } | null = null;
    if (!widgetsOff) {
      try {
        sent = await sendWidget(chat, { html: WIDGET_HTML, chatData: data, height: WIDGET_HEIGHT, keyboard }).catch((error) => {
          if (isUnreachable(error) || refused(error)) throw error;
          // Should Telegram refuse the Mini App button on a widget, send it bare.
          return sendWidget(chat, { html: WIDGET_HTML, chatData: data, height: WIDGET_HEIGHT });
        });
        next = { ...next, kind: "widget", text: undefined, refusedAt: undefined };
      } catch (error) {
        if (isUnreachable(error)) throw error;
        console.warn("Widget refused, pinning the Today card instead:", reason(error));
        next = { ...next, refusedAt: now.toISOString() };
      }
    }
    if (!sent) {
      const text = widgetText(data, now);
      next = { ...next, kind: "card", text };
      // The card is pinned already (the weekly widget retry failed): edit it in place.
      if (state.kind === "card" && state.messageId && (state.text === text || (await editCard(state.messageId, text)))) return void (await save(next));
      sent = await sendQuietMessage(chat, text, keyboard);
    }
    if (state.messageId) {
      await unpinMessage(chat, state.messageId).catch(() => undefined);
      await deleteMessage(chat, state.messageId).catch(() => undefined);
    }
    await pinMessage(chat, sent.message_id).catch(() => undefined);
    await save({ ...next, messageId: sent.message_id });
  } catch (error) {
    // No chat to write to: pause it (./reach) rather than retry every run.
    if (isUnreachable(error)) return void (await markUnreachable(to.userId, now, error));
    console.error("Today card send failed", reason(error));
    await save({ ...state, failedAt: now.toISOString() });
  }
}
