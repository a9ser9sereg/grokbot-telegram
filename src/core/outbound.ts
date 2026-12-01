import { isOutboundChatAllowed } from "./allowlist.js";
import { canonicalId } from "./config.js";
import { fileLinkOk, replyTokenScopeOk, secretsEqual, verifyReplyToken } from "./crypto.js";
import type { AppDeps } from "./deps.js";
import { json, readLimitedBody, readLimitedBytes } from "./http.js";
import { isFileId } from "./files.js";
import type { SendFileInput, SendMessageResult } from "./telegram.js";
import { scopeKey, type SendRecord } from "./store.js";
import { botTranscriptEntry, TRANSCRIPT_LIMIT } from "./transcript.js";
import { cleanText, splitTelegramText } from "./text.js";
import { TELEGRAM_TEXT_LIMIT, type ReplyClaims } from "./types.js";

const MAX_TEXT_CHARS = TELEGRAM_TEXT_LIMIT * 8;

interface SendBody {
  chat_id?: unknown;
  text?: unknown;
  message_thread_id?: unknown;
  reply_to_message_id?: unknown;
  final?: unknown;
  wake_id?: unknown;
  disable_notification?: unknown;
  idempotency_key?: unknown;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export async function handleSend(request: Request, deps: AppDeps, options?: { transcriptText: string; active?: () => boolean }): Promise<Response> {
  const credential = await authenticate(request, deps);
  if (!credential.ok) return credential.response;
  const parsed = await readJson(request, deps.config.maxBodyBytes);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value as SendBody;
  const chatId = normalizeId(body.chat_id);
  const text = typeof body.text === "string" ? body.text : "";
  const threadId = normalizeOptionalInt(body.message_thread_id);
  const replyTo = normalizeOptionalInt(body.reply_to_message_id);
  const final = body.final === true;
  if (body.disable_notification !== undefined && typeof body.disable_notification !== "boolean") {
    return json(400, { ok: false, error: "bad_disable_notification" });
  }
  if (body.idempotency_key !== undefined && (typeof body.idempotency_key !== "string" || !IDEMPOTENCY_KEY.test(body.idempotency_key))) {
    return json(400, { ok: false, error: "bad_idempotency_key" });
  }
  const idempotencyKey = typeof body.idempotency_key === "string" ? body.idempotency_key : null;
  const requestedWakeId = typeof body.wake_id === "string" && body.wake_id.length <= 80 ? body.wake_id : null;
  if (!chatId) return json(400, { ok: false, error: "bad_chat_id" });
  if (!text.trim()) return json(400, { ok: false, error: "empty_text" });
  if (text.length > MAX_TEXT_CHARS) return json(413, { ok: false, error: "text_too_large" });
  if (threadId === "invalid" || replyTo === "invalid") return json(400, { ok: false, error: "bad_message_id" });

  const auth = await authorize(credential, deps, chatId, threadId, { allowClosed: true });
  if (!auth.ok) return auth.response;

  const parts = splitTelegramText(text);
  return executeSend(deps, {
    auth,
    chatId,
    threadId,
    final,
    requestedWakeId,
    idempotencyKey,
    replyTo,
    disableNotification: typeof body.disable_notification === "boolean" ? body.disable_notification : null,
    active: options?.active,
    items: parts.map((part, index) => ({
      transcript: options ? (index === 0 ? options.transcriptText : "") : part,
      send(silent) {
        const input: {
          chat_id: string;
          text: string;
          message_thread_id?: number;
          reply_to_message_id?: number;
          disable_notification?: boolean;
        } = { chat_id: chatId, text: part, disable_notification: silent };
        if (typeof threadId === "number") input.message_thread_id = threadId;
        if (index === 0 && typeof replyTo === "number") input.reply_to_message_id = replyTo;
        return deps.telegram.sendMessage(input, options?.active);
      },
    })),
  });
}

const MAX_CAPTION_CHARS = 1024;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const PHOTO_MIME = /^image\/(jpeg|png|webp)$/;
const MIME = /^[A-Za-z0-9][\w.+-]{0,60}\/[A-Za-z0-9][\w.+-]{0,60}$/;
// eslint-disable-next-line no-control-regex
const FILENAME_UNSAFE = /[\u0000-\u001f\u007f\\/:*?"<>|]/g;

/** A name Telegram and a download header can carry: no path, no control characters, at most 100 characters. */
/** Bodies smaller than this are almost always a failed upload, not a real file. */
export const MIN_SEND_FILE_BYTES = 16;

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-excel": ".xls",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "video/mp4": ".mp4",
  "application/octet-stream": ".bin",
};

export function extensionForMime(mime: string): string {
  return EXT_BY_MIME[mime.toLowerCase()] ?? ".bin";
}

export function safeFilename(raw: string | null | undefined): string {
  const cleaned = (raw ?? "").replace(FILENAME_UNSAFE, "_").replace(/^[.\s]+/, "").trim();
  if (!cleaned) return "file";
  if (cleaned.length <= 100) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const ext = dot > 0 && cleaned.length - dot <= 12 ? cleaned.slice(dot) : "";
  return cleaned.slice(0, 100 - ext.length) + ext;
}

/** If the client omitted a name or extension, derive one from Content-Type. */
export function filenameForSend(raw: string | null | undefined, mime: string): string {
  const name = safeFilename(raw);
  if (name.includes(".")) return name;
  const ext = extensionForMime(mime);
  const base = name || "file";
  const combined = base + ext;
  return combined.length <= 100 ? combined : safeFilename(combined);
}


function queryFlag(value: string | null): boolean | null | "invalid" {
  if (value === null || value === "") return null;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return "invalid";
}

/**
 * Send one file. The body is the raw bytes, so a 20 MB file is not inflated by
 * base64 or buffered as text. Everything else rides on the query string. The
 * auth, one-final-per-wake rule, idempotency and typing handling are /send's.
 */
export async function handleSendFile(request: Request, deps: AppDeps): Promise<Response> {
  const credential = await authenticate(request, deps, { allowCodexFile: true });
  if (!credential.ok) return credential.response;
  const query = new URL(request.url).searchParams;
  if (credential.kind === "codex_file" &&
      ["chat_id", "message_thread_id", "reply_to_message_id", "wake_id", "final"].some((key) => query.has(key))) {
    return json(403, { ok: false, error: "scope" });
  }
  const chatId = credential.kind === "codex_file" ? credential.ownerId : normalizeId(query.get("chat_id"));
  const threadId = normalizeOptionalInt(query.get("message_thread_id"));
  const replyTo = normalizeOptionalInt(query.get("reply_to_message_id"));
  const final = queryFlag(query.get("final")) === true;
  const disable = queryFlag(query.get("disable_notification"));
  const idempotencyKey = query.get("idempotency_key");
  const requestedWakeIdRaw = query.get("wake_id");
  const requestedWakeId = requestedWakeIdRaw && requestedWakeIdRaw.length <= 80 ? requestedWakeIdRaw : null;
  const as = query.get("as") ?? "document";
  const caption = query.get("caption") ?? "";
  if (!chatId) return json(400, { ok: false, error: "bad_chat_id" });
  if (threadId === "invalid" || replyTo === "invalid") return json(400, { ok: false, error: "bad_message_id" });
  if (disable === "invalid" || queryFlag(query.get("final")) === "invalid") return json(400, { ok: false, error: "bad_flag" });
  if (idempotencyKey !== null && !IDEMPOTENCY_KEY.test(idempotencyKey)) return json(400, { ok: false, error: "bad_idempotency_key" });
  if (as !== "document" && as !== "photo") return json(400, { ok: false, error: "bad_as" });
  if (caption.length > MAX_CAPTION_CHARS) return json(413, { ok: false, error: "caption_too_long", max_chars: MAX_CAPTION_CHARS });

  // Scope and wake state are checked before the body is buffered.
  const auth = await authorize(credential, deps, chatId, threadId, { allowClosed: true });
  if (!auth.ok) return auth.response;

  const body = await readLimitedBytes(request, deps.config.maxFileBytes);
  if (!body.ok) return body.response;
  const bytes = body.bytes;
  if (bytes.byteLength === 0) return json(400, { ok: false, error: "empty_file" });
  if (bytes.byteLength < MIN_SEND_FILE_BYTES) return json(400, { ok: false, error: "tiny_file", min_bytes: MIN_SEND_FILE_BYTES });
  const declaredType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const mime = MIME.test(declaredType) ? declaredType : "application/octet-stream";
  if (as === "photo" && (!PHOTO_MIME.test(mime) || bytes.byteLength > MAX_PHOTO_BYTES)) {
    return json(400, { ok: false, error: "photo_unsupported", hint: "Use as=document, or an image/jpeg, image/png or image/webp up to 10 MB." });
  }
  const filename = filenameForSend(query.get("filename"), mime);
  const cleanCaption = cleanText(caption, MAX_CAPTION_CHARS);

  return executeSend(deps, {
    auth,
    codexFile: credential.kind === "codex_file",
    chatId,
    threadId,
    final,
    requestedWakeId,
    idempotencyKey,
    replyTo,
    disableNotification: typeof disable === "boolean" ? disable : null,
    items: [{
      transcript: cleanCaption ? `[file: ${filename}] ${cleanCaption}` : `[file: ${filename}]`,
      send(silent) {
        const input: SendFileInput = {
          chat_id: chatId,
          bytes,
          filename,
          mime_type: mime,
          as,
          disable_notification: silent,
        };
        if (cleanCaption) input.caption = cleanCaption;
        if (typeof threadId === "number") input.message_thread_id = threadId;
        if (typeof replyTo === "number") input.reply_to_message_id = replyTo;
        return deps.telegram.sendFile(input);
      },
    }],
  });
}

/**
 * Stream one file the wake was shown. Needs the reply token and the signature
 * on the link, which binds the file to this chat and wake. The bot token stays
 * in the bridge; the caller never sees Telegram's file URL.
 */
export async function handleFileDownload(request: Request, deps: AppDeps): Promise<Response> {
  const credential = await authenticate(request, deps);
  if (!credential.ok) return credential.response;
  if (credential.kind !== "token") return json(403, { ok: false, error: "token_required" });
  const query = new URL(request.url).searchParams;
  const fileId = query.get("id") ?? "";
  const sig = query.get("sig") ?? "";
  if (!isFileId(fileId) || !sig) return json(400, { ok: false, error: "bad_file_link" });
  if (!await fileLinkOk(deps.config.replyTokenSecret, credential.claims, fileId, sig)) {
    deps.log({ event: "file_denied", chat_id: credential.claims.chat_id, wake_id: credential.claims.wake_id });
    return json(403, { ok: false, error: "scope" });
  }
  const max = deps.config.maxFileBytes;
  const info = await deps.telegram.getFile(fileId);
  if (!info.ok) {
    deps.log({ event: "file_unavailable", chat_id: credential.claims.chat_id, status: info.status, stage: "getFile" });
    // Telegram answers 400 for a file it no longer holds, or one over its 20 MB limit.
    return json(info.status === 400 ? 404 : 502, { ok: false, error: info.status === 400 ? "file_unavailable" : "telegram_error" });
  }
  if (info.size !== null && info.size > max) return json(413, { ok: false, error: "file_too_large", max_bytes: max });
  const download = await deps.telegram.downloadFile(info.filePath);
  if (!download.ok) {
    deps.log({ event: "file_unavailable", chat_id: credential.claims.chat_id, status: download.status, stage: "download" });
    return json(502, { ok: false, error: "telegram_error" });
  }
  if (download.contentLength !== null && download.contentLength > max) {
    await download.body.cancel().catch(() => undefined);
    return json(413, { ok: false, error: "file_too_large", max_bytes: max });
  }
  const name = safeFilename(info.filePath.split("/").at(-1));
  deps.log({ event: "file_download", chat_id: credential.claims.chat_id, wake_id: credential.claims.wake_id, bytes: download.contentLength });
  // Counted while streaming, so a missing or wrong Content-Length cannot get past the cap.
  let total = 0;
  const capped = download.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > max) controller.error(new Error("file_too_large"));
      else controller.enqueue(chunk);
    },
  }));
  return new Response(capped, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${name}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      ...(download.contentLength !== null ? { "content-length": String(download.contentLength) } : {}),
    },
  });
}

