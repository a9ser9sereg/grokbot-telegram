import { isReplyToBot, messageText, replyToBot, senderUser, topicThreadId } from "./address.js";
import { trimMessage, type Burst, type BurstItem } from "./burst.js";
import { isForwarded } from "./forward.js";
import { isResetRequest, RESET_REACTION } from "./reset.js";
import { isAllowlisted } from "./allowlist.js";
import { secretsEqual } from "./crypto.js";
import { safeErrorMessage } from "./log.js";
import { runInBackground, type AppDeps } from "./deps.js";
import { documentRequestLabel, hasPowerPointEditSource } from "./document-request.js";
import { forwardToGrok, type ForwardResult } from "./grok.js";
import { driveSandboxAllowed, DRIVE_SANDBOX_COMMAND } from "./drive-sandbox.js";
import { mailStatusRequest, mailStatusText } from "./mail-status.js";
import { LONG_TEST_WORKSPACE_COMMAND, TEST_WORKSPACE_COMMAND, testWorkspaceAllowed } from "./test-workspace.js";
import { driveSandboxIntent, longTestWorkspaceIntent, testWorkspaceIntent, workspaceAddress } from "./workspace-language.js";
import { answerWithOpenAI } from "./openai.js";
import { WEB_SEARCH_COMMAND, webSearchRequest } from "./web-search.js";
import { EXCEL_CELLS_COMMAND, excelCellsCommand } from "./excel-cells.js";
import { EXCEL_DOCUMENT_COMMAND, excelDocumentRequest } from "./excel-document.js";
import { freshPowerPointRequest, POWERPOINT_DOCUMENT_COMMAND, powerpointDocumentRequest } from "./powerpoint-document.js";
import { POWERPOINT_EDIT_COMMAND, powerpointEditCommand } from "./powerpoint-edit.js";
import { WORD_DOCUMENT_COMMAND, wordDocumentRequest } from "./word-document.js";
import { reservedWorkspaceText, sanitizeWorkspaceReply, WORKSPACE_GITHUB_COMMAND, workspaceChat, workspaceCommand, workspaceHistoryText, workspaceOwner, workspaceQuoted } from "./workspace.js";
import type { WakeEvent } from "./types.js";
import { json, readLimitedBody } from "./http.js";
import { forwardFocus, resolveWake } from "./focus.js";
import { buildWakeEvent, CONTEXT_TEXT_LIMIT, toContextMessage } from "./payload.js";
import { MESSAGE_CLAIM_TTL_MS, rateChatKey, rateUserKey, scopeKey } from "./store.js";
import { TRANSCRIPT_LIMIT, type TranscriptEntry } from "./transcript.js";
import { cleanText, fastGreetingReply } from "./text.js";
import { TELEGRAM_SECRET_HEADER, type ContextMessage, type TelegramMessage, type TelegramUpdate, type TypingStart } from "./types.js";

export async function handleWebhook(request: Request, deps: AppDeps): Promise<Response> {
  // Empty, too short, or outside Telegram's secret_token charset all fail closed.
  if (!deps.config.telegramWebhookSecret) {
    deps.log({ event: "webhook_rejected", reason: "not_configured" });
    return json(503, { ok: false, error: "webhook_secret_not_configured" });
  }
  const provided = request.headers.get(TELEGRAM_SECRET_HEADER) ?? "";
  const secretOk = await secretsEqual(deps.config.telegramWebhookSecret, provided);
  if (!secretOk) {
    deps.log({ event: "webhook_rejected", reason: "bad_secret" });
    return json(401, { ok: false, error: "unauthorized" });
  }

  const body = await readLimitedBody(request, deps.config.maxBodyBytes);
  if (!body.ok) {
    deps.log({ event: "webhook_rejected", reason: "body_too_large" });
    return body.response;
  }
  let update: TelegramUpdate;
  try {
    update = JSON.parse(body.text) as TelegramUpdate;
  } catch {
    deps.log({ event: "webhook_rejected", reason: "bad_json" });
    return json(400, { ok: false, error: "bad_json" });
  }
  if (!update || typeof update.update_id !== "number") {
    deps.log({ event: "webhook_rejected", reason: "bad_json" });
    return json(400, { ok: false, error: "bad_json" });
  }

  const now = deps.now();
  let claim: "new" | "duplicate";
  try {
    claim = await deps.store.claimUpdate(update.update_id, now, deps.config.dedupeTtlMs);
  } catch (err) {
    deps.log({
      event: "store_error",
      error: safeErrorMessage(err, []),
    });
    return json(500, { ok: false, error: "store_unavailable" });
  }
  try {
    return await handleClaimedUpdate(deps, update, now, claim === "duplicate");
  } catch (err) {
    if (claim === "new") await deps.store.releaseUpdate(update.update_id).catch(() => undefined);
    deps.log({
      event: "webhook_failed",
      update_id: update.update_id,
      error: err instanceof Error ? err.name : "error",
    });
    return json(500, { ok: false, error: "internal_error" });
  }
}

