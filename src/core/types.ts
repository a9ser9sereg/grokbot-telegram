export const SCHEMA_VERSION = 2 as const;

export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";

export const TELEGRAM_TEXT_LIMIT = 4096;

export const DEFAULT_WAKE_COMMANDS = ["ask", "help"] as const;

/**
 * ReactionTypeEmoji values the Bot API reference allows. Compared without
 * U+FE0F, because the reference does not show variation selectors.
 */
export const TELEGRAM_REACTION_EMOJI: readonly string[] = [
  "❤", "👍", "👎", "🔥", "🥰", "👏", "😁", "🤔", "🤯", "😱", "🤬", "😢", "🎉", "🤩", "🤮", "💩",
  "🙏", "👌", "🕊", "🤡", "🥱", "🥴", "😍", "🐳", "❤‍🔥", "🌚", "🌭", "💯", "🤣", "⚡", "🍌", "🏆",
  "💔", "🤨", "😐", "🍓", "🍾", "💋", "🖕", "😈", "😴", "😭", "🤓", "👻", "👨‍💻", "👀", "🎃", "🙈",
  "😇", "😨", "🤝", "✍", "🤗", "🫡", "🎅", "🎄", "☃", "💅", "🤪", "🗿", "🆒", "💘", "🙉", "🦄",
  "😘", "💊", "🙊", "😎", "👾", "🤷‍♂", "🤷", "🤷‍♀", "😡",
];

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
}

export interface TelegramEntity {
  type: string;
  offset: number;
  length: number;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date?: number;
  text?: string;
  caption?: string;
  entities?: TelegramEntity[];
  caption_entities?: TelegramEntity[];
  message_thread_id?: number;
  is_topic_message?: boolean;
  is_automatic_forward?: boolean;
  is_from_offline?: boolean;
  via_bot?: TelegramUser;
  sender_chat?: TelegramChat;
  reply_to_message?: TelegramMessage;
  quote?: { text?: string };
  forward_origin?: unknown;
  forward_date?: number;
  forward_from?: TelegramUser;
  forward_from_chat?: TelegramChat;
  forward_sender_name?: string;
  migrate_to_chat_id?: number;
  migrate_from_chat_id?: number;
  photo?: unknown[];
  sticker?: unknown;
  video?: unknown;
  document?: unknown;
  voice?: unknown;
  audio?: unknown;
  animation?: unknown;
  video_note?: unknown;
  contact?: unknown;
  location?: unknown;
  poll?: unknown;
  media_group_id?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
  edited_channel_post?: TelegramMessage;
}

export interface PublicUser {
  id: string;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
  is_bot: boolean;
}

export interface StoredFileRef {
  kind: string;
  file_id: string;
  size: number | null;
  file_name: string | null;
  mime_type: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
}

export interface ContextMessage {
  message_id: number;
  text: string;
  date: number | null;
  message_thread_id: number | null;
  from: PublicUser | null;
  in_reply_to_message_id?: number;
  voice_text?: string;
  /**
   * Inbound file refs kept in the transcript so a later wake can sign
   * download URLs. Never copied into short_term as-is (file_id stays internal).
   */
  files?: StoredFileRef[];
  media_group_id?: string;
}

export interface ReplyTo {
  message_id: number;
  text: string;
  from: PublicUser | null;
  files: WakeFile[];
}

/** Where a forwarded message came from. Display names only; never an id. */
export interface ForwardOrigin {
  type: string;
  from_name: string | null;
  from_username: string | null;
  date: number | null;
}

/** One message of a burst, as the routine sees it. */
export interface BatchMessage {
  message_id: number;
  date: number | null;
  text: string;
  media: string[];
  files: WakeFile[];
  forward_origin: ForwardOrigin | null;
  reply_to_message_id: number | null;
  quoted_text?: string;
  /** Internal Naomi queue metadata for matching a retained transcription. */
  quoted_voice_file_id?: string;
  media_group_id?: string | null;
}

