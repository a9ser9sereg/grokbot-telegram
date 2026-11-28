import type { Config } from "./config.js";
import { CONTEXT_MAX_AGE_SECONDS } from "./store.js";
import { cleanLabel, cleanText } from "./text.js";
import type { ContextMessage, PublicUser } from "./types.js";
import { CONTEXT_TEXT_LIMIT } from "./payload.js";

/**
 * Shared per-chat history for several bridges in one Telegram group.
 *
 * Telegram does not deliver one bot's messages to the others, so each bridge
 * writes the human lines it received and the lines it posted via /send.
 * Reading this back is how a wake's short_term can include the other bots.
 * Nothing here wakes a bot: wakes stay in the inbound path, and that path
 * drops every sender with is_bot set.
 *
 * The buffer is the last 20 messages, each at most 1000 characters. The same
 * message_id is one row, so three bridges recording one human message do not
 * triplicate it.
 */
export const TRANSCRIPT_LIMIT = 20;

const MAX_MEMORY_SCOPES = 1000;

export interface Transcript {
  /**
   * Store `message` and return the prior window, not including it.
   * `limit` caps how many prior lines come back. The stored window is always
   * at most {@link TRANSCRIPT_LIMIT}.
   */
  push(scopeKey: string, message: ContextMessage, limit: number): Promise<ContextMessage[]>;
}

export function normalizeTranscriptMessage(value: unknown): ContextMessage | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<ContextMessage>;
  if (typeof raw.message_id !== "number" || !Number.isSafeInteger(raw.message_id)) return null;
  const text = cleanText(typeof raw.text === "string" ? raw.text : "", CONTEXT_TEXT_LIMIT);
  if (!text) return null;
  return {
    message_id: raw.message_id,
    text,
    date: typeof raw.date === "number" && Number.isFinite(raw.date) ? Math.trunc(raw.date) : null,
    message_thread_id: typeof raw.message_thread_id === "number" && Number.isSafeInteger(raw.message_thread_id)
      ? raw.message_thread_id
      : null,
    from: normalizeUser(raw.from),
  };
}

/** A line this bridge posted, labelled with this bot's display name. */
export function botTranscriptEntry(options: {
  config: Pick<Config, "botDisplayName" | "telegramBotUsername" | "telegramBotId">;
  messageId: number;
  text: string;
  threadId: number | null;
  date: number;
}): ContextMessage | null {
  const label = options.config.botDisplayName || options.config.telegramBotUsername || "bot";
  return normalizeTranscriptMessage({
    message_id: options.messageId,
    text: options.text,
    date: options.date,
    message_thread_id: options.threadId,
    from: {
      id: options.config.telegramBotId || "bot",
      username: options.config.telegramBotUsername || null,
      first_name: label,
      last_name: null,
      is_bot: true,
    },
  });
}

/**
 * Pure buffer update. `prior` is what a wake should see. `next` is what to store.
 * A repeated message_id replaces its row in place.
 */
export function applyTranscriptPush(
  previous: readonly ContextMessage[],
  incoming: ContextMessage,
  limit: number,
): { prior: ContextMessage[]; next: ContextMessage[] } {
  const stored = previous
    .map((item) => normalizeTranscriptMessage(item))
    .filter((item): item is ContextMessage => item !== null)
    .slice(-TRANSCRIPT_LIMIT);
  const message = normalizeTranscriptMessage(incoming);
  const returnLimit = clampLimit(limit);
  if (!message) return { prior: stored.slice(-returnLimit), next: stored };

  const cutoff = message.date === null ? null : message.date - CONTEXT_MAX_AGE_SECONDS;
  const fresh = (items: readonly ContextMessage[]) => items.filter((item) =>
    cutoff === null || item.date === null || item.date >= cutoff);

  const index = stored.findIndex((item) => item.message_id === message.message_id);
  if (index >= 0) {
    const replaced = stored.slice();
    replaced[index] = message;
    const next = fresh(replaced).slice(-TRANSCRIPT_LIMIT);
    const prior = next.filter((item) => item.message_id !== message.message_id).slice(-returnLimit);
    return { prior, next };
  }
  const aged = fresh(stored);
  const next = [...aged, message].slice(-TRANSCRIPT_LIMIT);
  return { prior: aged.slice(-returnLimit), next };
}

export class MemoryTranscript implements Transcript {
  private readonly scopes = new Map<string, ContextMessage[]>();

  async push(scopeKey: string, message: ContextMessage, limit: number): Promise<ContextMessage[]> {
    const { prior, next } = applyTranscriptPush(this.scopes.get(scopeKey) ?? [], message, limit);
    this.scopes.delete(scopeKey);
    this.scopes.set(scopeKey, next);
    while (this.scopes.size > MAX_MEMORY_SCOPES) {
      const oldest = this.scopes.keys().next().value;
      if (oldest === undefined) break;
      this.scopes.delete(oldest);
    }
    return prior;
  }
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return TRANSCRIPT_LIMIT;
  return Math.min(TRANSCRIPT_LIMIT, Math.max(1, Math.floor(limit)));
}

function normalizeUser(value: unknown): PublicUser | null {
  if (!value || typeof value !== "object") return null;
  const user = value as Partial<PublicUser>;
  const id = typeof user.id === "string"
    ? user.id.trim()
    : typeof user.id === "number" && Number.isSafeInteger(user.id)
      ? String(user.id)
      : "";
  if (!id || id.length > 64) return null;
  return {
    id,
    username: cleanLabel(typeof user.username === "string" ? user.username : undefined, 32),
    first_name: cleanLabel(typeof user.first_name === "string" ? user.first_name : undefined),
    last_name: cleanLabel(typeof user.last_name === "string" ? user.last_name : undefined),
    is_bot: user.is_bot === true,
  };
}
