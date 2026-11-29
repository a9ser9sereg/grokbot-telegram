import type { Config } from "./config.js";
import { CONTEXT_MAX_AGE_SECONDS, chatIdFromScope } from "./store.js";
import { cleanLabel, cleanText } from "./text.js";
import type { ContextMessage, PublicUser } from "./types.js";
import { CONTEXT_TEXT_LIMIT } from "./payload.js";
import { isFileId, type FileKind, type FileRef } from "./files.js";
import type { StoredFileRef } from "./types.js";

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

/**
 * A stored line. Reply cues are how a later focus decision sees "replied to
 * that bot". They are not part of the wake payload; short_term is re-cleaned
 * down to ContextMessage.
 */
export interface TranscriptEntry extends ContextMessage {
  reply_to_bot_id?: string;
  reply_to_bot_username?: string;
  /** The line was forwarded from elsewhere. It never counts as the owner steering the conversation. */
  forwarded?: boolean;
}

export interface TranscriptRecord {
  /** Lines from before this message, capped for short_term. */
  prior: ContextMessage[];
  /**
   * The same history, up to the full buffer. Rows appended after this message
   * was first stored (a sibling reply) are left out, so every bridge focuses
   * from the state before this message.
   */
  preceding: TranscriptEntry[];
}

export interface Transcript {
  /**
   * Store `message` and return the window from before it.
   * `limit` caps `prior`. The stored window and `preceding` are at most
   * {@link TRANSCRIPT_LIMIT}.
   */
  push(scopeKey: string, message: TranscriptEntry, limit: number): Promise<TranscriptRecord>;
  /**
   * Owner reset: forget every line of this chat up to and including
   * `floorMessageId`, and ignore anything at or below it from now on (a late
   * delivery of an older message). `applied` is true for the one call that
   * moved the floor; later sibling calls are no-ops.
   */
  reset(scopeKey: string, floorMessageId: number): Promise<{ applied: boolean }>;
}


const FILE_KINDS = new Set(["photo", "document", "video", "audio", "voice", "animation", "video_note", "sticker"]);

function normalizeStoredFile(value: unknown): FileRef | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<StoredFileRef>;
  if (!isFileId(raw.file_id)) return null;
  if (typeof raw.kind !== "string" || !FILE_KINDS.has(raw.kind)) return null;
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  const str = (v: unknown, max: number) => {
    const cleaned = cleanLabel(typeof v === "string" ? v : undefined, max);
    return cleaned ? cleaned : null;
  };
  return {
    kind: raw.kind as FileKind,
    file_id: raw.file_id,
    size: num(raw.size),
    file_name: str(raw.file_name, 128),
    mime_type: str(raw.mime_type, 100),
    width: num(raw.width),
    height: num(raw.height),
    duration: num(raw.duration),
  };
}

function normalizeStoredFiles(value: unknown): FileRef[] {
  if (!Array.isArray(value)) return [];
  const out: FileRef[] = [];
  for (const item of value) {
    const ref = normalizeStoredFile(item);
    if (ref) out.push(ref);
    if (out.length >= 8) break;
  }
  return out;
}

