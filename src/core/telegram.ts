import { isPlausibleBotToken } from "./config.js";
import { mayHaveBeenReceived } from "./http.js";

export interface SendMessageInput {
  chat_id: string;
  text: string;
  message_thread_id?: number;
  reply_to_message_id?: number;
  /** Telegram: "Sends the message silently. Users will receive a notification with no sound." */
  disable_notification?: boolean;
}

export interface SendFileInput {
  chat_id: string;
  bytes: Uint8Array;
  filename: string;
  mime_type: string;
  /** "photo" shows an inline picture and Telegram recompresses it. "document" keeps the bytes as they are. */
  as: "document" | "photo";
  caption?: string;
  message_thread_id?: number;
  reply_to_message_id?: number;
  disable_notification?: boolean;
}

export type FileInfoResult =
  | { ok: true; filePath: string; size: number | null }
  | { ok: false; description: string; status: number };

export type DownloadResult =
  | { ok: true; body: ReadableStream<Uint8Array>; contentLength: number | null }
  | { ok: false; description: string; status: number };

export type SendMessageResult =
  | { ok: true; messageId: number }
  | {
    ok: false;
    description: string;
    status: number;
    retryAfter?: number;
    /** Telegram may have posted it anyway (timeout, reset, 5xx, unreadable 200). Never resend. */
    ambiguous?: boolean;
  };

export type CallResult = { ok: true } | { ok: false; description: string; status: number };

export interface TelegramClient {
  sendMessage(input: SendMessageInput, active?: () => boolean): Promise<SendMessageResult>;
  /** sendDocument or sendPhoto, one multipart upload. Same retry and ambiguity rules as sendMessage. */
  sendFile(input: SendFileInput): Promise<SendMessageResult>;
  /** getFile: where Telegram holds a file. Bots can fetch files up to 20 MB. */
  getFile(fileId: string): Promise<FileInfoResult>;
  /** Streams the bytes from Telegram's file host. The bot token is in that URL, so never log it. */
  downloadFile(filePath: string): Promise<DownloadResult>;
  sendChatAction(input: {
    chat_id: string;
    message_thread_id?: number;
  }): Promise<boolean>;
  /**
   * Set one emoji reaction, or clear the bot's reaction with `emoji: null`
   * (an empty `reaction` list). Bots can set at most one reaction per message.
   */
  setMessageReaction(input: {
    chat_id: string;
    message_id: number;
    emoji: string | null;
  }): Promise<CallResult>;
  /** Private chats only. Empty text shows Telegram's "Thinking…" placeholder for up to 30 seconds. */
  sendMessageDraft(input: {
    chat_id: string;
    draft_id: number;
    message_thread_id?: number;
    text?: string;
  }): Promise<CallResult>;
}

export function telegramMethodUrl(token: string, method: string): string | null {
  if (!isPlausibleBotToken(token)) return null;
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(method)) return null;
  return `https://api.telegram.org/bot${token}/${method}`;
}

/** A file_path Telegram returns: letters, digits and a few separators, never absolute. */
const SAFE_FILE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,255}$/;

interface TelegramOk {
  ok: true;
  result?: { message_id?: number };
}

interface TelegramErr {
  ok: false;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

export function createTelegramClient(options: {
  token: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  maxRetryAfterMs?: number;
}): TelegramClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const maxRetries = options.maxRetries ?? 2;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? 5000;