async function handleClaimedUpdate(
  deps: AppDeps,
  update: TelegramUpdate,
  now: number,
  duplicate: boolean,
): Promise<Response> {
  if (update.channel_post || update.edited_channel_post) {
    deps.log({ event: "update_dropped", reason: "ignored_channel", update_id: update.update_id });
    return json(200, { ok: true });
  }

  const edited = Boolean(update.edited_message);
  const incoming = update.message ?? update.edited_message;
  if (!incoming?.chat || typeof incoming.chat.id !== "number") {
    deps.log({ event: "update_dropped", reason: "ignored_update", update_id: update.update_id });
    return json(200, { ok: true });
  }

  const privateChat = incoming.chat.type === "private";
  const repliesToThisBot = isReplyToBot(incoming, deps.config);
  const cellsCommand = excelCellsCommand(deps.config, messageText(incoming), privateChat, repliesToThisBot);
  const allowUnaddressedPowerPoint = privateChat && deps.config.openaiPowerPointDocument;
  const allowUnaddressedPowerPointEdit = privateChat && deps.config.openaiPowerPointEdit;
  const editCommand = powerpointEditCommand(deps.config, incoming);
  const fileCommand = cellsCommand || editCommand;
  const message = sanitizeWorkspaceReply(incoming, cellsCommand, allowUnaddressedPowerPoint, deps.config.openaiPowerPointEdit);
  const chatId = String(message.chat.id);
  const sender = senderUser(message);
  const userId = sender ? String(sender.id) : null;

  if (message.migrate_to_chat_id) {
    deps.log({
      event: "update_dropped",
      reason: "chat_migrated",
      update_id: update.update_id,
      chat_id: chatId,
      migrate_to_chat_id: String(message.migrate_to_chat_id),
    });
    return json(200, { ok: true });
  }

  if (message.is_automatic_forward) {
    // A linked channel's post copied into its discussion group. Channel posts are not wakes.
    deps.log({ event: "update_dropped", reason: "ignored_automatic_forward", update_id: update.update_id, chat_id: chatId });
    return json(200, { ok: true });
  }

  if (sender?.is_bot) {
    deps.log({ event: "update_dropped", reason: "ignored_bot", update_id: update.update_id, chat_id: chatId });
    return json(200, { ok: true });
  }

  const ownText = message.text ?? "";
  if (deps.config.mailStatusUrl && mailStatusRequest(ownText)) {
    if (!duplicate && privateChat && userId === chatId && !message.sender_chat &&
        workspaceOwner(deps.config, userId) && !edited && !isForwarded(message) && !message.via_bot &&
        !message.is_from_offline && !workspaceQuoted(message)) {
      const status = await mailStatusText(deps);
      await deps.telegram.sendMessage({ chat_id: chatId, text: status, reply_to_message_id: message.message_id });
    }
    return json(200, { ok: true });
  }
  const driveIntent = driveSandboxIntent(cleanText(ownText));
  if (driveIntent && !driveSandboxAllowed(deps.config, message.chat.type, chatId, userId, workspaceAddress(ownText).addressee)) {
    return json(200, { ok: true });
  }
  const testText = cleanText(ownText);
  const longTest = Boolean(deps.config.testWorkspaceChatId) && longTestWorkspaceIntent(testText);
  const testIntent = longTest || (Boolean(deps.config.testWorkspaceChatId) && testWorkspaceIntent(testText));
  if (testIntent && !testWorkspaceAllowed(deps, message.chat.type, chatId, userId, ownText, longTest)) {
    return json(200, { ok: true });
  }
  const directCommand = longTest ? LONG_TEST_WORKSPACE_COMMAND : testIntent ? TEST_WORKSPACE_COMMAND
    : driveIntent ? DRIVE_SANDBOX_COMMAND
    : cellsCommand ? EXCEL_CELLS_COMMAND
    : editCommand ? POWERPOINT_EDIT_COMMAND
    : webSearchRequest(deps.config, ownText, privateChat) ? WEB_SEARCH_COMMAND
    : wordDocumentRequest(deps.config, ownText, privateChat) ? WORD_DOCUMENT_COMMAND
    : excelDocumentRequest(deps.config, ownText, privateChat) ? EXCEL_DOCUMENT_COMMAND
    : powerpointDocumentRequest(deps.config, ownText, privateChat) ? POWERPOINT_DOCUMENT_COMMAND
    : workspaceCommand(deps.config, ownText, privateChat) ? WORKSPACE_GITHUB_COMMAND : null;
  const workCommand = directCommand !== null;
  if ((directCommand === POWERPOINT_DOCUMENT_COMMAND || editCommand) &&
      (!workspaceOwner(deps.config, userId) || !freshPowerPointRequest(deps.config, message.date, now))) {
    return json(200, { ok: true });
  }
  const labeledDocumentRequest = documentRequestLabel(messageText(message), allowUnaddressedPowerPoint, {
    allowUnaddressed: allowUnaddressedPowerPointEdit, hasSource: hasPowerPointEditSource(message),
  });
  if ((!workCommand && (reservedWorkspaceText(messageText(message)) || labeledDocumentRequest)) ||
      (isForwarded(message) && workspaceHistoryText(messageText(message)))) return json(200, { ok: true });
  const privateWorkspaceOwner = privateChat && workspaceOwner(deps.config, userId) &&
    workspaceChat(deps.config, message.chat.type, chatId, userId);
  const resetRequest = !edited && !isForwarded(message) && isResetRequest(message, deps.config.telegramBotUsername);
  if (workCommand && (!workspaceChat(deps.config, message.chat.type, chatId, userId) ||
      (cellsCommand && !workspaceOwner(deps.config, userId)))) return json(200, { ok: true });
  if (!isAllowlisted(userId, chatId, deps.config) &&
      !(privateWorkspaceOwner && (workCommand || (deps.config.workspaceGitHubOwner && resetRequest)))) {
    deps.log({
      event: "update_dropped",
      reason: "not_allowlisted",
      update_id: update.update_id,
      chat_id: chatId,
      user_id: userId,
    });
    return json(200, { ok: true });
  }

  const threadId = topicThreadId(message);
  const scope = scopeKey(chatId, threadId);
  const owner = userId !== null && !message.sender_chat && deps.config.wakeOnAnyFrom.has(userId);
  if (owner && resetRequest) {
    // A duplicate can arrive while an earlier reset is still pending. Run the
    // same idempotent reset so the duplicate cannot falsely acknowledge it.
    return handleReset(deps, update.update_id, message, chatId, scope);
  }
  if (duplicate) {
    deps.log({ event: "update_dropped", reason: "duplicate", update_id: update.update_id });
    return json(200, { ok: true });
  }
  const commandText = fileCommand ? messageText(message) : ownText;
  const commandEntities = fileCommand && message.text === undefined ? message.caption_entities : message.entities;
  const commandMessage = fileCommand ? { ...message, text: commandText, entities: commandEntities } : message;
  if (workCommand && (edited || isForwarded(message) || message.via_bot ||
      message.is_from_offline || workspaceQuoted(commandMessage) ||
      (directCommand !== WORKSPACE_GITHUB_COMMAND && commandEntities?.some(entity => entity.type === "code")) ||
      commandText !== cleanText(commandText))) {
    return json(200, { ok: true });
  }
  const contextMessage = workCommand ? null : contextEntry(message, deps.config);
  const remembered = await rememberContext(deps, scope, chatId, contextMessage);

  // Recorded first, then decided from the history that was already there.
  const address = workCommand
    ? { addressed: true, how: "command" as const, command: directCommand, silence: null }
    : resolveWake(message, deps.config, remembered.preceding);
  if (!workCommand && owner && !edited && deps.config.batchWindowMs > 0 && isGroupChat(message)) {
    return handleBatched(deps, { update, message, chatId, threadId, scope, address, remembered, now });
  }
  if (!address.addressed || !address.how) {
    deps.log({
      event: "update_dropped",
      reason: address.silence ?? "not_addressed",
      update_id: update.update_id,
      chat_id: chatId,
      user_id: userId,
    });
    return json(200, { ok: true });
  }

  const chatRate = await deps.store.hitRate(rateChatKey(chatId), now, deps.config.rateLimitWindowMs, deps.config.rateLimitMax);
  const userRate = userId
    ? await deps.store.hitRate(rateUserKey(chatId, userId), now, deps.config.rateLimitWindowMs, deps.config.rateLimitMax)
    : { allowed: true, count: 0 };
  if (!chatRate.allowed || !userRate.allowed) {
    deps.log({
      event: "update_dropped",
      reason: "rate_limited",
      update_id: update.update_id,
      chat_id: chatId,
      user_id: userId,
    });
    return json(200, { ok: true });
  }

  const greeting = deps.config.fastGreeting
    ? fastGreetingReply(messageText(message), deps.config.telegramBotUsername)
    : null;
  if (greeting) {
    if (!await claimMessage(deps, update.update_id, chatId, message.message_id, edited, now)) return json(200, { ok: true });
    deps.log({ event: "fast_greeting", update_id: update.update_id, chat_id: chatId });
    runInBackground(deps, "fast_greeting_failed", async () => {
      await deps.telegram.sendMessage({
        chat_id: chatId,
        text: greeting,
        reply_to_message_id: message.message_id,
        ...(threadId !== null ? { message_thread_id: threadId } : {}),
      });
    });
    return json(200, { ok: true });
  }

  let wakeMessage = message;
  if (workCommand && !fileCommand) {
    wakeMessage = { ...message, reply_to_message: undefined, quote: undefined };
  } else if (editCommand && message.reply_to_message?.media_group_id) {
    // The webhook supplies one item from an album, not the complete selection.
    wakeMessage = { ...message, reply_to_message: { ...message.reply_to_message, document: undefined } };
  }
  const wake = await buildWakeEvent({
    config: deps.config,
    message: wakeMessage,
    edited,
    updateId: update.update_id,
    addressedHow: address.how,
    command: address.command,
    shortTerm: workCommand ? [] : remembered.shortTerm,
    nowMs: now,
  });
  if (!wake) {
    deps.log({
      event: "wake_skipped",
      level: "error",
      reason: "reply_not_configured",
      missing_or_invalid: ["REPLY_TOKEN_SECRET", "PUBLIC_BASE_URL"].filter((name) =>
        name === "REPLY_TOKEN_SECRET" ? !deps.config.replyTokenSecret : !deps.config.publicBaseUrl),
      update_id: update.update_id,
      chat_id: chatId,
    });
    return json(200, { ok: true });
  }

  if (workCommand && wake.message.text !== commandText) return json(200, { ok: true });
  if (!await claimMessage(deps, update.update_id, chatId, message.message_id, edited, now)) return json(200, { ok: true });

  // Typing is pointless once the reply token has expired, so the ceiling never outlives it.
  const tokenExpiry = Date.parse(wake.reply.expires_at);
  const session: TypingStart = {
    scopeKey: scope,
    chatId,
    threadId,
    refreshMs: deps.config.typingRefreshMs,
    wakeId: wake.reply.wake_id,
    messageId: message.message_id,
    reaction: deps.config.progressReaction,
    // Phase 3, off by default. sendMessageDraft only works in private chats.
    draft: deps.config.draftPlaceholder && message.chat.type === "private",
    startedAt: now,
    leaseMs: deps.config.typingLeaseMs,
    deadline: Number.isFinite(tokenExpiry)
      ? Math.min(now + deps.config.typingMaxMs, tokenExpiry)
      : now + deps.config.typingMaxMs,
  };

  deps.log({
    event: "wake",
    update_id: update.update_id,
    chat_id: chatId,
    user_id: userId,
    addressed_how: address.how,
    edited,
  });

  runInBackground(deps, "wake_background_failed", () => deliverWake(deps, message, session, wake, chatId, threadId));
  return json(200, { ok: true });
}