interface SendItem {
  /** What the shared transcript records for this message. */
  transcript: string;
  send(silent: boolean): Promise<SendMessageResult>;
}

interface SendPlan {
  auth: { wakeId: string | null; originMessageId?: number; expiresAtMs: number; closed: boolean };
  chatId: string;
  threadId: number | "invalid" | null;
  final: boolean;
  requestedWakeId: string | null;
  idempotencyKey: string | null;
  replyTo: number | null;
  disableNotification: boolean | null;
  items: SendItem[];
  active?: () => boolean;
  codexFile?: boolean;
}

/**
 * Claim, send in order, record, and finish the wake. One path for text and for
 * files, so a file answer ends typing, closes the wake and dedupes the same way.
 */
async function executeSend(deps: AppDeps, plan: SendPlan): Promise<Response> {
  const { auth, chatId, threadId, final, requestedWakeId, idempotencyKey, items } = plan;
  const transcriptLines = items.map((item) => item.transcript);
  const origin = auth.originMessageId ?? plan.replyTo;

  // One final per wake, and at most one delivery per idempotency_key. Held for the token's life.
  const sendKey = auth.wakeId
    ? final ? `${auth.wakeId}:final` : idempotencyKey ? `${auth.wakeId}:key:${idempotencyKey}` : null
    : idempotencyKey ? `${plan.codexFile ? "codex-file" : "outbound"}:${chatId}:${idempotencyKey}` : null;
  const sendTtlMs = auth.wakeId ? Math.max(1000, auth.expiresAtMs - deps.now()) : deps.config.dedupeTtlMs;
  const existing = sendKey ? await deps.store.claimSend(sendKey, deps.now(), sendTtlMs) : null;
  if (existing) return repeatedSend(deps, chatId, auth.wakeId, existing);
  if (auth.closed) {
    if (sendKey) await deps.store.releaseSend(sendKey);
    return json(401, { ok: false, error: "wake_closed" });
  }

  // A progress line inside a wake goes out silently; the final answer notifies.
  // Operator sends (OUTBOUND_API_KEY, no wake) notify unless told otherwise.
  const silent = plan.disableNotification !== null
    ? plan.disableNotification
    : auth.wakeId !== null && !final;
  const scope = scopeKey(chatId, typeof threadId === "number" ? threadId : null);
  const messageIds: number[] = [];
  for (const item of items) {
    const reset = auth.wakeId && origin !== null && origin <= await deps.store.contextFloor(chatId);
    if (reset || (plan.active && !plan.active())) {
      if (sendKey) {
        if (messageIds.length > 0) {
          await deps.store.finishSend(sendKey, { state: "ambiguous", message_ids: messageIds }, deps.now(), sendTtlMs);
        } else {
          await deps.store.releaseSend(sendKey);
        }
      }
      if (auth.wakeId) await deps.typing.stop(scope, auth.wakeId).catch(() => undefined);
      return json(409, { ok: false, error: "wake_closed" });
    }
    const sent = await item.send(silent);
    if (!sent.ok) {
      const ambiguous = sent.ambiguous === true;
      deps.log({
        event: ambiguous ? "send_ambiguous" : "send_failed",
        chat_id: chatId,
        status: sent.status,
        sent_parts: messageIds.length,
        wake_id: auth.wakeId,
      });
      // Never retried here. An ambiguous part may be in the chat, so a repeat of this key is refused;
      // a definite failure frees the key so the caller can send what is missing.
      if (sendKey) {
        // If this write fails the claim stays pending, which also refuses a repeat.
        await (ambiguous
          ? deps.store.finishSend(sendKey, { state: "ambiguous", message_ids: messageIds }, deps.now(), sendTtlMs)
          : deps.store.releaseSend(sendKey)
        ).catch((err: unknown) => {
          deps.log({ event: "send_record_failed", chat_id: chatId, error: err instanceof Error ? err.name : "error" });
        });
      }
      // Typing stays on: the answer did not get through. Anything that did clear typing on the clients.
      if (messageIds.length > 0) {
        await recordTranscript(deps, scope, chatId, threadId, transcriptLines, messageIds, origin);
        await afterMessage(deps, scope, auth.wakeId);
      }
      return json(502, {
        ok: false,
        error: ambiguous ? "telegram_send_ambiguous" : "telegram_send_failed",
        ambiguous,
        description: sent.description,
        sent_parts: messageIds.length,
        message_ids: messageIds,
        ...(sent.retryAfter !== undefined ? { retry_after: sent.retryAfter } : {}),
      });
    }
    messageIds.push(sent.messageId);
  }

  // Recorded before anything else, so a repeat is answered with already_sent even if finishing up fails.
  if (sendKey) {
    try {
      const sentAt = deps.now();
      await deps.store.finishSend(sendKey, { state: "sent", message_ids: messageIds, sent_at: sentAt }, sentAt, sendTtlMs);
    } catch (err) {
      // The claim stays pending, so a repeat is refused rather than resent.
      deps.log({ event: "send_record_failed", chat_id: chatId, error: err instanceof Error ? err.name : "error" });
    }
  }

  const wakeId = auth.wakeId ?? (final ? requestedWakeId : null);
  if (final && wakeId) {
    // Only now, after Telegram confirmed every part: end this wake's typing and reaction.
    try {
      const stopped = await deps.typing.stop(scope, wakeId);
      // This wake had already ended (lease ran out); other wakes here still need typing back.
      if (!stopped.stopped) await deps.typing.touch(scope, null);
      if (auth.wakeId) {
        const remainingMs = Math.max(1000, auth.expiresAtMs - deps.now());
        await deps.store.closeWake(auth.wakeId, deps.now(), remainingMs);
      }
    } catch (err) {
      deps.log({
        event: "send_finalize_failed",
        chat_id: chatId,
        error: err instanceof Error ? err.name : "error",
      });
    }
  } else {
    await afterMessage(deps, scope, auth.wakeId);
  }

  await recordTranscript(deps, scope, chatId, threadId, transcriptLines, messageIds, origin);
  deps.log({ event: "send", chat_id: chatId, parts: items.length, final, silent, wake_id: auth.wakeId });
  return json(200, { ok: true, message_ids: messageIds });
}

