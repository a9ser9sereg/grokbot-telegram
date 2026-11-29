import {
  classifyAddress,
  isReplyToBot,
  isReplyToOtherBot,
  mentionedUsernames,
  mentionsOtherBot,
  messageText,
  senderUser,
} from "./address.js";
import type { Config } from "./config.js";
import { isForwarded } from "./forward.js";
import { foldName, textHasWakeName } from "./names.js";
import type { TranscriptEntry } from "./transcript.js";
import type { AddressHow, PublicUser, TelegramMessage } from "./types.js";

/**
 * Which bridge should answer an owner message that names nobody.
 *
 * "self" means this bot is the current conversation. "other" means a sibling is,
 * and this bridge stays silent. null means there is no single conversation, so
 * every bridge wakes. The input is the transcript from before the message
 * being decided, so three bridges with the same history decide the same way.
 */
export type FocusSide = "self" | "other";

export interface WakeDecision {
  addressed: boolean;
  how: AddressHow | null;
  command: string | null;
  /** Set when the message is dropped. Never carries message text. */
  silence: "not_addressed" | "addressed_elsewhere" | "focus_elsewhere" | null;
}

type FocusConfig = Pick<
  Config,
  | "telegramBotUsername"
  | "telegramBotId"
  | "wakeCommands"
  | "wakeNames"
  | "wakeAllNames"
  | "peerWakeNames"
  | "peerBotUsernames"
  | "peerBotIds"
  | "wakeOnAnyFrom"
  | "focusWindowSeconds"
  | "botDisplayName"
>;

export function resolveWake(
  message: TelegramMessage,
  config: FocusConfig,
  preceding: readonly TranscriptEntry[] | null,
): WakeDecision {
  if (isForwarded(message) && isAmbientSpeaker(message, config)) {
    // A forward carries someone else's words. It takes the conversation's current addressee and
    // never names one, so it cannot wake every bridge by itself.
    const focus = forwardFocus(message, config, preceding);
    if (focus === "self") return { addressed: true, how: "ambient", command: null, silence: null };
    return { addressed: false, how: null, command: null, silence: focus === "other" ? "focus_elsewhere" : "not_addressed" };
  }
  const explicit = classifyAddress(message, config);
  if (explicit.how !== "private" && explicit.how !== "mention" && explicit.how !== "command" &&
      mentionsOtherBot(messageText(message), config.peerBotUsernames)) {
    return { addressed: false, how: null, command: explicit.command, silence: "addressed_elsewhere" };
  }
  if (explicit.addressed && explicit.how) {
    return { addressed: true, how: explicit.how, command: explicit.command, silence: null };
  }
  // Telegram may omit `from` on a reply parent this bot has already stored.
  if (replyToSelfInHistory(message, config, preceding)) {
    return { addressed: true, how: "reply", command: explicit.command, silence: null };
  }
  if (directedElsewhere(message, config, preceding)) {
    return { addressed: false, how: null, command: explicit.command, silence: "addressed_elsewhere" };
  }
  if (!isAmbientSpeaker(message, config)) {
    return { addressed: false, how: null, command: explicit.command, silence: "not_addressed" };
  }
  // No shared history: the owner wakes every bridge. Focus needs the transcript.
  if (preceding === null) {
    return { addressed: true, how: "ambient", command: explicit.command, silence: null };
  }
  const focus = conversationFocus(preceding, config, message.date ?? null);
  if (focus === "other") {
    return { addressed: false, how: null, command: explicit.command, silence: "focus_elsewhere" };
  }
  return { addressed: true, how: "ambient", command: explicit.command, silence: null };
}

/** Who an owner's forwarded message belongs to: whoever has the conversation, or null. */
export function forwardFocus(
  message: TelegramMessage,
  config: FocusConfig,
  preceding: readonly TranscriptEntry[] | null,
): FocusSide | null {
  if (preceding === null) return null;
  return conversationFocus(preceding, config, message.date ?? null);
}

export function conversationFocus(
  preceding: readonly TranscriptEntry[],
  config: FocusConfig,
  nowSec: number | null,
): FocusSide | null {
  const prev = lastOwnerMessage(preceding, config);
  if (!prev) return null;
  const addressed = addressOf(prev, config);
  if (addressed === "all") return null;
  const laterBots = preceding.filter((item) =>
    item.message_id > prev.message_id && item.from?.is_bot === true && item.from);
  if (addressed === "self" || addressed === "other") {
    // The owner's line starts the window. A later reply from that side keeps it open.
    const side = laterBots.filter((item) => item.from && isSelfBot(item.from, config) === (addressed === "self"));
    if (!withinWindow(latestDate(prev, side), nowSec, config.focusWindowSeconds)) return null;
    return addressed;
  }
  const speakers = new Set(laterBots.map((item) => (item.from ? botKey(item.from) : "bot:unknown")));
  if (speakers.size !== 1) return null;
  const reply = laterBots.at(-1);
  if (!reply?.from) return null;
  if (!withinWindow(latestDate(prev, laterBots), nowSec, config.focusWindowSeconds)) return null;
  return isSelfBot(reply.from, config) ? "self" : "other";
}

