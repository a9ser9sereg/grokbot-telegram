import { truncateText } from "./text.js";
import type { AddressHow, ContextMessage, TelegramMessage, TelegramUser } from "./types.js";

/** One message's text/caption cap inside a burst. */
export const BURST_MESSAGE_TEXT_LIMIT = 4000;
/**
 * Characters of message text kept across one burst. Durable Object values are
 * limited to 128 KiB, so the burst (and the transcript beside it) must stay under that.
 */
export const BURST_TEXT_BUDGET = 30_000;
const MIN_ITEM_TEXT = 300;

/**
 * Owner bursts. A person who sends a task as several messages (text, then a
 * handful of forwards and files) means one request. The bridge waits for a
 * short quiet window after the last message and wakes the routine once, with
 * every message of the burst in order.
 *
 * This file is the pure part: given the stored state and one arriving message,
 * decide what the burst looks like now. The Store runs it atomically (inside
 * the chat's Durable Object on Workers), so concurrent webhooks cannot split
 * or double a burst. Each bridge keeps its own bursts and decides from its own
 * view of the shared transcript, so all bridges reach the same answer.
 */
export interface BurstItem {
  update_id: number;
  /** Trimmed copy of the message (text and caption capped, no entities). */
  message: TelegramMessage;
  forwarded: boolean;
}

export interface Burst {
  id: string;
  openedAt: number;
  /** The burst may fire from this time on. Moves out as messages arrive, never past openedAt + maxMs. */
  readyAt: number;
  /** No more messages join. It is waiting to fire. */
  closed: boolean;
  /**
   * mine: this bridge answers it. pending: only forwards so far and nobody
   * is in focus, so the first typed message decides (and if it never comes,
   * nobody answers).
   */
  side: "mine" | "pending";
  /** A typed (non-forwarded) message decided the side, not just the focus. */
  typed: boolean;
  how: AddressHow | null;
  command: string | null;
  /** Typing/reaction wake id, reserved when the burst became "mine". */
  wakeId: string | null;
  /** Transcript from before the first message. */
  shortTerm: ContextMessage[];
  items: BurstItem[];
}

export interface BurstConfig {
  windowMs: number;
  maxMs: number;
  maxMessages: number;
}

export interface BurstState {
  open: Burst | null;
  /** Message ids already added, newest last. Catches a message redelivered under another update_id. */
  seen: number[];
}

/** What the arriving message means for this bridge. null for a forward: it never decides. */
export interface BurstDecision {
  mine: boolean;
  /** A name, mention, command or reply, as opposed to focus or ambient. */
  explicit: boolean;
  how: AddressHow | null;
  command: string | null;
}

export interface BurstJoin {
  item: BurstItem;
  decision: BurstDecision | null;
  /** For a forward: who is in focus right now. */
  focus: "self" | "other" | null;
  shortTerm: ContextMessage[];
}

export interface BurstOutcome {
  kind: "opened" | "joined" | "duplicate" | "ignored" | "discarded";
  burstId: string | null;
  /** The burst turned "mine" with this message: start the reaction and typing. */
  becameMine: boolean;
  wakeId: string | null;
  /** The message that carries the reaction: the first of the burst. */
  reactionMessageId: number | null;
  /** A reaction/typing that was started for this wake must be stopped. */
  cancelWakeId: string | null;
  /** Bursts this message closed. Each is ready to fire; make sure a waiter picks it up. */
  closedIds: string[];
}

export type BurstClaim =
  | { kind: "fired"; burst: Burst }
  | { kind: "wait"; readyAt: number }
  | { kind: "gone" };

const SEEN_LIMIT = 64;

const NONE: BurstOutcome = {
  kind: "ignored",
  burstId: null,
  becameMine: false,
  wakeId: null,
  reactionMessageId: null,
  cancelWakeId: null,
  closedIds: [],
};

const MEDIA_KEYS = ["sticker", "video", "document", "voice", "audio", "animation", "video_note"] as const;
const FILE_META = ["file_id", "file_size", "file_name", "mime_type", "width", "height", "duration"] as const;

function slim(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const record = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of FILE_META) if (record[key] !== undefined) out[key] = record[key];
  return out;
}

function slimUser(user: TelegramUser | undefined): TelegramUser | undefined {
  if (!user) return undefined;
  const out: TelegramUser = { id: user.id };
  if (user.is_bot !== undefined) out.is_bot = user.is_bot;
  if (user.first_name !== undefined) out.first_name = user.first_name;
  if (user.last_name !== undefined) out.last_name = user.last_name;
  if (user.username !== undefined) out.username = user.username;
  return out;
}

/**
 * What a burst keeps of a message: identity, text, forward cues and file
 * metadata. Entities and everything else are dropped, so a burst stays small.
 */