/**
 * Lines that actually reached Telegram. A repeat (already_sent) does not call
 * this. A failure here does not fail the send: the message is already in the chat.
 */
async function recordTranscript(
  deps: AppDeps,
  scope: string,
  chatId: string,
  threadId: number | "invalid" | null,
  parts: readonly string[],
  messageIds: readonly number[],
  origin: number | null,
): Promise<void> {
  const shared = deps.config.sharedTranscript ? deps.transcript : null;
  if (origin !== null) {
    try {
      if (origin <= await deps.store.contextFloor(chatId)) return;
    } catch {
      deps.log({ event: "local_transcript_failed", chat_id: chatId });
      return;
    }
  }
  if ((!shared && !deps.config.openaiModel) || messageIds.length === 0) return;
  const thread = typeof threadId === "number" ? threadId : null;
  const date = Math.floor(deps.now() / 1000);
  for (let index = 0; index < messageIds.length; index += 1) {
    const messageId = messageIds[index];
    const text = parts[index];
    if (typeof messageId !== "number" || typeof text !== "string") continue;
    const entry = botTranscriptEntry({
      config: deps.config,
      messageId,
      text,
      threadId: thread,
      date,
    });
    if (!entry) continue;
    if (origin !== null) entry.in_reply_to_message_id = origin;
    try {
      if (deps.config.openaiModel) {
        await deps.store.pushContext(scope, entry, deps.config.contextLimit);
      }
    } catch {
      deps.log({ event: "local_transcript_failed", chat_id: chatId });
    }
    try {
      if (shared && (origin === null || origin > await deps.store.contextFloor(chatId))) {
        await shared.push(scope, entry, TRANSCRIPT_LIMIT);
      }
    } catch (err) {
      deps.log({
        event: "transcript_failed",
        chat_id: chatId,
        error: err instanceof Error ? err.name : "error",
      });
    }
  }
}

