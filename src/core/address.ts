import type { Config } from "./config.js";
import { textHasWakeName } from "./names.js";
import type { AddressResult, TelegramEntity, TelegramMessage } from "./types.js";

export function messageText(message: TelegramMessage): string {
  return message.text ?? message.caption ?? "";
}

/**
 * Forum topic id, or null. Replies in a non-forum supergroup also carry
 * message_thread_id, but sendMessage only accepts it for real topics.
 */
export function topicThreadId(message: TelegramMessage): number | null {
  if (message.is_topic_message !== true) return null;
  return typeof message.message_thread_id === "number" ? message.message_thread_id : null;
}

/**
 * The human behind a message, or null. When sender_chat is set the message was
 * sent as a chat (anonymous admin, or a user posting as a channel) and `from`
 * is a placeholder account, so it must not match ALLOWLIST_USER_IDS.
 */
export function senderUser(message: TelegramMessage): TelegramMessage["from"] | undefined {
  return message.sender_chat ? undefined : message.from;
}

export function messageEntities(message: TelegramMessage): TelegramEntity[] {
  return message.entities ?? message.caption_entities ?? [];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface ParsedCommand {
  name: string;
  target: string | null;
  forThisBot: boolean;
}

export function parseCommand(
  text: string,
  entities: readonly TelegramEntity[],
  botUsername: string,
): ParsedCommand | null {
  const entity = entities.find((item) => item.type === "bot_command");
  let raw = "";
  if (entity && entity.offset === 0) {
    raw = text.slice(entity.offset, entity.offset + entity.length);
  } else {
    const match = /^\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]+)?/.exec(text);
    raw = match?.[0] ?? "";
  }
  if (!raw.startsWith("/")) return null;
  const body = raw.slice(1);
  const [nameRaw, targetRaw] = body.split("@");
  const name = (nameRaw ?? "").toLowerCase();
  if (!/^[a-z0-9_]{1,32}$/.test(name)) return null;
  const target = targetRaw ? targetRaw.toLowerCase() : null;
  const ours = botUsername.toLowerCase();
  const forThisBot = target === null || (ours.length > 0 && target === ours);
  return { name, target, forThisBot };
}

export function mentionsBot(
  text: string,
  entities: readonly TelegramEntity[],
  botUsername: string,
): boolean {
  const username = botUsername.toLowerCase();
  if (!username) return false;
  for (const entity of entities) {
    if (entity.type !== "mention") continue;
    const raw = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
    if (raw === `@${username}`) return true;
  }
  const pattern = new RegExp(`(?:^|\\s)@${escapeRegExp(username)}\\b`, "i");
  return pattern.test(text);
}

/**
 * @usernames that stand on their own, lowercased.
 * The character before @ must be the start of the text or not a letter, number,
 * or underscore, so user@yandex.ru is an email and not a mention.
 */
export function mentionedUsernames(text: string): string[] {
  const found = text.matchAll(/(?:^|[^\p{L}\p{N}_])@([A-Za-z0-9_]{1,32})(?![A-Za-z0-9_])/gu);
  return [...found].map((match) => (match[1] ?? "").toLowerCase()).filter((name) => name.length > 0);
}

/** A mention of a username in `peerUsernames`. Emails and other @handles do not count. */
export function mentionsOtherBot(text: string, peerUsernames: ReadonlySet<string>): boolean {
  if (peerUsernames.size === 0) return false;
  return mentionedUsernames(text).some((name) => peerUsernames.has(name));
}

/** Peer usernames and ids used to recognise another bot in a reply parent. */
export type PeerBotConfig = Pick<
  Config,
  "telegramBotUsername" | "telegramBotId" | "peerBotUsernames" | "peerBotIds"
>;

/** Reply target when the parent was sent by a bot, or by a known peer (Telegram sometimes omits is_bot). */
export function replyToBot(
  message: TelegramMessage,
  peers?: Pick<Config, "peerBotUsernames" | "peerBotIds">,
): { id: string; username: string | null } | null {
  const from = message.reply_to_message?.from;
  if (!from) return null;
  const username = from.username?.toLowerCase() ?? null;
  const knownPeer = Boolean(
    peers && (
      (username && peers.peerBotUsernames.has(username)) ||
      peers.peerBotIds.has(String(from.id))
    ),
  );
  if (from.is_bot !== true && !knownPeer) return null;
  return { id: String(from.id), username: from.username ?? null };
}

export function isReplyToOtherBot(message: TelegramMessage, config: PeerBotConfig): boolean {
  return replyToBot(message, config) !== null && !isReplyToBot(message, config);
}

export function isReplyToBot(
  message: TelegramMessage,
  config: Pick<Config, "telegramBotUsername" | "telegramBotId">,
): boolean {
  const from = message.reply_to_message?.from;
  if (!from) return false;
  if (config.telegramBotId && String(from.id) === config.telegramBotId) return true;
  const username = from.username?.toLowerCase();
  const ours = config.telegramBotUsername.toLowerCase();
  return Boolean(username && ours && username === ours);
}

export function classifyAddress(
  message: TelegramMessage,
  config: Pick<Config, "telegramBotUsername" | "telegramBotId" | "wakeCommands" | "wakeNames" | "wakeAllNames">,
): AddressResult {
  const text = messageText(message);
  const entities = messageEntities(message);
  const command = parseCommand(text, entities, config.telegramBotUsername);
  const commandName = command?.forThisBot ? command.name : null;
  const configuredCommand = Boolean(commandName && config.wakeCommands.has(commandName));

  if (message.chat.type === "private") {
    return { addressed: true, how: "private", command: commandName };
  }

  // Existing paths keep their addressed_how. A spoken name is only the reason
  // when none of those matched.
  if (configuredCommand && commandName) {
    return { addressed: true, how: "command", command: commandName };
  }
  if (mentionsBot(text, entities, config.telegramBotUsername)) {
    return { addressed: true, how: "mention", command: commandName };
  }
  if (isReplyToBot(message, config)) {
    return { addressed: true, how: "reply", command: commandName };
  }
  if (textHasWakeName(text, config.wakeNames) || textHasWakeName(text, config.wakeAllNames)) {
    return { addressed: true, how: "name", command: commandName };
  }
  return { addressed: false, how: null, command: commandName };
}