/**
 * Local context always updates, so a transcript miss still has this bridge's
 * own human lines. When the shared transcript is on, its window wins: that is
 * the one that also holds the other bots' replies.
 */
function contextEntry(message: TelegramMessage, config: AppDeps["config"]): TranscriptEntry | null {
  const plain = toContextMessage(message);
  if (!plain) return null;
  // A forward is marked in its text, and flagged so it never counts as the owner steering.
  const base: TranscriptEntry = isForwarded(message)
    ? { ...plain, text: cleanText(`[forwarded] ${plain.text}`, CONTEXT_TEXT_LIMIT), forwarded: true }
    : plain;
  const reply = replyToBot(message, config);
  if (!reply) return base;
  return {
    ...base,
    reply_to_bot_id: reply.id,
    ...(reply.username ? { reply_to_bot_username: reply.username } : {}),
  };
}

async function rememberContext(
  deps: AppDeps,
  scope: string,
  chatId: string,
  contextMessage: TranscriptEntry | null,
): Promise<{ shortTerm: ContextMessage[]; preceding: TranscriptEntry[] | null }> {
  if (!contextMessage) return { shortTerm: [], preceding: null };
  const local = await deps.store.pushContext(scope, contextMessage, deps.config.contextLimit);
  if (!deps.config.sharedTranscript || !deps.transcript) {
    return { shortTerm: local.filter(item => !workspaceHistoryText(item.text)), preceding: null };
  }
  try {
    const recorded = await deps.transcript.push(
      scope,
      contextMessage,
      Math.min(deps.config.contextLimit, TRANSCRIPT_LIMIT),
    );
    if (!deps.config.openaiModel) return {
      shortTerm: recorded.prior.filter(item => !workspaceHistoryText(item.text)),
      preceding: recorded.preceding.filter(item => !workspaceHistoryText(item.text)),
    };
    const floor = await deps.store.contextFloor(chatId);
    const shortTerm = [...new Map([...local, ...recorded.prior].map(item => [item.message_id, item])).values()]
      .filter(item => !workspaceHistoryText(item.text) && (item.in_reply_to_message_id ?? item.message_id) > floor)
      .sort((left, right) => left.message_id - right.message_id)
      .slice(-deps.config.contextLimit);
    return { shortTerm, preceding: recorded.preceding.filter(item => (item.in_reply_to_message_id ?? item.message_id) > floor) };
  } catch (err) {
    deps.log({
      event: "transcript_failed",
      chat_id: chatId,
      error: err instanceof Error ? err.name : "error",
    });
    // No shared snapshot, so focus cannot silence anyone.
    return { shortTerm: local.filter(item => !workspaceHistoryText(item.text)), preceding: null };
  }
}

