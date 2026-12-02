import { parseWakeNames, type WakeNames } from "./names.js";
import { cleanLabel, cleanText } from "./text.js";
import { DEFAULT_WAKE_COMMANDS, TELEGRAM_REACTION_EMOJI } from "./types.js";

/** Telegram lets a bot download 20 MB. The same cap keeps an upload inside a Worker's memory. */
export const MAX_FILE_BYTES_LIMIT = 20 * 1024 * 1024;

export interface DriveSandboxConfig {
  folderId: string;
  sourceId: string;
  copyId: string;
  chatId: string;
  serviceAccount: { email: string; key: string; keyId?: string };
}

export interface Config {
  telegramBotToken: string;
  telegramWebhookSecret: string;
  telegramBotUsername: string;
  telegramBotId: string | null;
  openaiModel: string;
  openaiApiKey: string;
  mailStatusUrl: string;
  openaiWebSearch: boolean;
  openaiWordDocument: boolean;
  openaiExcelDocument: boolean;
  openaiPowerPointDocument: boolean;
  openaiPowerPointEdit: boolean;
  testWorkspaceChatId: string;
  driveSandbox: DriveSandboxConfig | null;
  vaultRepo: string;
  vaultToken: string;
  workspaceGitHubOwner: string;
  workspaceGitHubToken: string;
  grokWebhookUrl: string;
  grokWebhookSenderKey: string;
  replyTokenSecret: string;
  publicBaseUrl: string;
  pathPrefix: string;
  allowlistUserIds: ReadonlySet<string>;
  allowlistChatIds: ReadonlySet<string>;
  wakeCommands: ReadonlySet<string>;
  /** Whole-word names that address this bot in a group. Empty means the path is off. */
  wakeNames: WakeNames;
  /** Whole-word group wake words. Every bridge that lists one wakes on it. */
  wakeAllNames: WakeNames;
  /** Other bots' names. A match means this message is for someone else. */
  peerWakeNames: WakeNames;
  /** Other bots' Telegram usernames, without @, lowercased. Only these @mentions count as another bot. */
  peerBotUsernames: ReadonlySet<string>;
  /** Other bots' Telegram user ids. A reply to one of these is for that bot, even if is_bot is missing. */
  peerBotIds: ReadonlySet<string>;
  /** Telegram user ids whose group messages wake bots even with no explicit address. */
  wakeOnAnyFrom: ReadonlySet<string>;
  /** How long a one-bot conversation stays the focus. Seconds. */
  focusWindowSeconds: number;
  /**
   * Owner burst window in ms: after the first owner message the bridge waits
   * this long (restarting on each new owner message) so the whole burst is one
   * wake. 0 turns batching off and every message wakes on its own.
   */
  batchWindowMs: number;
  /** Hard cap on one burst, measured from its first message. Ms. */
  batchMaxMs: number;
  /** Most messages kept in one burst; the next one starts a new burst. */
  batchMaxMessages: number;
  /** Label written on this bot's transcript lines. Empty falls back to the username. */
  botDisplayName: string;
  /**
   * When true, short_term is read from the shared transcript. On Workers that
   * also needs the TRANSCRIPT binding. The env name is not the binding name:
   * a var and a binding cannot share one name.
   */
  sharedTranscript: boolean;
  replyTokenTtlSeconds: number;
  typingRefreshMs: number;
  /** Initial lease per wake; each interim /send or heartbeat renews it from "now". */
  typingLeaseMs: number;
  /** Hard ceiling per wake, measured from the wake's start. */
  typingMaxMs: number;
  /** Emoji set on the triggering message while the wake runs, or null when disabled. */
  progressReaction: string | null;
  /** Silent line sent when Grok Bot does not accept a wake, or null when disabled. */
  forwardFailureText: string | null;
  /** Phase 3 experiment: sendMessageDraft "Thinking…" placeholder in private chats. */
  draftPlaceholder: boolean;
  contextLimit: number;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  bridgeAck: boolean;
  fastGreeting: boolean;
  outboundApiKey: string | null;
  codexFileDelivery: { key: string; ownerId: string } | null;
  maxBodyBytes: number;
  /** Largest file the bridge downloads from Telegram or uploads to it, in bytes. Telegram's own getFile limit is 20 MB. */
  maxFileBytes: number;
  dedupeTtlMs: number;
  allowInsecureWebhook: boolean;
  /** Names of settings that were present but rejected. Never contains values. */
  problems: string[];
}