/** A repeat of a send we already own. Never sends again. */
function repeatedSend(deps: AppDeps, chatId: string, wakeId: string | null, record: SendRecord): Response {
  deps.log({ event: "send_repeated", chat_id: chatId, wake_id: wakeId, state: record.state });
  if (record.state === "sent") {
    return json(200, { ok: true, already_sent: true, message_ids: record.message_ids });
  }
  // In flight, cut off mid-send, or ambiguous: it may be in the chat. Do not send it again.
  return json(409, {
    ok: false,
    ambiguous: true,
    error: record.state === "pending" ? "send_in_progress" : "previous_send_ambiguous",
    message_ids: record.message_ids,
  });
}

/** A bot message cleared typing on the clients. Re-pulse now, and renew the lease of the wake that sent it. */
async function afterMessage(deps: AppDeps, scope: string, wakeId: string | null): Promise<void> {
  try {
    await deps.typing.touch(scope, wakeId);
  } catch (err) {
    deps.log({ event: "typing_touch_failed", error: err instanceof Error ? err.name : "error" });
  }
}

/** Renew this wake's lease without sending anything. */
export async function handleTypingHeartbeat(request: Request, deps: AppDeps): Promise<Response> {
  const credential = await authenticate(request, deps);
  if (!credential.ok) return credential.response;
  const parsed = await readJson(request, deps.config.maxBodyBytes);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value as SendBody;
  const chatId = normalizeId(body.chat_id);
  const threadId = normalizeOptionalInt(body.message_thread_id);
  if (!chatId) return json(400, { ok: false, error: "bad_chat_id" });
  if (threadId === "invalid") return json(400, { ok: false, error: "bad_message_id" });

  const auth = await authorize(credential, deps, chatId, threadId);
  if (!auth.ok) return auth.response;
  if (!auth.wakeId) return json(400, { ok: false, error: "wake_id_required" });
  const result = await deps.typing.touch(scopeKey(chatId, threadId), auth.wakeId);
  deps.log({ event: "typing_heartbeat", chat_id: chatId, wake_id: auth.wakeId, active: result.extended });
  return json(200, { ok: true, active: result.extended });
}