/**
 * One Telegram message starts at most one wake. update_id dedupe covers
 * redelivery of the same update; this covers the same message arriving again
 * under another update_id, and edits: an edit of a message that already woke
 * the bot is ignored, and an edit of one that never did may wake it once.
 */
async function claimMessage(
  deps: AppDeps,
  updateId: number,
  chatId: string,
  messageId: number,
  edited: boolean,
  now: number,
): Promise<boolean> {
  const claim = await deps.store.claimMessage(chatId, messageId, now, MESSAGE_CLAIM_TTL_MS);
  if (claim === "new") return true;
  deps.log(edited
    ? { event: "edit_ignored", update_id: updateId, chat_id: chatId, message_id: messageId }
    : { event: "update_dropped", reason: "duplicate_message", update_id: updateId, chat_id: chatId, message_id: messageId });
  return false;
}

async function deliverWake(
  deps: AppDeps,
  message: TelegramMessage,
  session: TypingStart,
  wake: NonNullable<Awaited<ReturnType<typeof buildWakeEvent>>>,
  chatId: string,
  threadId: number | null,
  typingStarted = false,
): Promise<void> {
  // Reaction, typing and the optional ack are cosmetic. A failure there must not stop the wake.
  try {
    if (!typingStarted) await deps.typing.start(session);
  } catch (err) {
    deps.log({ event: "typing_failed", chat_id: chatId, error: safeErrorMessage(err, []) });
  }
  if (deps.config.bridgeAck) {
    deps.log({ event: "bridge_ack", chat_id: chatId, update_id: wake.update_id });
    await deps.telegram.sendMessage({
      chat_id: chatId,
      text: "On it.",
      reply_to_message_id: message.message_id,
      ...(threadId !== null ? { message_thread_id: threadId } : {}),
    });
    // Telegram clears typing when the bot posts.
    await deps.typing.touch(session.scopeKey, null).catch(() => undefined);
  }
  if (deps.config.openaiModel && deps.enqueueOpenAI) {
    try {
      await deps.enqueueOpenAI(wake);
    } catch {
      // Delivery to the queue may already have succeeded. Keep the wake open.
      deps.log({ event: "openai_queue_uncertain", update_id: wake.update_id });
    }
    return;
  }
  const forwarded = deps.config.openaiModel
    ? await answerWithOpenAI(deps, wake)
    : await forwardToGrok(deps.config, wake, deps.fetchImpl);
  await finishForward(deps, wake, forwarded);
}