export function trimMessage(message: TelegramMessage, parent?: TelegramMessage): TelegramMessage {
  const nested = parent !== undefined;
  // A replied-to message always has its chat in Telegram's payload; fall back to the parent's anyway.
  const chat = message.chat ?? parent?.chat;
  const out: TelegramMessage = {
    message_id: message.message_id,
    chat: {
      id: chat.id,
      type: chat.type,
      ...(chat.title !== undefined ? { title: chat.title } : {}),
      ...(chat.username !== undefined ? { username: chat.username } : {}),
    },
  };
  const from = slimUser(message.from);
  if (from) out.from = from;
  if (message.sender_chat) out.sender_chat = { id: message.sender_chat.id, type: message.sender_chat.type };
  if (message.date !== undefined) out.date = message.date;
  const limit = nested ? 1000 : BURST_MESSAGE_TEXT_LIMIT;
  if (message.text !== undefined) out.text = truncateText(message.text, limit);
  if (message.caption !== undefined) out.caption = truncateText(message.caption, limit);
  if (message.message_thread_id !== undefined) out.message_thread_id = message.message_thread_id;
  if (message.is_topic_message !== undefined) out.is_topic_message = message.is_topic_message;
  if (message.forward_origin !== undefined) out.forward_origin = message.forward_origin;
  if (message.forward_date !== undefined) out.forward_date = message.forward_date;
  if (message.forward_from) out.forward_from = slimUser(message.forward_from) as TelegramUser;
  if (message.forward_from_chat) {
    out.forward_from_chat = {
      id: message.forward_from_chat.id,
      type: message.forward_from_chat.type,
      ...(message.forward_from_chat.title !== undefined ? { title: message.forward_from_chat.title } : {}),
      ...(message.forward_from_chat.username !== undefined ? { username: message.forward_from_chat.username } : {}),
    };
  }
  if (message.forward_sender_name !== undefined) out.forward_sender_name = message.forward_sender_name;
  if (Array.isArray(message.photo)) out.photo = message.photo.slice(0, 6).map(slim);
  if (typeof message.media_group_id === "string" && message.media_group_id) out.media_group_id = message.media_group_id;
  for (const key of MEDIA_KEYS) if (message[key]) out[key] = slim(message[key]);
  for (const key of ["contact", "location", "poll"] as const) if (message[key]) out[key] = {};
  if (!nested && message.reply_to_message) out.reply_to_message = trimMessage(message.reply_to_message, message);
  if (!nested && typeof message.quote?.text === "string") {
    out.quote = { text: truncateText(message.quote.text, 1000) };
  }
  return out;
}

function textChars(message: TelegramMessage): number {
  return (message.text?.length ?? 0) + (message.caption?.length ?? 0) +
    (message.quote?.text?.length ?? 0) +
    (message.reply_to_message ? textChars(message.reply_to_message) : 0);
}

/** The new message, with its text shortened if the burst's text budget is spent. */
function withinBudget(items: readonly BurstItem[], item: BurstItem): BurstItem {
  const used = items.reduce((sum, existing) => sum + textChars(existing.message), 0);
  const remaining = Math.max(MIN_ITEM_TEXT, BURST_TEXT_BUDGET - used);
  if (textChars(item.message) <= remaining) return item;
  const message = { ...item.message };
  if (message.text !== undefined) message.text = truncateText(message.text, remaining);
  if (message.caption !== undefined) message.caption = truncateText(message.caption, remaining);
  if (message.quote?.text) message.quote = { text: truncateText(message.quote.text, remaining) };
  if (message.reply_to_message) {
    const reply = { ...message.reply_to_message };
    delete reply.text;
    delete reply.caption;
    message.reply_to_message = reply;
  }
  return { ...item, message };
}

export function emptyBurstState(): BurstState {
  return { open: null, seen: [] };
}

export function applyBurstAdd(
  previous: BurstState,
  join: BurstJoin,
  now: number,
  config: BurstConfig,
  ids: { burst: string; wake: string },
): { state: BurstState; closed: Burst[]; outcome: BurstOutcome } {
  const result = addToBurst(previous, join, now, config, ids);
  return { ...result, outcome: { ...result.outcome, closedIds: result.closed.map((burst) => burst.id) } };
}