export async function handleTypingStop(request: Request, deps: AppDeps): Promise<Response> {
  const credential = await authenticate(request, deps);
  if (!credential.ok) return credential.response;
  const parsed = await readJson(request, deps.config.maxBodyBytes);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value as SendBody;
  const chatId = normalizeId(body.chat_id);
  const threadId = normalizeOptionalInt(body.message_thread_id);
  if (!chatId) return json(400, { ok: false, error: "bad_chat_id" });
  if (threadId === "invalid") return json(400, { ok: false, error: "bad_message_id" });

  const auth = await authorize(credential, deps, chatId, threadId);
  if (!auth.ok) return auth.response;
  if (!auth.wakeId) {
    return json(400, { ok: false, error: "wake_id_required" });
  }
  const stopped = await deps.typing.stop(scopeKey(chatId, threadId), auth.wakeId);
  deps.log({
    event: "typing_stop",
    chat_id: chatId,
    wake_id: auth.wakeId,
    stopped: stopped.stopped,
    reason: stopped.reason,
  });
  return json(200, { ok: true, stopped: stopped.stopped, reason: stopped.reason });
}

type Credential =
  | { ok: true; kind: "token"; claims: ReplyClaims }
  | { ok: true; kind: "key" }
  | { ok: true; kind: "codex_file"; ownerId: string };

