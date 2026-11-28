import { messageEntities, messageText, parseCommand } from "./address.js";
import type { TelegramMessage } from "./types.js";

/** Reaction put on the owner's reset message. Allowed by Telegram's reaction list. */
export const RESET_REACTION = "👌";

const RESET_PHRASES = ["начнем с нуля", "новый диалог", "с чистого листа"];
const RESET_PHRASE_MAX_LENGTH = 40;

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Owner reset: "/new" (to any bot, so "/new@any_bot" too) or a short message
 * that is the phrase «начнём с нуля», «новый диалог» or «с чистого листа». The
 * caller checks the sender is the owner. A long message that merely contains
 * the words is a normal message.
 */
export function isResetRequest(message: TelegramMessage, botUsername: string): boolean {
  const text = messageText(message);
  if (!text) return false;
  const command = parseCommand(text, messageEntities(message), botUsername);
  if (command) return command.name === "new";
  const plain = normalize(text);
  if (plain.length > RESET_PHRASE_MAX_LENGTH) return false;
  return RESET_PHRASES.some((phrase) => plain.includes(phrase));
}
