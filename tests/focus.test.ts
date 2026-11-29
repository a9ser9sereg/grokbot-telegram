import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/core/handler.js";
import { mentionedUsernames, mentionsOtherBot } from "../src/core/address.js";
import { conversationFocus } from "../src/core/focus.js";
import { loadConfig } from "../src/core/config.js";
import { scopeKey } from "../src/core/store.js";
import { MemoryTranscript, type TranscriptEntry } from "../src/core/transcript.js";
import { SCHEMA_VERSION, type TelegramUpdate } from "../src/core/types.js";
import type { AppDeps } from "../src/core/deps.js";
import {
  createFetchMock,
  createTestApp,
  groupUpdate,
  postUpdate,
  testEnv,
  type RecordedCall,
} from "./helpers.js";

const OWNER = 452272222;
const T0 = 1_700_000_000;

function wakes(calls: RecordedCall[]): {
  addressed_how: string;
  message: { text: string };
  short_term: { text: string; from: { is_bot: boolean } | null }[];
  reply: { token: string };
}[] {
  return calls
    .filter((call) => call.url.startsWith("https://grok.example/hook"))
    .map((call) => call.body as ReturnType<typeof wakes>[number]);
}

function fetchWithIds(start: number): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  let next = start;
  return createFetchMock((call) => {
    if (call.url.endsWith("/sendMessage")) {
      next += 1;
      return Response.json({ ok: true, result: { message_id: next } });
    }
    if (/\/(sendChatAction|setMessageReaction|sendMessageDraft)$/.test(call.url)) {
      return Response.json({ ok: true, result: true });
    }
    if (call.url.startsWith("https://grok.example/hook")) return new Response("accepted", { status: 202 });
    return new Response("unexpected", { status: 500 });
  });
}

async function send(deps: AppDeps, token: string, text: string): Promise<Response> {
  return handleRequest(new Request("https://bridge.example/send", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ chat_id: "-500", text, final: true }),
  }), deps);
}

function ownerUpdate(text: string, updateId: number, date: number, extra: Parameters<typeof groupUpdate>[0] = { text }): TelegramUpdate {
  const update = groupUpdate({ ...extra, text, updateId, userId: extra.userId ?? OWNER });
  const message = update.message ?? update.edited_message;
  if (message) message.date = date;
  return update;
}

interface BotApp {
  deps: AppDeps;
  tasks: Promise<unknown>[];
  calls: RecordedCall[];
  logs: Record<string, unknown>[];
}

function makeBot(options: {
  names: string;
  peers: string;
  peerBots: string;
  display: string;
  username: string;
  botId: string;
  peerIds?: string;
  transcript: MemoryTranscript | null;
  idBase: number;
  window?: string;
  shared?: boolean;
}): BotApp {
  const fetch = fetchWithIds(options.idBase);
  const logs: Record<string, unknown>[] = [];
  const app = createTestApp({
    env: testEnv({
      SHARED_TRANSCRIPT: options.shared === false ? "false" : "true",
      WAKE_ON_ANY_FROM: String(OWNER),
      WAKE_NAMES: options.names,
      PEER_WAKE_NAMES: options.peers,
      PEER_BOT_USERNAMES: options.peerBots,
      WAKE_ALL_NAMES: "все,девочки",
      BOT_DISPLAY_NAME: options.display,
      TELEGRAM_BOT_USERNAME: options.username,
      TELEGRAM_BOT_ID: options.botId,
      PEER_BOT_IDS: options.peerIds ?? "",
      FOCUS_WINDOW_SECONDS: options.window ?? "600",
      CONTEXT_LIMIT: "20",
    }),
    transcript: options.transcript,
    fetchImpl: fetch.fetchImpl,
    log: (event) => logs.push(event),
  });
  return { deps: app.deps, tasks: app.tasks, calls: fetch.calls, logs };
}