/** Check the bearer before reading the body, so unauthenticated callers cannot make us buffer it. */
async function authenticate(
  request: Request,
  deps: AppDeps,
  options: { allowCodexFile?: boolean } = {},
): Promise<Credential | { ok: false; response: Response }> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  const bearer = match?.[1] ?? "";
  if (!bearer) return { ok: false, response: json(401, { ok: false, error: "unauthorized" }) };

  if (deps.config.replyTokenSecret && bearer.startsWith("v1.")) {
    const verified = await verifyReplyToken(deps.config.replyTokenSecret, bearer, deps.now());
    if (!verified.ok) {
      return { ok: false, response: json(401, { ok: false, error: verified.reason }) };
    }
    return { ok: true, kind: "token", claims: verified.claims };
  }

  const codexFile = deps.config.codexFileDelivery;
  if (options.allowCodexFile && codexFile && await secretsEqual(codexFile.key, bearer)) {
    return { ok: true, kind: "codex_file", ownerId: codexFile.ownerId };
  }

  if (deps.config.outboundApiKey && await secretsEqual(deps.config.outboundApiKey, bearer)) {
    return { ok: true, kind: "key" };
  }

  return { ok: false, response: json(401, { ok: false, error: "unauthorized" }) };
}

async function authorize(
  credential: Credential,
  deps: AppDeps,
  chatId: string,
  threadId: number | null,
  options: { allowClosed?: boolean } = {},
): Promise<
  | { ok: true; wakeId: string | null; originMessageId?: number; expiresAtMs: number; closed: boolean }
  | { ok: false; response: Response }
