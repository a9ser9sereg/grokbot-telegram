import { cleanLabel } from "./text.js";
import type { ForwardOrigin, TelegramMessage } from "./types.js";

/** True when the message was forwarded from somewhere else (Bot API 7+ forward_origin, or the legacy fields). */
export function isForwarded(message: TelegramMessage): boolean {
  return (
    (message.forward_origin !== undefined && message.forward_origin !== null) ||
    message.forward_date !== undefined ||
    message.forward_from !== undefined ||
    message.forward_from_chat !== undefined ||
    message.forward_sender_name !== undefined
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function text(value: unknown, max = 128): string | null {
  return typeof value === "string" ? cleanLabel(value, max) || null : null;
}

function userName(user: Record<string, unknown> | null): string | null {
  if (!user) return null;
  const full = [text(user.first_name), text(user.last_name)].filter(Boolean).join(" ");
  return full || text(user.username, 32);
}

/** Display facts about where a forward came from. Names only, so nothing here is an id or a link. */
export function forwardOrigin(message: TelegramMessage): ForwardOrigin | null {
  if (!isForwarded(message)) return null;
  const origin = record(message.forward_origin);
  if (origin) {
    const type = text(origin.type, 32) ?? "unknown";
    const date = typeof origin.date === "number" ? origin.date : null;
    const senderUser = record(origin.sender_user);
    const chat = record(origin.sender_chat) ?? record(origin.chat);
    if (senderUser) {
      return { type, from_name: userName(senderUser), from_username: text(senderUser.username, 32), date };
    }
    if (chat) {
      return { type, from_name: text(chat.title), from_username: text(chat.username, 32), date };
    }
    return { type, from_name: text(origin.sender_user_name), from_username: null, date };
  }
  const date = typeof message.forward_date === "number" ? message.forward_date : null;
  const user = record(message.forward_from);
  if (user) return { type: "user", from_name: userName(user), from_username: text(user.username, 32), date };
  const chat = record(message.forward_from_chat);
  if (chat) return { type: "chat", from_name: text(chat.title), from_username: text(chat.username, 32), date };
  return { type: "hidden_user", from_name: text(message.forward_sender_name), from_username: null, date };
}