export function normalizeTranscriptMessage(value: unknown): TranscriptEntry | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<TranscriptEntry>;
  if (typeof raw.message_id !== "number" || !Number.isSafeInteger(raw.message_id)) return null;
  const text = cleanText(typeof raw.text === "string" ? raw.text : "", CONTEXT_TEXT_LIMIT);
  if (!text) return null;
  const entry: TranscriptEntry = {
    message_id: raw.message_id,
    text,
    date: typeof raw.date === "number" && Number.isFinite(raw.date) ? Math.trunc(raw.date) : null,
    message_thread_id: typeof raw.message_thread_id === "number" && Number.isSafeInteger(raw.message_thread_id)
      ? raw.message_thread_id
      : null,
    from: normalizeUser(raw.from),
  };
  if (typeof raw.in_reply_to_message_id === "number" && Number.isSafeInteger(raw.in_reply_to_message_id)) {
    entry.in_reply_to_message_id = raw.in_reply_to_message_id;
  }
  if (raw.forwarded === true) entry.forwarded = true;
  if (typeof raw.reply_to_bot_id === "string" && /^[0-9]{1,20}$/.test(raw.reply_to_bot_id)) {
    entry.reply_to_bot_id = raw.reply_to_bot_id;
  }
  const replyUser = cleanLabel(typeof raw.reply_to_bot_username === "string" ? raw.reply_to_bot_username : undefined, 32);
  if (replyUser) entry.reply_to_bot_username = replyUser;
  const files = normalizeStoredFiles(raw.files);
  if (files.length > 0) entry.files = files;
  if (typeof raw.media_group_id === "string" && raw.media_group_id.length > 0 && raw.media_group_id.length <= 128) {
    entry.media_group_id = raw.media_group_id;
  }
  return entry;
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
  previous: readonly TranscriptEntry[],
  incoming: TranscriptEntry,
  limit: number,
): { prior: TranscriptEntry[]; preceding: TranscriptEntry[]; next: TranscriptEntry[] } {
  const stored = previous
    .map((item) => normalizeTranscriptMessage(item))
    .filter((item): item is TranscriptEntry => item !== null)
    .slice(-TRANSCRIPT_LIMIT);
  const message = normalizeTranscriptMessage(incoming);
  const returnLimit = clampLimit(limit);
  if (!message) {
    return { prior: stored.slice(-returnLimit), preceding: stored, next: stored };
  }

  const cutoff = message.date === null ? null : message.date - CONTEXT_MAX_AGE_SECONDS;
  const fresh = (items: readonly TranscriptEntry[]) => items.filter((item) =>
    cutoff === null || item.date === null || item.date >= cutoff);

  const index = stored.findIndex((item) => item.message_id === message.message_id);
  if (index >= 0) {
    const replaced = stored.slice();
    replaced[index] = message;
    const aged = fresh(replaced);
    const at = aged.findIndex((item) => item.message_id === message.message_id);
    // Rows after this one were appended later (a sibling reply). Leave them
    // out so every bridge reads the history from before this message.
    const preceding = (at < 0 ? aged : aged.slice(0, at)).slice(-TRANSCRIPT_LIMIT);
    return { prior: preceding.slice(-returnLimit), preceding, next: aged.slice(-TRANSCRIPT_LIMIT) };
  }
  const aged = fresh(stored);
  const preceding = aged.slice(-TRANSCRIPT_LIMIT);
  const next = [...aged, message].slice(-TRANSCRIPT_LIMIT);
  return { prior: preceding.slice(-returnLimit), preceding, next };
}

export class MemoryTranscript implements Transcript {
  private readonly scopes = new Map<string, TranscriptEntry[]>();
  private readonly floors = new Map<string, number>();

  async reset(scopeKey: string, floorMessageId: number): Promise<{ applied: boolean }> {
    const chatId = chatIdFromScope(scopeKey);
    const prefix = `chat:${chatId}:thread:`;
    if ((this.floors.get(chatId) ?? 0) >= floorMessageId) return { applied: false };
    this.floors.set(chatId, floorMessageId);
    for (const [key, before] of this.scopes) {
      if (!key.startsWith(prefix)) continue;
      const after = before.filter(item => (item.in_reply_to_message_id ?? item.message_id) > floorMessageId);
      if (after.length) this.scopes.set(key, after);
      else this.scopes.delete(key);
    }
    return { applied: true };
  }

  async push(scopeKey: string, message: TranscriptEntry, limit: number): Promise<TranscriptRecord> {
    if ((message.in_reply_to_message_id ?? message.message_id) <= (this.floors.get(chatIdFromScope(scopeKey)) ?? 0)) {
      return { prior: [], preceding: [] };
    }
    const { prior, preceding, next } = applyTranscriptPush(this.scopes.get(scopeKey) ?? [], message, limit);
    this.scopes.delete(scopeKey);
    this.scopes.set(scopeKey, next);
    while (this.scopes.size > MAX_MEMORY_SCOPES) {
      const oldest = this.scopes.keys().next().value;
      if (oldest === undefined) break;
      this.scopes.delete(oldest);
    }
    return { prior, preceding };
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