function lastOwnerMessage(preceding: readonly TranscriptEntry[], config: FocusConfig): TranscriptEntry | null {
  for (let index = preceding.length - 1; index >= 0; index -= 1) {
    const item = preceding[index];
    if (!item?.from || item.from.is_bot) continue;
    // Forwards never steer: the line before them still sets the focus.
    if (item.forwarded) continue;
    if (config.wakeOnAnyFrom.has(item.from.id)) return item;
  }
  return null;
}

/** How the owner's earlier line was aimed, recomputed from its text and reply cue. */
function addressOf(entry: TranscriptEntry, config: FocusConfig): "all" | "self" | "other" | "none" {
  const ownName = textHasWakeName(entry.text, config.wakeNames);
  const peerName = textHasWakeName(entry.text, config.peerWakeNames);
  const names = mentionedUsernames(entry.text);
  const ours = config.telegramBotUsername.toLowerCase();
  const mentionedUs = Boolean(ours && names.includes(ours));
  const mentionedOther = names.some((name) => name !== ours && config.peerBotUsernames.has(name));
  const replySelf = replyCueIsSelf(entry, config);
  const replyOther = replyCueIsOther(entry, config);
  if (mentionedUs) return "self";
  if (mentionedOther) return "other";
  if (textHasWakeName(entry.text, config.wakeAllNames)) return "all";
  if (ownName || replySelf) return "self";
  if (peerName || replyOther) return "other";
  return "none";
}

function replyCueIsSelf(entry: TranscriptEntry, config: FocusConfig): boolean {
  if (config.telegramBotId && entry.reply_to_bot_id === config.telegramBotId) return true;
  const ours = config.telegramBotUsername.toLowerCase();
  return Boolean(ours && entry.reply_to_bot_username?.toLowerCase() === ours);
}

function replyCueIsOther(entry: TranscriptEntry, config: FocusConfig): boolean {
  if (!entry.reply_to_bot_id && !entry.reply_to_bot_username) return false;
  return !replyCueIsSelf(entry, config);
}

function directedElsewhere(
  message: TelegramMessage,
  config: FocusConfig,
  preceding: readonly TranscriptEntry[] | null,
): boolean {
  const text = messageText(message);
  if (textHasWakeName(text, config.peerWakeNames)) return true;
  if (mentionsOtherBot(text, config.peerBotUsernames)) return true;
  if (isReplyToOtherBot(message, config)) return true;
  // Telegram may omit from or is_bot on a reply parent that this bot never received.
  // If the parent id is already in the transcript as another bot's line, stay silent.
  return replyToPeerInHistory(message, config, preceding);
}

function replyToSelfInHistory(
  message: TelegramMessage,
  config: FocusConfig,
  preceding: readonly TranscriptEntry[] | null,
): boolean {
  const parent = parentFromHistory(message, preceding);
  return Boolean(parent?.from && isSelfBot(parent.from, config));
}

/** True when reply_to_message points at a sibling bot's line in the shared history. */
export function replyToPeerInHistory(
  message: TelegramMessage,
  config: FocusConfig,
  preceding: readonly TranscriptEntry[] | null,
): boolean {
  if (isReplyToBot(message, config)) return false;
  const parent = parentFromHistory(message, preceding);
  if (!parent?.from?.is_bot) return false;
  return !isSelfBot(parent.from, config);
}

function parentFromHistory(
  message: TelegramMessage,
  preceding: readonly TranscriptEntry[] | null,
): TranscriptEntry | null {
  const parentId = message.reply_to_message?.message_id;
  if (typeof parentId !== "number" || !preceding) return null;
  return preceding.find((item) => item.message_id === parentId) ?? null;
}

function isAmbientSpeaker(message: TelegramMessage, config: FocusConfig): boolean {
  if (message.chat.type !== "group" && message.chat.type !== "supergroup") return false;
  const speaker = senderUser(message);
  if (!speaker || speaker.is_bot) return false;
  return config.wakeOnAnyFrom.has(String(speaker.id));
}

function isSelfBot(from: PublicUser, config: FocusConfig): boolean {
  if (!from.is_bot) return false;
  if (config.telegramBotId && from.id === config.telegramBotId) return true;
  const ours = config.telegramBotUsername.toLowerCase();
  if (ours && from.username?.toLowerCase() === ours) return true;
  if (config.botDisplayName && from.first_name && foldName(from.first_name) === foldName(config.botDisplayName)) return true;
  return false;
}

function botKey(from: PublicUser): string {
  if (from.id && from.id !== "bot") return `id:${from.id}`;
  if (from.username) return `user:${from.username.toLowerCase()}`;
  if (from.first_name) return `name:${foldName(from.first_name)}`;
  return "bot:unknown";
}

function latestDate(prev: TranscriptEntry, replies: readonly TranscriptEntry[]): number | null {
  const dates = [prev.date, ...replies.map((item) => item.date)].filter((date): date is number => typeof date === "number");
  if (dates.length === 0) return null;
  return Math.max(...dates);
}

function withinWindow(anchor: number | null, nowSec: number | null, windowSeconds: number): boolean {
  if (anchor === null || nowSec === null) return true;
  return nowSec - anchor <= windowSeconds;
}