function cast(shared: MemoryTranscript | null, sharedFlag = true) {
  return {
    helen: makeBot({
      names: "Хелен", peers: "Эмбер,Лиана", peerBots: "Embergrog_bot,Lianagrog_bot", display: "Хелен",
      username: "helengrog_bot", botId: "999", peerIds: "1001,1002", transcript: shared, idBase: 2100, shared: sharedFlag,
    }),
    ember: makeBot({
      names: "Эмбер", peers: "Хелен,Лиана", peerBots: "helengrog_bot,Lianagrog_bot", display: "Эмбер",
      username: "Embergrog_bot", botId: "1001", peerIds: "999,1002", transcript: shared, idBase: 3100, shared: sharedFlag,
    }),
    liana: makeBot({
      names: "Лиана", peers: "Хелен,Эмбер", peerBots: "helengrog_bot,Embergrog_bot", display: "Лиана",
      username: "Lianagrog_bot", botId: "1002", peerIds: "999,1001", transcript: shared, idBase: 4100, shared: sharedFlag,
    }),
  };
}

async function deliver(bots: BotApp[], update: TelegramUpdate): Promise<void> {
  for (const bot of bots) await postUpdate(bot.deps, bot.tasks, update);
}

function hows(bot: BotApp): string[] {
  return wakes(bot.calls).map((wake) => wake.addressed_how);
}

