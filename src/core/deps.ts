import { collectSecrets, createLogger, safeErrorMessage, type Logger } from "./log.js";
import { loadConfig, type Config } from "./config.js";
import { MemoryStore, type Store } from "./store.js";
import type { Transcript } from "./transcript.js";
import { createStoreTyping, telegramEffects, type TypingController } from "./typing.js";
import type { JournalEntry } from "./journal.js";
import type { WakeEvent } from "./types.js";
import { createTelegramClient, type TelegramClient } from "./telegram.js";

export interface AppDeps {
  config: Config;
  store: Store;
  /** Shared history. Null unless this process was given one. The flag still has to be on. */
  transcript: Transcript | null;
  typing: TypingController;
  telegram: TelegramClient;
  fetchImpl: typeof fetch;
  runTestWorkspace?: () => Promise<Response>;
  runLongTestWorkspace?: () => Promise<Response>;
  enqueueOpenAI?: (wake: WakeEvent) => Promise<void>;
  enqueueJournal?: (entry: JournalEntry) => Promise<void>;
  waitUntil: (promise: Promise<unknown>) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: Logger;
}

export interface BuildDepsOptions {
  env: Record<string, string | undefined>;
  store?: Store;
  transcript?: Transcript | null;
  typing?: TypingController;
  typingMode?: "interval" | "once";
  fetchImpl?: typeof fetch;
  runTestWorkspace?: () => Promise<Response>;
  runLongTestWorkspace?: () => Promise<Response>;
  enqueueOpenAI?: (wake: WakeEvent) => Promise<void>;
  enqueueJournal?: (entry: JournalEntry) => Promise<void>;
  waitUntil?: (promise: Promise<unknown>) => void;
  now?: () => number;
  log?: Logger;
  sleep?: (ms: number) => Promise<void>;
}

export function buildDeps(options: BuildDepsOptions): AppDeps {
  const config = loadConfig(options.env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const store = options.store ?? new MemoryStore();
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? createLogger(collectSecrets([
    config.telegramBotToken,
    config.telegramWebhookSecret,
    config.grokWebhookSenderKey,
    config.openaiApiKey,
    config.mailStatusUrl,
    config.vaultToken,
    config.workspaceGitHubToken,
    config.replyTokenSecret,
    config.outboundApiKey ?? "",
  ]));
  const telegramOptions: Parameters<typeof createTelegramClient>[0] = {
    token: config.telegramBotToken,
    fetchImpl,
  };
  if (options.sleep) telegramOptions.sleep = options.sleep;
  const telegram = createTelegramClient(telegramOptions);
  const typing = options.typing ?? createStoreTyping({
    store,
    mode: options.typingMode ?? "interval",
    now,
    effects: telegramEffects(telegram, log),
  });
  return {
    config,
    store,
    transcript: options.transcript ?? null,
    typing,
    telegram,
    fetchImpl,
    runTestWorkspace: options.runTestWorkspace,
    runLongTestWorkspace: options.runLongTestWorkspace,
    enqueueOpenAI: options.enqueueOpenAI,
    enqueueJournal: options.enqueueJournal,
    waitUntil: options.waitUntil ?? ((promise) => {
      promise.catch(() => undefined);
    }),
    now,
    sleep: options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    log,
  };
}

export function runInBackground(deps: AppDeps, event: string, task: () => Promise<void>): void {
  const pending = task().catch((err: unknown) => {
    deps.log({ event, error: safeErrorMessage(err, []) });
  });
  deps.waitUntil(pending);
}