/** Reply-token signing key. Tokens can be brute-forced offline, so require real entropy. */
export const MIN_REPLY_SECRET_LENGTH = 32;
/** Long-lived bearer key for proactive sends. */
export const MIN_OUTBOUND_KEY_LENGTH = 32;
/** Telegram's secret_token: 1-256 chars of A-Z, a-z, 0-9, _ and -. We also require a floor. */
export const MIN_WEBHOOK_SECRET_LENGTH = 16;

export type EnvSource = Record<string, string | undefined> | {
  [key: string]: unknown;
};

function readString(env: EnvSource, key: string): string {
  const value = env[key];
  return typeof value === "string" ? value.trim() : "";
}

function readBool(env: EnvSource, key: string): boolean {
  const value = readString(env, key).toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function readInt(env: EnvSource, key: string, fallback: number): number {
  const raw = readString(env, key);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

function readBoundedInt(env: EnvSource, key: string, fallback: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, readInt(env, key, fallback)));
}

export const DEFAULT_PROGRESS_REACTION = "👀";
export const DEFAULT_FORWARD_FAILURE_TEXT = "Sorry — I couldn't pick that up just now. Mind sending it again?";
const DISABLED_VALUES = new Set(["off", "none", "false", "0", "no", "disabled"]);

export function isAllowedReaction(emoji: string): boolean {
  const bare = emoji.replaceAll("\uFE0F", "");
  return TELEGRAM_REACTION_EMOJI.includes(bare);
}

/** "" means the default, "off" (and friends) disables, anything else must be an allowed emoji. */
export function parseReaction(raw: string, problems: string[]): string | null {
  if (!raw) return DEFAULT_PROGRESS_REACTION;
  if (DISABLED_VALUES.has(raw.toLowerCase())) return null;
  if (isAllowedReaction(raw)) return raw;
  problems.push("PROGRESS_REACTION");
  return DEFAULT_PROGRESS_REACTION;
}

export function parseFailureText(raw: string): string | null {
  if (!raw) return DEFAULT_FORWARD_FAILURE_TEXT;
  if (DISABLED_VALUES.has(raw.toLowerCase())) return null;
  return cleanText(raw, 500).trim() || DEFAULT_FORWARD_FAILURE_TEXT;
}

/** Canonical decimal form of a Telegram id, or null. "042" and "+42" are not ids. */
export function canonicalId(raw: string): string | null {
  const id = raw.trim();
  if (!/^-?(?:0|[1-9]\d*)$/.test(id)) return null;
  const value = Number(id);
  if (!Number.isSafeInteger(value) || value === 0) return null;
  return String(value);
}

export function parseIdList(raw: string, rejected?: string[]): string[] {
  const ids: string[] = [];
  for (const part of raw.split(",")) {
    if (!part.trim()) continue;
    const id = canonicalId(part);
    if (id) ids.push(id);
    else rejected?.push(part.trim());
  }
  return ids;
}