/**
 * Present when several owner messages were sent in a burst and arrive as one
 * wake. `message` is the first message that addressed this bot (or the first
 * one); `messages` holds all of them, oldest first, including that one.
 */
export interface WakeBatch {
  size: number;
  primary_message_id: number;
  messages: BatchMessage[];
  /** Messages left out because the payload size budget ran out. */
  omitted: number;
}

/**
 * Files the same sender sent earlier in this chat/topic, still inside the
 * focus window, that are not already on message or batch. Signed for this wake.
 */
export interface WakeRecentMedia {
  messages: BatchMessage[];
  omitted: number;
}

export interface WakeFile {
  kind: string;
  file_name: string | null;
  mime_type: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  /** GET with the reply token as bearer. Null when the file is over MAX_FILE_BYTES. */
  download_url: string | null;
  skipped: "too_large" | null;
}

export interface WakeReply {
  token: string;
  expires_at: string;
  wake_id: string;
  send_url: string;
  send_file_url: string;
  typing_stop_url: string;
  heartbeat_url: string;
  chat_id: string;
  message_thread_id: number | null;
}

export interface WakeEvent {
  schema_version: typeof SCHEMA_VERSION;
  untrusted_content_notice: string;
  idempotency_key: string;
  update_id: number;
  timestamp: string;
  edited: boolean;
  addressed_how: "private" | "mention" | "command" | "reply" | "name" | "ambient";
  command: string | null;
  chat: {
    id: string;
    type: string;
    title: string | null;
    username: string | null;
  };
  from: PublicUser | null;
  message: {
    message_id: number;
    text: string;
    date: number | null;
    message_thread_id: number | null;
    media: string[];
    /** Files on this message. Empty when there are none. Each download_url needs the reply token. */
    files: WakeFile[];
    reply_to: ReplyTo | null;
    /** Null unless the message was forwarded from somewhere else. */
    forward_origin: ForwardOrigin | null;
    media_group_id?: string | null;
  };
  /** Only present when the wake carries a burst of several messages. */
  batch?: WakeBatch;
  /**
   * Earlier files from the same sender in the focus window, not already on
   * message or batch. After batch in the JSON so a truncated body still has them
   * before short_term.
   */
  recent_media?: WakeRecentMedia;
  short_term: ContextMessage[];
  reply: WakeReply;
}

/** One wake inside a chat (and forum topic). Typing runs while a scope has any wake. */
export interface TypingWake {
  wakeId: string;
  /** The Telegram message that triggered the wake; the reaction target. */
  messageId: number | null;
  /** Emoji this wake set on `messageId` and must clear, or null when it owns no reaction. */
  reaction: string | null;
  /** Phase 3: keep a sendMessageDraft placeholder up (private chats only). */
  draft: boolean;
  draftAt: number | null;
  startedAt: number;
  leaseMs: number;
  leaseUntil: number;
  /** Hard ceiling: the lease is never extended past this. */
  deadline: number;
}

export interface TypingScope {
  scopeKey: string;
  chatId: string;
  threadId: number | null;
  refreshMs: number;
  wakes: Record<string, TypingWake>;
}

export interface TypingStart {
  scopeKey: string;
  chatId: string;
  threadId: number | null;
  refreshMs: number;
  wakeId: string;
  messageId: number | null;
  /** Emoji to set on `messageId`, or null for none. */
  reaction: string | null;
  draft: boolean;
  startedAt: number;
  leaseMs: number;
  deadline: number;
}

export interface ReplyClaims {
  v: 1;
  chat_id: string;
  thread_id: number | null;
  wake_id: string;
  exp: number;
  origin_message_id?: number;
}

export type AddressHow = WakeEvent["addressed_how"];

export interface AddressResult {
  addressed: boolean;
  how: AddressHow | null;
  command: string | null;
}