> {
  if (credential.kind === "token") {
    const claims = credential.claims;
    if (!replyTokenScopeOk(claims, chatId, threadId)) {
      return { ok: false, response: json(403, { ok: false, error: "scope" }) };
    }
    // /send still answers a repeat of a delivered send on a closed wake; it refuses anything new itself.
    const closed = await deps.store.isWakeClosed(claims.wake_id, deps.now());
    if (closed && !options.allowClosed) {
      return { ok: false, response: json(401, { ok: false, error: "wake_closed" }) };
    }
    return { ok: true, wakeId: claims.wake_id, originMessageId: claims.origin_message_id,
      expiresAtMs: claims.exp * 1000, closed };
  }

  if (credential.kind === "key" && !isOutboundChatAllowed(chatId, deps.config)) {
    return { ok: false, response: json(403, { ok: false, error: "not_allowlisted" }) };
  }
  return { ok: true, wakeId: null, expiresAtMs: deps.now() + 60_000, closed: false };
}

async function readJson(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const body = await readLimitedBody(request, maxBytes);
  if (!body.ok) return body;
  try {
    return { ok: true, value: JSON.parse(body.text) as unknown };
  } catch {
    return { ok: false, response: json(400, { ok: false, error: "bad_json" }) };
  }
}

function normalizeId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return canonicalId(String(value));
  if (typeof value === "string") return canonicalId(value);
  return null;
}

function normalizeOptionalInt(value: unknown): number | null | "invalid" {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value);
  return "invalid";
}