function addToBurst(
  previous: BurstState,
  join: BurstJoin,
  now: number,
  config: BurstConfig,
  ids: { burst: string; wake: string },
): { state: BurstState; closed: Burst[]; outcome: BurstOutcome } {
  const messageId = join.item.message.message_id;
  const seen = previous.seen;
  if (seen.includes(messageId) || previous.open?.items.some((item) => item.message.message_id === messageId)) {
    return { state: previous, closed: [], outcome: { ...NONE, kind: "duplicate" } };
  }
  let open = previous.open ? structuredClone(previous.open) : null;
  const closed: Burst[] = [];
  const close = (burst: Burst): void => {
    burst.closed = true;
    burst.readyAt = Math.min(burst.readyAt, now);
    closed.push(burst);
  };
  // The window already ran out, or the burst is full: it fires on its own, this message starts afresh.
  if (open && (now >= open.readyAt || open.items.length >= config.maxMessages)) {
    close(open);
    open = null;
  }

  const remember = (state: BurstState): BurstState => ({
    open: state.open,
    seen: [...seen, messageId].slice(-SEEN_LIMIT),
  });
  const decision = join.decision;

  if (!decision) {
    // A forward never decides the addressee and never resets focus.
    if (open) {
      extend(open, join, now, config);
      return finish(remember({ open, seen }), closed, "joined", open, false, null);
    }
    if (join.focus === "other") return { state: previous, closed, outcome: { ...NONE } };
    const mine = join.focus === "self";
    const fresh = openBurst(join, now, config, ids, mine ? "mine" : "pending", false, mine ? "ambient" : null, null);
    return finish(remember({ open: fresh, seen }), closed, "opened", fresh, mine, null);
  }

  if (!open) {
    if (!decision.mine) return { state: previous, closed, outcome: { ...NONE } };
    const fresh = openBurst(join, now, config, ids, "mine", true, decision.how, decision.command);
    return finish(remember({ open: fresh, seen }), closed, "opened", fresh, true, null);
  }

  if (open.side === "pending") {
    if (!decision.mine) {
      // The owner turned to somebody else after forwarding: the forwards were theirs.
      return {
        state: { open: null, seen: [...seen, messageId, ...open.items.map((item) => item.message.message_id)].slice(-SEEN_LIMIT) },
        closed,
        outcome: { ...NONE, kind: "discarded", burstId: open.id },
      };
    }
    extend(open, join, now, config);
    decide(open, decision, ids.wake);
    // The reaction and typing start now, on the first message of the burst.
    return finish(remember({ open, seen }), closed, "joined", open, true, null);
  }

  // open.side === "mine"
  if (!open.typed) {
    // Mine only because of focus. A typed line decides it properly.
    if (!decision.mine && decision.explicit) {
      const wakeId = open.wakeId;
      return {
        state: { open: null, seen: [...seen, messageId, ...open.items.map((item) => item.message.message_id)].slice(-SEEN_LIMIT) },
        closed,
        outcome: { ...NONE, kind: "discarded", burstId: open.id, cancelWakeId: wakeId },
      };
    }
    extend(open, join, now, config);
    if (decision.mine) {
      open.typed = true;
      open.how = decision.how;
      open.command = decision.command;
    }
    return finish(remember({ open, seen }), closed, "joined", open, false, null);
  }

  if (!decision.mine && decision.explicit) {
    // Addressed to someone else: this burst ends here, and the new message is not ours.
    close(open);
    return {
      state: { open: null, seen: [...seen, messageId].slice(-SEEN_LIMIT) },
      closed,
      outcome: { ...NONE, kind: "ignored" },
    };
  }
  extend(open, join, now, config);
  return finish(remember({ open, seen }), closed, "joined", open, false, null);
}

function openBurst(
  join: BurstJoin,
  now: number,
  config: BurstConfig,
  ids: { burst: string; wake: string },
  side: "mine" | "pending",
  typed: boolean,
  how: AddressHow | null,
  command: string | null,
): Burst {
  return {
    id: ids.burst,
    openedAt: now,
    readyAt: now + config.windowMs,
    closed: false,
    side,
    typed,
    how,
    command,
    wakeId: side === "mine" ? ids.wake : null,
    shortTerm: join.shortTerm,
    items: [withinBudget([], join.item)],
  };
}

function extend(open: Burst, join: BurstJoin, now: number, config: BurstConfig): void {
  open.items.push(withinBudget(open.items, join.item));
  open.readyAt = Math.min(now + config.windowMs, open.openedAt + config.maxMs);
}

function decide(open: Burst, decision: BurstDecision, wakeId: string): void {
  open.side = "mine";
  open.typed = true;
  open.how = decision.how;
  open.command = decision.command;
  open.wakeId = wakeId;
}

function finish(
  state: BurstState,
  closed: Burst[],
  kind: BurstOutcome["kind"],
  burst: Burst,
  becameMine: boolean,
  cancelWakeId: string | null,
): { state: BurstState; closed: Burst[]; outcome: BurstOutcome } {
  return {
    state,
    closed,
    outcome: {
      kind,
      burstId: burst.id,
      becameMine,
      wakeId: burst.wakeId,
      reactionMessageId: burst.items[0]?.message.message_id ?? null,
      cancelWakeId,
      closedIds: [],
    },
  };
}

/** Evaluate a waiter's claim. Closed bursts are checked first, then the open one. */
export function evaluateClaim(open: Burst | null, closed: Burst | null, burstId: string, now: number): BurstClaim {
  if (closed && closed.id === burstId) return { kind: "fired", burst: closed };
  if (open && open.id === burstId) {
    if (now >= open.readyAt) return { kind: "fired", burst: open };
    return { kind: "wait", readyAt: open.readyAt };
  }
  return { kind: "gone" };
}