export async function finishForward(deps: AppDeps, wake: WakeEvent, forwarded: ForwardResult): Promise<void> {
  const { chat_id: chatId, message_thread_id: threadId, wake_id: wakeId } = wake.reply;
  deps.log({
    event: "forward",
    update_id: wake.update_id,
    chat_id: chatId,
    status: forwarded.status,
    reason: forwarded.reason,
    ok: forwarded.ok,
  });
  if (forwarded.ok) return;
  if (forwarded.ambiguous) {
    // The routine may be working on it. Keep typing and the 👀 (the lease ends them), say nothing,
    // and never retry: a second POST could wake it twice.
    deps.log({
      event: "forward_ambiguous",
      update_id: wake.update_id,
      chat_id: chatId,
      status: forwarded.status,
      wake_id: wake.reply.wake_id,
    });
    return;
  }
  // Definitely not accepted, so nobody is going to reply. Do not leave typing or the reaction up.
  if (await deps.store.isWakeClosed(wakeId, deps.now())) return;
  const scope = scopeKey(chatId, threadId);
  await deps.typing.stop(scope, wakeId).catch(() => undefined);
  if (deps.config.openaiModel && wake.message.message_id <= await deps.store.contextFloor(chatId)) return;
  // deliverWake runs once per wake (update_id is deduped first), so this line is sent at most once.
  if (!deps.config.forwardFailureText) return;
  let text = deps.config.forwardFailureText;
  if (forwarded.reason === "openai_credit_balance_exhausted") {
    text = "У Наоми закончились кредиты OpenAI. Ответы возобновятся после начисления кредитов.";
  } else if (forwarded.reason === "openai_insufficient_quota") {
    text = "У ключа Наоми нет доступной квоты OpenAI. Проверь баланс в API-организации, к которой привязан ключ.";
  }
  const sent = await deps.telegram.sendMessage({
    chat_id: chatId,
    text,
    reply_to_message_id: wake.message.message_id,
    disable_notification: true,
    ...(threadId !== null ? { message_thread_id: threadId } : {}),
  });
  deps.log({ event: "forward_failure_notice", chat_id: chatId, update_id: wake.update_id, ok: sent.ok });
  // Another wake in this chat may still be working; the notice just cleared its typing.
  if (sent.ok) await deps.typing.touch(scope, null).catch(() => undefined);
}