  async function call(
    method: string,
    body: unknown,
    timeoutMs = 10_000,
  ): Promise<{ response: Response; json: unknown } | { error: string; ambiguous: boolean }> {
    const url = telegramMethodUrl(options.token, method);
    if (!url) return { error: "bot_token_not_configured", ambiguous: false };
    try {
      // A FormData body sets its own multipart content type and boundary.
      const response = await fetchImpl(url, {
        method: "POST",
        ...(body instanceof FormData ? {} : { headers: { "content-type": "application/json" } }),
        body: body instanceof FormData ? body : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        return { error: "telegram_redirect", ambiguous: false };
      }
      const json: unknown = await response.json().catch(() => null);
      return { response, json };
    } catch (err) {
      return { error: "telegram_unreachable", ambiguous: mayHaveBeenReceived(err) };
    }
  }

  /**
   * Only a 429 is retried: Telegram did not post the message. Anything that may
   * have posted it is not.
   */
  async function deliver(method: string, body: unknown, timeoutMs?: number, active?: () => boolean): Promise<SendMessageResult> {
    let attempt = 0;
    while (true) {
      if (active && !active()) return { ok: false, description: "send_expired", status: 409 };
      const result = await call(method, body, timeoutMs);
      if ("error" in result) {
        return result.ambiguous
          ? { ok: false, description: result.error, status: 0, ambiguous: true }
          : { ok: false, description: result.error, status: 0 };
      }
      const data = result.json as TelegramOk | TelegramErr | null;
      if (result.response.ok && data && data.ok === true) {
        const messageId = data.result?.message_id;
        return { ok: true, messageId: typeof messageId === "number" ? messageId : 0 };
      }
      const description = data && data.ok === false && data.description ? data.description : "telegram_error";
      const status = result.response.status;
      const retryAfter = data && data.ok === false ? data.parameters?.retry_after : undefined;
      const waitMs = Math.max(0, (retryAfter ?? 1) * 1000);
      // Only wait in-request for short limits. Retrying before retry_after just earns another 429.
      if (status === 429 && attempt < maxRetries && waitMs <= maxRetryAfterMs) {
        await sleep(waitMs);
        attempt += 1;
        continue;
      }
      const failure: SendMessageResult = { ok: false, description: description.slice(0, 300), status };
      if (status === 429 && typeof retryAfter === "number") failure.retryAfter = retryAfter;
      // A 5xx, or a 200 we could not read, can follow a message that was posted.
      if (status >= 500 || (result.response.ok && data === null)) failure.ambiguous = true;
      return failure;
    }
  }

  return {
    async sendMessage(input, active) {
      const payload: Record<string, unknown> = {
        chat_id: input.chat_id,
        text: input.text,
      };
      if (input.message_thread_id !== undefined) payload.message_thread_id = input.message_thread_id;
      if (input.disable_notification !== undefined) payload.disable_notification = input.disable_notification;
      if (input.reply_to_message_id !== undefined) {
        // If the original message was deleted, still deliver the answer.
        payload.reply_parameters = {
          message_id: input.reply_to_message_id,
          allow_sending_without_reply: true,
        };
      }
      return deliver("sendMessage", payload, undefined, active);
    },
    async sendFile(input) {
      const form = new FormData();
      form.set("chat_id", input.chat_id);
      if (input.message_thread_id !== undefined) form.set("message_thread_id", String(input.message_thread_id));
      if (input.disable_notification !== undefined) form.set("disable_notification", String(input.disable_notification));
      if (input.caption) form.set("caption", input.caption);
      if (input.reply_to_message_id !== undefined) {
        form.set("reply_parameters", JSON.stringify({
          message_id: input.reply_to_message_id,
          allow_sending_without_reply: true,
        }));
      }
      const field = input.as === "photo" ? "photo" : "document";
      form.set(field, new Blob([input.bytes as unknown as ArrayBuffer], { type: input.mime_type }), input.filename);
      return deliver(input.as === "photo" ? "sendPhoto" : "sendDocument", form, 60_000);
    },
    async getFile(fileId) {
      const result = await call("getFile", { file_id: fileId });
      if ("error" in result) return { ok: false, description: result.error, status: 0 };
      const data = result.json as { ok?: boolean; description?: string; result?: { file_path?: unknown; file_size?: unknown } } | null;
      const path = data?.result?.file_path;
      if (!result.response.ok || data?.ok !== true || typeof path !== "string" || !SAFE_FILE_PATH.test(path) || path.includes("..")) {
        return { ok: false, description: (data?.description ?? "telegram_error").slice(0, 200), status: result.response.status };
      }
      const size = data.result?.file_size;
      return { ok: true, filePath: path, size: typeof size === "number" && Number.isFinite(size) ? size : null };
    },
    async downloadFile(filePath) {
      if (!isPlausibleBotToken(options.token) || !SAFE_FILE_PATH.test(filePath) || filePath.includes("..")) {
        return { ok: false, description: "bad_file_path", status: 0 };
      }
      try {
        const response = await fetchImpl(`https://api.telegram.org/file/bot${options.token}/${filePath}`, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(60_000),
        });
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          return { ok: false, description: "telegram_redirect", status: response.status };
        }
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => undefined);
          return { ok: false, description: "telegram_error", status: response.status };
        }
        const declared = Number(response.headers.get("content-length"));
        return { ok: true, body: response.body, contentLength: Number.isFinite(declared) && declared >= 0 ? declared : null };
      } catch {
        return { ok: false, description: "telegram_unreachable", status: 0 };
      }
    },
    async sendChatAction(input) {
      const payload: Record<string, unknown> = {
        chat_id: input.chat_id,
        action: "typing",
      };
      if (input.message_thread_id !== undefined) payload.message_thread_id = input.message_thread_id;
      const result = await call("sendChatAction", payload);
      if ("error" in result) return false;
      const data = result.json as { ok?: boolean } | null;
      return result.response.ok && data?.ok === true;
    },
    async setMessageReaction(input) {
      return simpleCall("setMessageReaction", {
        chat_id: input.chat_id,
        message_id: input.message_id,
        reaction: input.emoji === null ? [] : [{ type: "emoji", emoji: input.emoji }],
        is_big: false,
      });
    },
    async sendMessageDraft(input) {
      // chat_id is documented as Integer here, not "Integer or String".
      const payload: Record<string, unknown> = {
        chat_id: Number(input.chat_id),
        draft_id: input.draft_id,
        text: input.text ?? "",
      };
      if (input.message_thread_id !== undefined) payload.message_thread_id = input.message_thread_id;
      return simpleCall("sendMessageDraft", payload);
    },
  };

  /** One attempt, no retries: these calls are cosmetic and must never hold up a reply. */
  async function simpleCall(method: string, body: unknown): Promise<CallResult> {
    const result = await call(method, body);
    if ("error" in result) return { ok: false, description: result.error, status: 0 };
    const data = result.json as TelegramOk | TelegramErr | null;
    if (result.response.ok && data && data.ok === true) return { ok: true };
    const description = data && data.ok === false && data.description ? data.description : "telegram_error";
    return { ok: false, description: description.slice(0, 200), status: result.response.status };
  }
}