describe("owner focus", () => {
  it("wakes every bridge on an ambient owner message when nobody has the conversation", async () => {
    const bots = cast(new MemoryTranscript());
    const all = [bots.helen, bots.ember, bots.liana];
    await deliver(all, ownerUpdate("привет", 1, T0));
    expect(hows(bots.helen)).toEqual(["ambient"]);
    expect(hows(bots.ember)).toEqual(["ambient"]);
    expect(hows(bots.liana)).toEqual(["ambient"]);
    const botLine = ownerUpdate("привет", 2, T0);
    if (botLine.message?.from) botLine.message.from.is_bot = true;
    await deliver(all, botLine);
    expect(hows(bots.helen)).toEqual(["ambient"]);
  });

  it("keeps the other two silent once one bot has answered, including before that reply", async () => {
    const bots = cast(new MemoryTranscript());
    const all = [bots.helen, bots.ember, bots.liana];
    await deliver(all, ownerUpdate("Эмбер, ты тут?", 1, T0));
    expect(hows(bots.ember)).toEqual(["name"]);
    expect(hows(bots.helen)).toEqual([]);
    expect(hows(bots.liana)).toEqual([]);
    expect(JSON.stringify(bots.helen.logs)).not.toContain("Эмбер");

    await deliver(all, ownerUpdate("ну и что?", 2, T0 + 30));
    expect(hows(bots.ember)).toEqual(["name", "ambient"]);
    expect(hows(bots.helen)).toEqual([]);
    expect(hows(bots.liana)).toEqual([]);
    expect(bots.helen.logs).toContainEqual(expect.objectContaining({ reason: "focus_elsewhere" }));
    expect(wakes(bots.ember.calls).at(-1)?.short_term.at(-1)).not.toHaveProperty("reply_to_bot_id");
  });

  it("uses a single reply as focus, and drops it after the window", async () => {
    const live = cast(new MemoryTranscript());
    const liveAll = [live.helen, live.ember, live.liana];
    await deliver(liveAll, ownerUpdate("привет", 1, T0));
    const token = wakes(live.ember.calls).at(-1)?.reply.token ?? "";
    expect((await send(live.ember.deps, token, "Я тут.")).status).toBe(200);

    const before = live.helen.calls.length;
    await deliver(liveAll, ownerUpdate("а дальше?", 2, T0 + 600));
    expect(hows(live.ember)).toEqual(["ambient", "ambient"]);
    expect(hows(live.helen)).toEqual(["ambient"]);
    expect(hows(live.liana)).toEqual(["ambient"]);
    expect(live.helen.calls.slice(before).some((call) => call.url.includes("sendChatAction"))).toBe(false);
    expect(wakes(live.ember.calls).at(-1)?.short_term.map((item) => item.text)).toEqual(["привет", "Я тут."]);

    const stale = cast(new MemoryTranscript());
    const staleAll = [stale.helen, stale.ember, stale.liana];
    await deliver(staleAll, ownerUpdate("привет", 1, T0));
    const staleToken = wakes(stale.ember.calls).at(-1)?.reply.token ?? "";
    await send(stale.ember.deps, staleToken, "Я тут.");
    await deliver(staleAll, ownerUpdate("давно не писал", 2, T0 + 601));
    expect(hows(stale.helen)).toEqual(["ambient", "ambient"]);
    expect(hows(stale.ember)).toEqual(["ambient", "ambient"]);
    expect(hows(stale.liana)).toEqual(["ambient", "ambient"]);
  });

  it("moves focus when the owner names or mentions another bot", async () => {
    const bots = cast(new MemoryTranscript());
    const all = [bots.helen, bots.ember, bots.liana];
    await deliver(all, ownerUpdate("привет", 1, T0));
    await send(bots.ember.deps, wakes(bots.ember.calls).at(-1)?.reply.token ?? "", "Я тут.");

    await deliver(all, ownerUpdate("Хелен, глянь", 2, T0 + 20));
    expect(hows(bots.helen)).toEqual(["ambient", "name"]);
    expect(hows(bots.ember)).toEqual(["ambient"]);
    expect(hows(bots.liana)).toEqual(["ambient"]);

    await deliver(all, ownerUpdate("и ещё деталь", 3, T0 + 40));
    expect(hows(bots.helen)).toEqual(["ambient", "name", "ambient"]);
    expect(hows(bots.ember)).toEqual(["ambient"]);
    expect(hows(bots.liana)).toEqual(["ambient"]);

    const mention = "@Embergrog_bot вернись";
    await deliver(all, ownerUpdate(mention, 4, T0 + 50, {
      text: mention,
      entities: [{ type: "mention", offset: 0, length: mention.indexOf(" ") }],
    }));
    expect(hows(bots.ember)).toEqual(["ambient", "mention"]);
    expect(hows(bots.helen)).toEqual(["ambient", "name", "ambient"]);
    expect(hows(bots.liana)).toEqual(["ambient"]);

    await deliver(all, ownerUpdate("ну?", 5, T0 + 60));
    expect(hows(bots.ember)).toEqual(["ambient", "mention", "ambient"]);
    expect(hows(bots.helen)).toEqual(["ambient", "name", "ambient"]);
  });

  it("keeps focus through an email or a human @mention, and moves it for a peer bot", async () => {
    const peers = new Set(["embergrog_bot", "lianagrog_bot"]);
    expect(mentionedUsernames("пиши на user@yandex.ru и user@Embergrog_bot")).toEqual([]);
    expect(mentionedUsernames("спроси @ivan и @Embergrog_bot")).toEqual(["ivan", "embergrog_bot"]);
    expect(mentionsOtherBot("user@yandex.ru", peers)).toBe(false);
    expect(mentionsOtherBot("user@Embergrog_bot", peers)).toBe(false);
    expect(mentionsOtherBot("@ivan", peers)).toBe(false);
    expect(mentionsOtherBot("@Embergrog_bot", peers)).toBe(true);

    const bots = cast(new MemoryTranscript());
    const all = [bots.helen, bots.ember, bots.liana];
    await deliver(all, ownerUpdate("Хелен", 1, T0));
    await deliver(all, ownerUpdate("пиши на user@yandex.ru и user@Embergrog_bot", 2, T0 + 10));
    expect(hows(bots.helen)).toEqual(["name", "ambient"]);
    expect(hows(bots.ember)).toEqual([]);
    expect(hows(bots.liana)).toEqual([]);

    await send(bots.helen.deps, wakes(bots.helen.calls).at(-1)?.reply.token ?? "", "записала");
    await deliver(all, ownerUpdate("спроси @ivan", 3, T0 + 20));
    expect(hows(bots.helen)).toEqual(["name", "ambient", "ambient"]);
    expect(hows(bots.ember)).toEqual([]);
    expect(hows(bots.liana)).toEqual([]);

    const mention = "@Embergrog_bot";
    await deliver(all, ownerUpdate(mention, 4, T0 + 30, {
      text: mention,
      entities: [{ type: "mention", offset: 0, length: mention.length }],
    }));
    expect(hows(bots.ember)).toEqual(["mention"]);
    expect(hows(bots.helen)).toEqual(["name", "ambient", "ambient"]);
    expect(hows(bots.liana)).toEqual([]);
  });

  it("follows a reply to this bot, then a reply to a peer", async () => {
    const bots = cast(new MemoryTranscript());
    const all = [bots.helen, bots.ember, bots.liana];
    await deliver(all, ownerUpdate("Хелен", 1, T0));
    const toHelen = {
      message_id: 80,
      text: "слушаю",
      chat: { id: -500, type: "supergroup" },
      from: { id: 999, is_bot: true, username: "helengrog_bot" },
    };
    await deliver(all, ownerUpdate("да", 2, T0 + 10, { text: "да", replyTo: toHelen }));
    expect(hows(bots.helen)).toEqual(["name", "reply"]);
    expect(hows(bots.ember)).toEqual([]);
    expect(hows(bots.liana)).toEqual([]);

    await deliver(all, ownerUpdate("и ещё", 3, T0 + 20));
    expect(hows(bots.helen)).toEqual(["name", "reply", "ambient"]);
    expect(hows(bots.ember)).toEqual([]);

    const toEmber = {
      message_id: 81,
      text: "я",
      chat: { id: -500, type: "supergroup" },
      from: { id: 1001, is_bot: true, username: "Embergrog_bot" },
    };
    await deliver(all, ownerUpdate("вот это", 4, T0 + 30, { text: "вот это", replyTo: toEmber }));
    expect(hows(bots.ember)).toEqual(["reply"]);
    expect(hows(bots.helen)).toEqual(["name", "reply", "ambient"]);
    expect(hows(bots.liana)).toEqual([]);

    await deliver(all, ownerUpdate("ну?", 5, T0 + 40));
    expect(hows(bots.ember)).toEqual(["reply", "ambient"]);
    expect(hows(bots.helen)).toEqual(["name", "reply", "ambient"]);
    expect(hows(bots.liana)).toEqual([]);
  });

  describe("a reply to one bot's message", () => {
    const toBot = (id: number, username: string | undefined, messageId = 90) => ({
      message_id: messageId,
      text: "готово, вот версия",
      chat: { id: -500, type: "supergroup" },
      from: { id, is_bot: true, first_name: "bot", ...(username ? { username } : {}) },
    });

    it("wakes only that bot, with no name in the text (Помощницы 18:36)", async () => {
      const bots = cast(new MemoryTranscript());
      const all = [bots.helen, bots.ember, bots.liana];
      await deliver(all, ownerUpdate("Пришли последнюю версию", 1, T0, {
        text: "Пришли последнюю версию",
        replyTo: toBot(1001, "Embergrog_bot"),
      }));
      expect(hows(bots.ember)).toEqual(["reply"]);
      expect(hows(bots.helen)).toEqual([]);
      expect(hows(bots.liana)).toEqual([]);
      expect(bots.liana.logs.some((log) => log.reason === "addressed_elsewhere")).toBe(true);
    });

    it("still silences the others when Liana was the current conversation", async () => {
      const bots = cast(new MemoryTranscript());
      const all = [bots.helen, bots.ember, bots.liana];
      await deliver(all, ownerUpdate("Лиана", 1, T0));
      await send(bots.liana.deps, wakes(bots.liana.calls).at(-1)?.reply.token ?? "", "слушаю");
      await deliver(all, ownerUpdate("Пришли последнюю версию", 2, T0 + 20, {
        text: "Пришли последнюю версию",
        replyTo: toBot(1001, "Embergrog_bot"),
      }));
      expect(hows(bots.ember)).toEqual(["reply"]);
      expect(hows(bots.liana)).toEqual(["name"]);
      expect(hows(bots.helen)).toEqual([]);
    });

    it("recognises the target by id when the parent carries no username", async () => {
      const bots = cast(new MemoryTranscript());
      const all = [bots.helen, bots.ember, bots.liana];
      await deliver(all, ownerUpdate("Пришли последнюю версию", 1, T0, {
        text: "Пришли последнюю версию",
        replyTo: toBot(1001, undefined),
      }));
      expect(hows(bots.ember)).toEqual(["reply"]);
      expect(hows(bots.helen)).toEqual([]);
      expect(hows(bots.liana)).toEqual([]);
    });

    it("works with the shared transcript off, and for a reply to a bot we do not list", async () => {
      const bots = cast(null, false);
      const all = [bots.helen, bots.ember, bots.liana];
      await deliver(all, ownerUpdate("Пришли последнюю версию", 1, T0, {
        text: "Пришли последнюю версию",
        replyTo: toBot(1001, "Embergrog_bot"),
      }));
      expect(hows(bots.ember)).toEqual(["reply"]);
      expect(hows(bots.helen)).toEqual([]);
      expect(hows(bots.liana)).toEqual([]);
      await deliver(all, ownerUpdate("и ещё", 2, T0 + 5, {
        text: "и ещё",
        replyTo: toBot(777, "someotherbot", 91),
      }));
      expect(hows(bots.helen)).toEqual([]);
      expect(hows(bots.liana)).toEqual([]);
      expect(hows(bots.ember)).toEqual(["reply"]);
    });

    it("stays silent for the others when Telegram omits is_bot on the parent", async () => {
      const bots = cast(new MemoryTranscript());
      const all = [bots.helen, bots.ember, bots.liana];
      await deliver(all, ownerUpdate("Пришли последнюю версию", 1, T0, {
        text: "Пришли последнюю версию",
        replyTo: { message_id: 90, text: "готово", chat: { id: -500, type: "supergroup" }, from: { id: 1001, username: "Embergrog_bot" } },
      }));
      expect(hows(bots.ember)).toEqual(["reply"]);
      expect(hows(bots.helen)).toEqual([]);
      expect(hows(bots.liana)).toEqual([]);
      expect(bots.helen.logs.some((log) => log.reason === "addressed_elsewhere")).toBe(true);
    });

    it("recognises a peer by PEER_BOT_IDS when the parent has neither is_bot nor a username", async () => {
      const bots = cast(new MemoryTranscript());
      const all = [bots.helen, bots.ember, bots.liana];
      await deliver(all, ownerUpdate("Пришли последнюю версию", 1, T0, {
        text: "Пришли последнюю версию",
        replyTo: { message_id: 90, text: "готово", chat: { id: -500, type: "supergroup" }, from: { id: 1001 } },
      }));
      expect(hows(bots.ember)).toEqual(["reply"]);
      expect(hows(bots.helen)).toEqual([]);
      expect(hows(bots.liana)).toEqual([]);
    });

    it("uses the shared transcript when the parent only carries a message id, including after an ambient burst", async () => {
      const bots = cast(new MemoryTranscript());
      const all = [bots.helen, bots.ember, bots.liana];
      await deliver(all, ownerUpdate("привет", 1, T0));
      expect(hows(bots.helen)).toEqual(["ambient"]);
      expect(hows(bots.ember)).toEqual(["ambient"]);
      expect(hows(bots.liana)).toEqual(["ambient"]);
      const emberReply = await send(bots.ember.deps, wakes(bots.ember.calls).at(-1)?.reply.token ?? "", "Готово по презе.");
      const body = await emberReply.json() as { message_ids?: number[] };
      const emberMessageId = body.message_ids?.[0];
      expect(emberMessageId).toEqual(expect.any(Number));
      await send(bots.helen.deps, wakes(bots.helen.calls).at(-1)?.reply.token ?? "", "Я тоже тут.");
      await send(bots.liana.deps, wakes(bots.liana.calls).at(-1)?.reply.token ?? "", "И я.");

      await deliver(all, ownerUpdate("давай доработаем", 2, T0 + 40, {
        text: "давай доработаем",
        replyTo: { message_id: emberMessageId, chat: { id: -500, type: "supergroup" } },
      }));
      expect(hows(bots.ember)).toEqual(["ambient", "reply"]);
      expect(hows(bots.helen)).toEqual(["ambient"]);
      expect(hows(bots.liana)).toEqual(["ambient"]);
      expect(bots.helen.logs.some((log) => log.reason === "addressed_elsewhere")).toBe(true);
    });

    it("still wakes this bot when the reply-to-peer text names it directly", async () => {
      const bots = cast(new MemoryTranscript());
      const all = [bots.helen, bots.ember, bots.liana];
      await deliver(all, ownerUpdate("Хелен, глянь тоже", 1, T0, {
        text: "Хелен, глянь тоже",
        replyTo: { message_id: 90, text: "готово", chat: { id: -500, type: "supergroup" }, from: { id: 1001, username: "Embergrog_bot" } },
      }));
      expect(hows(bots.helen)).toEqual(["name"]);
      expect(hows(bots.ember)).toEqual(["reply"]);
      expect(hows(bots.liana)).toEqual([]);
    });

    it("lets a group wake word override the reply target", async () => {
      const bots = cast(new MemoryTranscript());
      const all = [bots.helen, bots.ember, bots.liana];
      await deliver(all, ownerUpdate("девочки, пришлите версию", 1, T0, {
        text: "девочки, пришлите версию",
        replyTo: toBot(1001, "Embergrog_bot"),
      }));
      expect(hows(bots.helen)).toEqual(["name"]);
      expect(hows(bots.ember)).toEqual(["reply"]);
      expect(hows(bots.liana)).toEqual(["name"]);
    });
  });

  it("wakes everyone on a group wake word and clears focus", async () => {
    const bots = cast(new MemoryTranscript());
    const all = [bots.helen, bots.ember, bots.liana];
    await deliver(all, ownerUpdate("Лиана", 1, T0));
    expect(hows(bots.liana)).toEqual(["name"]);
    await send(bots.liana.deps, wakes(bots.liana.calls).at(-1)?.reply.token ?? "", "слушаю");

    await deliver(all, ownerUpdate("девочки", 2, T0 + 10));
    expect(hows(bots.helen)).toEqual(["name"]);
    expect(hows(bots.ember)).toEqual(["name"]);
    expect(hows(bots.liana)).toEqual(["name", "name"]);
    await send(bots.liana.deps, wakes(bots.liana.calls).at(-1)?.reply.token ?? "", "мы все");

    await deliver(all, ownerUpdate("ещё раз", 3, T0 + 20));
    expect(hows(bots.helen)).toEqual(["name", "ambient"]);
    expect(hows(bots.ember)).toEqual(["name", "ambient"]);
    expect(hows(bots.liana)).toEqual(["name", "name", "ambient"]);
  });

  it("does not wake anyone for another person's ambient line", async () => {
    const bots = cast(new MemoryTranscript());
    const all = [bots.helen, bots.ember, bots.liana];
    await deliver(all, ownerUpdate("просто болтаем", 1, T0, { text: "просто болтаем", userId: 100 }));
    expect(hows(bots.helen)).toEqual([]);
    expect(hows(bots.ember)).toEqual([]);
    expect(hows(bots.liana)).toEqual([]);

    await deliver(all, ownerUpdate("Эмбер", 2, T0, { text: "Эмбер", userId: 100 }));
    expect(hows(bots.ember)).toEqual(["name"]);
    expect(hows(bots.helen)).toEqual([]);
    expect(hows(bots.liana)).toEqual([]);
  });

  it("wakes every bridge on each owner message when the transcript is off", async () => {
    const bots = cast(null, false);
    const all = [bots.helen, bots.ember, bots.liana];
    await deliver(all, ownerUpdate("привет", 1, T0));
    await send(bots.ember.deps, wakes(bots.ember.calls).at(-1)?.reply.token ?? "", "Я тут.");
    await deliver(all, ownerUpdate("ещё", 2, T0 + 30));
    expect(hows(bots.helen)).toEqual(["ambient", "ambient"]);
    expect(hows(bots.ember)).toEqual(["ambient", "ambient"]);
    expect(hows(bots.liana)).toEqual(["ambient", "ambient"]);
  });

  it("decides focus from the history before this message, even if a reply lands mid-push", async () => {
    const shared = new MemoryTranscript();
    const scope = scopeKey("-500", null);
    const helen = loadConfig(testEnv({
      WAKE_ON_ANY_FROM: String(OWNER),
      WAKE_NAMES: "Хелен",
      PEER_WAKE_NAMES: "Эмбер,Лиана",
      TELEGRAM_BOT_ID: "999",
      TELEGRAM_BOT_USERNAME: "helengrog_bot",
      BOT_DISPLAY_NAME: "Хелен",
      FOCUS_WINDOW_SECONDS: "600",
    }));
    const human = (id: number, text: string, date: number): TranscriptEntry => ({
      message_id: id, text, date, message_thread_id: null,
      from: { id: String(OWNER), username: "alex", first_name: "Алексей", last_name: null, is_bot: false },
    });
    const bot = (id: number, text: string, date: number, botId: string, username: string, display: string): TranscriptEntry => ({
      message_id: id, text, date, message_thread_id: null,
      from: { id: botId, username, first_name: display, last_name: null, is_bot: true },
    });
    await shared.push(scope, human(1, "привет", T0), 20);
    await shared.push(scope, bot(2, "я", T0, "1001", "Embergrog_bot", "Эмбер"), 20);
    const first = await shared.push(scope, human(3, "ещё", T0 + 10), 20);
    await shared.push(scope, bot(9, "уже отвечаю", T0 + 11, "999", "helengrog_bot", "Хелен"), 20);
    const second = await shared.push(scope, human(3, "ещё", T0 + 10), 20);
    expect(conversationFocus(first.preceding, helen, T0 + 10)).toBe("other");
    expect(conversationFocus(second.preceding, helen, T0 + 10)).toBe("other");
    expect(second.preceding.map((item) => item.message_id)).toEqual([1, 2]);
  });
});