function isGroupChat(message: TelegramMessage): boolean {
  return message.chat.type === "group" || message.chat.type === "supergroup";
}

/**
 * Owner reset: forget this chat's context, focus and pending bursts, react with
 * 👌 and wake nobody. Every bridge that handles a valid owner reset clears its
 * own local state and sets the reaction, so the owner sees that each bot
 * understood. The shared transcript applies the reset once; later calls from
 * sibling bridges are no-ops and still react.
 */
async function handleReset(
  deps: AppDeps,
  updateId: number,
  message: TelegramMessage,
  chatId: string,
  scope: string,
): Promise<Response> {
  let applied = true;
  if (deps.config.sharedTranscript) {
    try {
      if (!deps.transcript) throw new Error("shared_transcript_not_configured");
      // The shared floor must exist before any bridge clears its own context.
      // A late send from a previous turn then cannot repopulate shared history.
      applied = (await deps.transcript.reset(scope, message.message_id)).applied;
    } catch (err) {
      deps.log({ event: "transcript_failed", chat_id: chatId, error: err instanceof Error ? err.name : "error" });
      // The webhook handler releases this update for Telegram to retry.
      throw err;
    }
  }
  const local = await deps.store.resetChat(chatId, message.message_id);
  deps.log({ event: "reset", update_id: updateId, chat_id: chatId, applied, cancelled_wakes: local.cancelledWakeIds.length });
  runInBackground(deps, "reset_background_failed", async () => {
    for (const wakeId of local.cancelledWakeIds) await deps.typing.stop(scope, wakeId).catch(() => undefined);
    await deps.telegram.setMessageReaction({ chat_id: chatId, message_id: message.message_id, emoji: RESET_REACTION });
  });
  return json(200, { ok: true });
}