export function isValidWebhookSecret(value: string): boolean {
  return value.length >= MIN_WEBHOOK_SECRET_LENGTH && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * PUBLIC_BASE_URL goes into every wake as reply.send_url, so the assistant will
 * send its bearer token there. Require https (http only for localhost), and no
 * credentials, query, or fragment.
 */
export function normalizePublicBaseUrl(raw: string): string {
  if (!raw) return "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  const httpsOk = url.protocol === "https:";
  const localOk = url.protocol === "http:" && isLocalHost(url.hostname);
  if (!httpsOk && !localOk) return "";
  if (url.username || url.password || url.search || url.hash) return "";
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** Comma-separated Telegram usernames. A leading @ is ignored. Invalid tokens are skipped. */
export function parseBotUsernames(raw: string, problems: string[], problemKey: string): ReadonlySet<string> {
  const names = new Set<string>();
  if (!raw.trim()) return names;
  let invalid = false;
  let count = 0;
  for (const part of raw.split(",")) {
    const token = part.trim().replace(/^@/, "");
    if (!token) continue;
    count += 1;
    if (count > 32 || !/^[A-Za-z0-9_]{1,32}$/.test(token)) {
      invalid = true;
      if (count > 32) break;
      continue;
    }
    names.add(token.toLowerCase());
  }
  if (invalid) problems.push(problemKey);
  return names;
}

export function parseCommandList(raw: string): string[] {
  const names: string[] = [];
  const source = raw.trim() ? raw : DEFAULT_WAKE_COMMANDS.join(",");
  for (const part of source.split(",")) {
    const name = part.trim().replace(/^\//, "").toLowerCase();
    if (/^[a-z0-9_]{1,32}$/.test(name)) names.push(name);
  }
  return names;
}

export function normalizeUsername(raw: string): string {
  return raw.trim().replace(/^@/, "");
}

function readDriveServiceAccount(value: string): DriveSandboxConfig["serviceAccount"] | null {
  try {
    const account = JSON.parse(value) as {
      type?: string; client_email?: string; private_key?: string; private_key_id?: string;
    } | null;
    if (account?.type !== "service_account" || typeof account.client_email !== "string" ||
        !/^[\w.-]+@[\w.-]+\.iam\.gserviceaccount\.com$/u.test(account.client_email) ||
        typeof account.private_key !== "string") return null;
    const pem = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END PRIVATE KEY-----$/u.exec(account.private_key.trim());
    const key = pem?.[1]?.replace(/\s+/gu, "");
    return key && key.length >= 1024 && key.length <= 8192
      ? { email: account.client_email, key, keyId: account.private_key_id } : null;
  } catch {
    return null;
  }
}

export function loadConfig(env: EnvSource): Config {
  const username = normalizeUsername(readString(env, "TELEGRAM_BOT_USERNAME"));
  const token = readString(env, "TELEGRAM_BOT_TOKEN");
  const openaiModel = readString(env, "OPENAI_MODEL");
  const inferredBotId = openaiModel && isPlausibleBotToken(token) ? token.split(":", 1)[0] : "";
  const botId = readString(env, "TELEGRAM_BOT_ID") || inferredBotId;
  const outbound = readString(env, "OUTBOUND_API_KEY");
  const prefixRaw = readString(env, "PATH_PREFIX");
  let pathPrefix = "";
  if (prefixRaw && prefixRaw !== "/") {
    pathPrefix = prefixRaw.startsWith("/") ? prefixRaw : `/${prefixRaw}`;
    pathPrefix = pathPrefix.replace(/\/+$/, "");
  }
  const problems: string[] = [];
  if (openaiModel && readBool(env, "VAULT_JOURNAL_REQUIRED")) {
    if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(readString(env, "VAULT_GITHUB_REPO"))) problems.push("VAULT_GITHUB_REPO");
    if (!readString(env, "VAULT_GITHUB_TOKEN")) problems.push("VAULT_GITHUB_TOKEN");
  }
  const webhookSecret = readString(env, "TELEGRAM_WEBHOOK_SECRET");
  if (webhookSecret && !isValidWebhookSecret(webhookSecret)) problems.push("TELEGRAM_WEBHOOK_SECRET");
  const replySecret = readString(env, "REPLY_TOKEN_SECRET");
  if (replySecret && replySecret.length < MIN_REPLY_SECRET_LENGTH) problems.push("REPLY_TOKEN_SECRET");
  if (outbound && outbound.length < MIN_OUTBOUND_KEY_LENGTH) problems.push("OUTBOUND_API_KEY");
  const baseRaw = readString(env, "PUBLIC_BASE_URL");
  const publicBaseUrl = normalizePublicBaseUrl(baseRaw);
  if (baseRaw && !publicBaseUrl) problems.push("PUBLIC_BASE_URL");
  const rejectedUsers: string[] = [];
  const rejectedChats: string[] = [];
  const allowlistUserIds = new Set(parseIdList(readString(env, "ALLOWLIST_USER_IDS"), rejectedUsers));
  const allowlistChatIds = new Set(parseIdList(readString(env, "ALLOWLIST_CHAT_IDS"), rejectedChats));
  if (rejectedUsers.length > 0) problems.push("ALLOWLIST_USER_IDS");
  if (rejectedChats.length > 0) problems.push("ALLOWLIST_CHAT_IDS");
  const grokWebhookUrl = readString(env, "GROK_WEBHOOK_URL");
  const allowInsecureWebhook = readBool(env, "ALLOW_INSECURE_WEBHOOK");
  if (grokWebhookUrl && !isUsableGrokUrl(grokWebhookUrl, allowInsecureWebhook)) problems.push("GROK_WEBHOOK_URL");
  // Typing lasts "5 seconds or less", so refresh well inside that.
  const typingRefreshMs = readBoundedInt(env, "TYPING_REFRESH_MS", 3000, 1000, 4500);
  const typingMaxMs = readBoundedInt(env, "TYPING_MAX_MS", 1_800_000, 60_000, 7_200_000);
  const typingLeaseMs = Math.min(typingMaxMs, readBoundedInt(env, "TYPING_LEASE_MS", 600_000, 60_000, 3_600_000));
  const progressReaction = parseReaction(readString(env, "PROGRESS_REACTION"), problems);
  const batchWindowMs = readBoundedInt(env, "BATCH_WINDOW_SECONDS", 4, 0, 15) * 1000;
  const batchMaxMs = Math.max(batchWindowMs, readBoundedInt(env, "BATCH_MAX_SECONDS", 20, 1, 25) * 1000);
  const wakeNames = parseWakeNames(readString(env, "WAKE_NAMES"), problems, "WAKE_NAMES");
  const wakeAllNames = parseWakeNames(readString(env, "WAKE_ALL_NAMES"), problems, "WAKE_ALL_NAMES");
  const peerWakeNames = parseWakeNames(readString(env, "PEER_WAKE_NAMES"), problems, "PEER_WAKE_NAMES");
  const peerBotUsernames = parseBotUsernames(readString(env, "PEER_BOT_USERNAMES"), problems, "PEER_BOT_USERNAMES");
  const rejectedPeerIds: string[] = [];
  const peerBotIds = new Set(parseIdList(readString(env, "PEER_BOT_IDS"), rejectedPeerIds));
  if (rejectedPeerIds.length > 0) problems.push("PEER_BOT_IDS");
  const rejectedAmbient: string[] = [];
  const wakeOnAnyFrom = new Set(parseIdList(readString(env, "WAKE_ON_ANY_FROM"), rejectedAmbient));
  if (rejectedAmbient.length > 0 ||
      (openaiModel && readBool(env, "VAULT_JOURNAL_REQUIRED") && wakeOnAnyFrom.size === 0)) {
    problems.push("WAKE_ON_ANY_FROM");
  }
  const codexKey = readString(env, "CODEX_FILE_DELIVERY_KEY");
  const [codexOwnerId] = wakeOnAnyFrom;
  const codexFileDelivery = codexKey.length >= MIN_OUTBOUND_KEY_LENGTH &&
    codexKey !== outbound && !codexKey.startsWith("v1.") &&
    rejectedAmbient.length === 0 && wakeOnAnyFrom.size === 1 && codexOwnerId && /^[1-9]\d*$/.test(codexOwnerId)
    ? { key: codexKey, ownerId: codexOwnerId }
    : null;
  if (codexKey && !codexFileDelivery) problems.push("CODEX_FILE_DELIVERY_KEY");
  const vaultRepo = readString(env, "VAULT_GITHUB_REPO");
  const vaultToken = readString(env, "VAULT_GITHUB_TOKEN");
  let driveSandbox: DriveSandboxConfig | null = null;
  if (readBool(env, "NAOMI_DRIVE_ENABLED")) {
    const folderId = readString(env, "NAOMI_DRIVE_FOLDER_ID");
    const sourceId = readString(env, "NAOMI_DRIVE_SOURCE_ID");
    const copyId = readString(env, "NAOMI_DRIVE_COPY_ID");
    const chatId = readString(env, "NAOMI_DRIVE_CHAT_ID");
    const serviceAccount = readDriveServiceAccount(readString(env, "NAOMI_DRIVE_SERVICE_ACCOUNT"));
    const ids = [folderId, sourceId, copyId];
    if (openaiModel && wakeOnAnyFrom.size === 1 && /^-\d+$/.test(chatId) && allowlistChatIds.has(chatId) &&
        serviceAccount && /^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(vaultRepo) && vaultToken && ids.every(id => /^[\w-]{10,120}$/.test(id)) && new Set(ids).size === ids.length) {
      driveSandbox = { folderId, sourceId, copyId, chatId, serviceAccount };
    } else {
      problems.push("NAOMI_DRIVE_SANDBOX");
    }
  }
  return {
    telegramBotToken: token,
    telegramWebhookSecret: isValidWebhookSecret(webhookSecret) ? webhookSecret : "",
    telegramBotUsername: /^[A-Za-z0-9_]{1,32}$/.test(username) ? username : "",
    telegramBotId: /^\d+$/.test(botId) ? botId : null,
    openaiModel,
    openaiApiKey: readString(env, "OPENAI_API_KEY"),
    mailStatusUrl: readString(env, "NAOMI_MAIL_STATUS_URL"),
    openaiWebSearch: readBool(env, "OPENAI_WEB_SEARCH"),
    openaiWordDocument: readBool(env, "OPENAI_WORD_DOCUMENT"),
    openaiExcelDocument: readBool(env, "OPENAI_EXCEL_DOCUMENT"),
    openaiPowerPointDocument: readBool(env, "OPENAI_POWERPOINT_DOCUMENT"),
    openaiPowerPointEdit: readBool(env, "OPENAI_POWERPOINT_EDIT"),
    testWorkspaceChatId: readString(env, "NAOMI_TEST_WORKSPACE_CHAT_ID"),
    driveSandbox,
    vaultRepo,
    vaultToken,
    workspaceGitHubOwner: readString(env, "WORKSPACE_GITHUB_OWNER").toLowerCase(),
    workspaceGitHubToken: readString(env, "WORKSPACE_GITHUB_TOKEN"),
    grokWebhookUrl,
    grokWebhookSenderKey: readString(env, "GROK_WEBHOOK_SENDER_KEY"),
    replyTokenSecret: replySecret.length >= MIN_REPLY_SECRET_LENGTH ? replySecret : "",
    publicBaseUrl,
    pathPrefix,
    allowlistUserIds,
    allowlistChatIds,
    wakeCommands: new Set(parseCommandList(readString(env, "WAKE_COMMANDS"))),
    wakeNames,
    wakeAllNames,
    peerWakeNames,
    peerBotUsernames,
    peerBotIds,
    wakeOnAnyFrom,
    focusWindowSeconds: readBoundedInt(env, "FOCUS_WINDOW_SECONDS", 600, 0, 7 * 24 * 3600),
    batchWindowMs,
    batchMaxMs,
    batchMaxMessages: readBoundedInt(env, "BATCH_MAX_MESSAGES", 25, 1, 40),
    botDisplayName: cleanLabel(readString(env, "BOT_DISPLAY_NAME")) ?? "",
    sharedTranscript: readBool(env, "SHARED_TRANSCRIPT"),
    replyTokenTtlSeconds: readBoundedInt(env, "REPLY_TOKEN_TTL_SECONDS", 1800, 60, 3600),
    typingRefreshMs,
    typingLeaseMs,
    typingMaxMs,
    progressReaction,
    forwardFailureText: parseFailureText(readString(env, "FORWARD_FAILURE_TEXT")),
    draftPlaceholder: readBool(env, "TELEGRAM_DRAFT_PLACEHOLDER"),
    contextLimit: Math.max(1, readInt(env, "CONTEXT_LIMIT", 10)),
    rateLimitMax: Math.max(1, readInt(env, "RATE_LIMIT_MAX", 20)),
    rateLimitWindowMs: Math.max(1000, readInt(env, "RATE_LIMIT_WINDOW_MS", 60_000)),
    bridgeAck: readBool(env, "BRIDGE_ACK"),
    fastGreeting: readBool(env, "FAST_GREETING"),
    outboundApiKey: outbound.length >= MIN_OUTBOUND_KEY_LENGTH ? outbound : null,
    codexFileDelivery,
    maxBodyBytes: Math.max(1024, readInt(env, "MAX_BODY_BYTES", 1_000_000)),
    maxFileBytes: readBoundedInt(env, "MAX_FILE_BYTES", MAX_FILE_BYTES_LIMIT, 1024, MAX_FILE_BYTES_LIMIT),
    dedupeTtlMs: Math.max(1000, readInt(env, "DEDUPE_TTL_MS", 86_400_000)),
    allowInsecureWebhook,
    problems,
  };
}

/**
 * Settings without which a long-running process should refuse to start: no
 * webhook secret means no authentication, and without a reply secret or public
 * base URL every wake would be dropped.
 */
export function fatalConfigProblems(config: Config): string[] {
  const fatal: string[] = [];
  if (!config.telegramWebhookSecret) fatal.push("TELEGRAM_WEBHOOK_SECRET");
  if (!config.replyTokenSecret) fatal.push("REPLY_TOKEN_SECRET");
  if (!config.publicBaseUrl) fatal.push("PUBLIC_BASE_URL");
  return fatal;
}

export function isUsableGrokUrl(raw: string, allowInsecure: boolean): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  return url.protocol === "https:" || (allowInsecure && url.protocol === "http:");
}

export interface ConfigStatus {
  telegram_bot_token: boolean;
  telegram_webhook_secret: boolean;
  bot_username: boolean;
  openai_api_key?: boolean;
  grok_webhook_url?: boolean;
  grok_webhook_sender_key?: boolean;
  reply_token_secret: boolean;
  public_base_url: boolean;
  allowlist: boolean;
}

export function configStatus(config: Config): ConfigStatus {
  return {
    telegram_bot_token: isPlausibleBotToken(config.telegramBotToken),
    telegram_webhook_secret: config.telegramWebhookSecret.length > 0,
    bot_username: config.telegramBotUsername.length > 0,
    ...(config.openaiModel
      ? { openai_api_key: config.openaiApiKey.length > 0 }
      : {
          grok_webhook_url: isUsableGrokUrl(config.grokWebhookUrl, config.allowInsecureWebhook),
          grok_webhook_sender_key: config.grokWebhookSenderKey.length > 0,
        }),
    reply_token_secret: config.replyTokenSecret.length > 0,
    public_base_url: config.publicBaseUrl.length > 0,
    allowlist: config.allowlistUserIds.size > 0 || config.allowlistChatIds.size > 0,
  };
}

export function isPlausibleBotToken(token: string): boolean {
  return /^\d+:[A-Za-z0-9_-]+$/.test(token);
}