describe("ambient schema", () => {
  it("allows addressed_how ambient", () => {
    const schema = JSON.parse(readFileSync(new URL(`../schema/wake-event.v${SCHEMA_VERSION}.json`, import.meta.url), "utf8")) as {
      properties: { addressed_how: { enum: string[] } };
    };
    expect(schema.properties.addressed_how.enum).toContain("ambient");
  });
});

it("gives a direct peer mention priority over an incidental group word", async () => {
  const bots = cast(new MemoryTranscript());
  const text = "@Embergrog_bot, пришли все варианты";
  await deliver([bots.helen, bots.ember, bots.liana], ownerUpdate(text, 1, T0, { text }));
  expect(hows(bots.helen)).toEqual([]);
  expect(hows(bots.ember)).toEqual(["mention"]);
  expect(hows(bots.liana)).toEqual([]);
});

it("routes a direct mention to its recipient even when the message replies to another bot", async () => {
  const bots = cast(new MemoryTranscript());
  const text = "@Embergrog_bot, ответь на вопрос";
  await deliver([bots.helen, bots.ember, bots.liana], ownerUpdate(text, 1, T0, {
    text, replyTo: { message_id: 90, text: "черновик", chat: { id: -500, type: "supergroup" }, from: { id: 1000, username: "Helengrog_bot", is_bot: true } },
  }));
  expect(hows(bots.helen)).toEqual([]);
  expect(hows(bots.ember)).toEqual(["mention"]);
  expect(hows(bots.liana)).toEqual([]);
});