interface BatchedInput {
  update: TelegramUpdate;
  message: TelegramMessage;
  chatId: string;
  threadId: number | null;
  scope: string;
  address: ReturnType<typeof resolveWake>;
  remembered: { shortTerm: ContextMessage[]; preceding: TranscriptEntry[] | null };
  now: number;
}

/**
 * One owner message of a possible burst. The burst is decided mainly by its
 * first typed message; forwards inherit it and never decide. The webhook only
 * records the message and returns; a waiter fires the burst once it is quiet.
 */
async function handleBatched(deps: AppDeps, input: BatchedInput): Promise<Response> {
  const { update, message, chatId, threadId, scope, address, now } = input;
  const forwarded = isForwarded(message);
  const decision = forwarded
    ? null
    : {
        mine: address.addressed,
        explicit: address.addressed ? address.how !== "ambient" : address.silence === "addressed_elsewhere",
        how: address.how,
        command: address.command,
      };
  const focus = forwarded ? forwardFocus(message, deps.config, input.remembered.preceding) : null;
  const item: BurstItem = { update_id: update.update_id, message: trimMessage(message), forwarded };
  const outcome = await deps.store.burstAdd(
    scope,
    { item, decision, focus, shortTerm: input.remembered.shortTerm },
    now,
    { windowMs: deps.config.batchWindowMs, maxMs: deps.config.batchMaxMs, maxMessages: deps.config.batchMaxMessages },
    { burst: crypto.randomUUID(), wake: crypto.randomUUID() },
  );
  deps.log({
    event: "burst",
    kind: outcome.kind,
    update_id: update.update_id,
    chat_id: chatId,
    forwarded,
    ...(outcome.kind === "ignored" || outcome.kind === "duplicate" || outcome.kind === "discarded"
      ? { reason: outcome.kind === "ignored" ? (address.silence ?? "focus_elsewhere") : outcome.kind }
      : {}),
  });
  for (const closedId of outcome.closedIds) {
    runInBackground(deps, "burst_wait_failed", () => waitForBurst(deps, scope, closedId, now, chatId, threadId));
  }
  if (outcome.cancelWakeId) {
    const wakeId = outcome.cancelWakeId;
    runInBackground(deps, "burst_cancel_failed", async () => {
      await deps.typing.stop(scope, wakeId);
    });
  }
  if (outcome.becameMine && outcome.wakeId && outcome.reactionMessageId !== null) {
    const session = burstSession(deps, {
      scope, chatId, threadId, wakeId: outcome.wakeId, messageId: outcome.reactionMessageId, now,
    });
    // Reaction first: the owner sees at once that the first message was read.
    runInBackground(deps, "typing_failed", () => deps.typing.start(session));
  }
  if ((outcome.kind === "opened" || outcome.kind === "joined") && outcome.burstId) {
    const burstId = outcome.burstId;
    runInBackground(deps, "burst_wait_failed", () => waitForBurst(deps, scope, burstId, now, chatId, threadId));
  }
  return json(200, { ok: true });
}

function burstSession(
  deps: AppDeps,
  input: { scope: string; chatId: string; threadId: number | null; wakeId: string; messageId: number; now: number },
): TypingStart {
  return {
    scopeKey: input.scope,
    chatId: input.chatId,
    threadId: input.threadId,
    refreshMs: deps.config.typingRefreshMs,
    wakeId: input.wakeId,
    messageId: input.messageId,
    reaction: deps.config.progressReaction,
    draft: false,
    startedAt: input.now,
    leaseMs: deps.config.typingLeaseMs,
    // The reply token is signed when the burst fires, up to batchMaxMs later.
    deadline: Math.min(
      input.now + deps.config.typingMaxMs,
      input.now + deps.config.batchMaxMs + deps.config.replyTokenTtlSeconds * 1000,
    ),
  };
}

const BURST_WAIT_LOOPS = 40;

/**
 * Sleep until the burst is quiet, then fire it. Any number of waiters may run
 * for one burst (one per message, plus one for each burst a message closed);
 * the store hands it to exactly one of them.
 */
async function waitForBurst(
  deps: AppDeps,
  scope: string,
  burstId: string,
  startedAt: number,
  chatId: string,
  threadId: number | null,
): Promise<void> {
  for (let attempt = 0; attempt < BURST_WAIT_LOOPS; attempt += 1) {
    const claim = await deps.store.burstClaim(scope, burstId, deps.now());
    if (claim.kind === "gone") return;
    if (claim.kind === "fired") {
      await dispatchBurst(deps, scope, claim.burst, chatId, threadId);
      return;
    }
    if (deps.now() - startedAt > deps.config.batchMaxMs + 10_000) return;
    await deps.sleep(Math.min(Math.max(claim.readyAt - deps.now(), 50), 4000));
  }
}

/** Fire one burst: one wake, every message in order. Claims each message first, so nothing wakes twice. */
async function dispatchBurst(
  deps: AppDeps,
  scope: string,
  burst: Burst,
  chatId: string,
  threadId: number | null,
): Promise<void> {
  const wakeId = burst.wakeId;
  if (burst.side !== "mine" || !wakeId) {
    // Only forwards, and nobody turned out to be addressed. Nothing to answer.
    deps.log({ event: "burst_dropped", reason: "unaddressed", chat_id: chatId, size: burst.items.length });
    return;
  }
  const ordered = [...burst.items].sort((a, b) => a.message.message_id - b.message.message_id);
  const fresh: BurstItem[] = [];
  for (const item of ordered) {
    const claim = await deps.store.claimMessage(chatId, item.message.message_id, deps.now(), MESSAGE_CLAIM_TTL_MS);
    if (claim === "new") fresh.push(item);
    else deps.log({ event: "update_dropped", reason: "duplicate_message", update_id: item.update_id, chat_id: chatId, message_id: item.message.message_id });
  }
  const primary = (burst.typed ? fresh.find((item) => !item.forwarded) : undefined) ?? fresh[0];
  if (!primary) {
    await deps.typing.stop(scope, wakeId).catch(() => undefined);
    return;
  }
  const now = deps.now();
  const wake = await buildWakeEvent({
    config: deps.config,
    message: primary.message,
    edited: false,
    updateId: primary.update_id,
    addressedHow: burst.how ?? "ambient",
    command: burst.command,
    shortTerm: burst.shortTerm,
    nowMs: now,
    wakeId,
    burst: fresh.map((item) => item.message),
  });
  if (!wake) {
    deps.log({
      event: "wake_skipped",
      level: "error",
      reason: "reply_not_configured",
      missing_or_invalid: ["REPLY_TOKEN_SECRET", "PUBLIC_BASE_URL"].filter((name) =>
        name === "REPLY_TOKEN_SECRET" ? !deps.config.replyTokenSecret : !deps.config.publicBaseUrl),
      update_id: primary.update_id,
      chat_id: chatId,
    });
    await deps.typing.stop(scope, wakeId).catch(() => undefined);
    return;
  }
  const session = burstSession(deps, {
    scope, chatId, threadId, wakeId, messageId: fresh[0]?.message.message_id ?? primary.message.message_id, now,
  });
  const tokenExpiry = Date.parse(wake.reply.expires_at);
  if (Number.isFinite(tokenExpiry)) session.deadline = Math.min(session.deadline, tokenExpiry);
  deps.log({
    event: "wake",
    update_id: primary.update_id,
    chat_id: chatId,
    user_id: primary.message.from ? String(primary.message.from.id) : null,
    addressed_how: wake.addressed_how,
    edited: false,
    batch_size: fresh.length,
  });
  await deliverWake(deps, primary.message, session, wake, chatId, threadId, true);
}
