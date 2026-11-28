import { describe, expect, it } from "vitest";
import { applyBurstAdd, emptyBurstState, trimMessage, type BurstItem } from "../src/core/burst.js";
import { handleDoFetch } from "../src/adapters/cloudflare/do-storage.js";
import { handleRequest } from "../src/core/handler.js";
import { isForwarded, forwardOrigin } from "../src/core/forward.js";
import { MemoryTranscript } from "../src/core/transcript.js";
import type { AppDeps } from "../src/core/deps.js";
import type { TelegramMessage, TelegramUpdate, WakeEvent } from "../src/core/types.js";
import {
  createFetchMock,
  createTestApp,
  groupUpdate,
  memoryStorage,
  testEnv,
  webhookRequest,
  type RecordedCall,
} from "./helpers.js";

const OWNER = 452272222;
const START = 1_700_000_000_000;

interface Clock {
  now: number;
  sleep: (ms: number) => Promise<void>;
  release: () => void;
  waiting: () => number;
}

function makeClock(): Clock {
  const pending: (() => void)[] = [];
  const clock: Clock = {
    now: START,
    sleep: () => new Promise<void>((resolve) => pending.push(resolve)),
    release: () => pending.splice(0).forEach((resolve) => resolve()),
    waiting: () => pending.length,
  };
  return clock;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("trimMessage", () => {
  it("keeps media_group_id and at most six photo sizes", () => {
    const trimmed = trimMessage({
      message_id: 11,
      date: 1_700_000_000,
      media_group_id: "album-6",
      photo: Array.from({ length: 8 }, (_, i) => ({
        file_id: `sz_${i}`,
        width: 100 * (i + 1),
        height: 80 * (i + 1),
        file_size: 1_000 * (i + 1),
        file_unique_id: `u${i}`,
      })),
      from: { id: 42, is_bot: false, first_name: "Ada" },
      chat: { id: -500, type: "supergroup", title: "Lab" },
    });
    expect(trimmed.media_group_id).toBe("album-6");
    expect(trimmed.photo).toHaveLength(6);
    expect(trimmed.photo?.map((item) => (item as { file_id: string }).file_id)).toEqual(
      ["sz_0", "sz_1", "sz_2", "sz_3", "sz_4", "sz_5"],
    );
  });
});


interface Bot {
  deps: AppDeps;
  tasks: Promise<unknown>[];
  calls: RecordedCall[];
  logs: Record<string, unknown>[];
}

function fetchWithIds(start: number) {
  let next = start;
  return createFetchMock((call) => {
    if (call.url.endsWith("/sendMessage")) {
      next += 1;
      return Response.json({ ok: true, result: { message_id: next } });
    }
    if (/\/(sendChatAction|setMessageReaction|sendMessageDraft)$/.test(call.url)) return Response.json({ ok: true, result: true });
    if (call.url.startsWith("https://grok.example/hook")) return new Response("accepted", { status: 202 });
    return new Response("unexpected", { status: 500 });
  });
}

function makeBot(clock: Clock, transcript: MemoryTranscript | null, who: "helen" | "ember" | "liana", extra: Record<string, string> = {}): Bot {
  const cast = {
    helen: { names: "Хелен", peers: "Эмбер,Лиана", peerBots: "Embergrog_bot,Lianagrog_bot", username: "helengrog_bot", botId: "999", base: 2100 },
    ember: { names: "Эмбер", peers: "Хелен,Лиана", peerBots: "helengrog_bot,Lianagrog_bot", username: "Embergrog_bot", botId: "1001", base: 3100 },
    liana: { names: "Лиана", peers: "Хелен,Эмбер", peerBots: "helengrog_bot,Embergrog_bot", username: "Lianagrog_bot", botId: "1002", base: 4100 },
  }[who];
  const fetch = fetchWithIds(cast.base);
  const logs: Record<string, unknown>[] = [];
  const app = createTestApp({
    env: testEnv({
      BATCH_WINDOW_SECONDS: "4",
      SHARED_TRANSCRIPT: transcript ? "true" : "false",
      WAKE_ON_ANY_FROM: String(OWNER),
      WAKE_NAMES: cast.names,
      PEER_WAKE_NAMES: cast.peers,
      PEER_BOT_USERNAMES: cast.peerBots,
      WAKE_ALL_NAMES: "все,девочки",
      BOT_DISPLAY_NAME: cast.names,
      TELEGRAM_BOT_USERNAME: cast.username,
      TELEGRAM_BOT_ID: cast.botId,
      PEER_BOT_IDS: { helen: "1001,1002", ember: "999,1002", liana: "999,1001" }[who],
      FOCUS_WINDOW_SECONDS: "600",
      CONTEXT_LIMIT: "20",
      ...extra,
    }),
    transcript,
    fetchImpl: fetch.fetchImpl,
    now: () => clock.now,
    sleep: clock.sleep,
    log: (event) => logs.push(event),
  });
  return { deps: app.deps, tasks: app.tasks, calls: fetch.calls, logs };
}

function trio(clock: Clock, extra: Record<string, string> = {}) {
  const transcript = new MemoryTranscript();
  return {
    helen: makeBot(clock, transcript, "helen", extra),
    ember: makeBot(clock, transcript, "ember", extra),
    liana: makeBot(clock, transcript, "liana", extra),
  };
}

function wakes(bot: Bot): WakeEvent[] {
  return bot.calls.filter((call) => call.url.startsWith("https://grok.example/hook")).map((call) => call.body as WakeEvent);
}

function reactions(bot: Bot): { message_id: number; reaction: unknown }[] {
  return bot.calls.filter((call) => call.url.endsWith("/setMessageReaction")).map((call) => call.body as { message_id: number; reaction: unknown });
}

/** Post an update to every bot without waiting for its background work, like Telegram does. */
async function post(bots: Bot[], update: TelegramUpdate): Promise<void> {
  for (const bot of bots) {
    const response = await handleRequest(webhookRequest(update), bot.deps);
    expect(response.status, JSON.stringify(bot.logs.slice(-3))).toBe(200);
  }
}

/** Let the quiet window run out and every waiter finish. */
async function settle(bots: Bot[], clock: Clock): Promise<void> {
  for (let round = 0; round < 12; round += 1) {
    await tick();
    clock.now += 5000;
    clock.release();
    await tick();
    const tasks = bots.flatMap((bot) => bot.tasks.splice(0));
    await Promise.all(tasks);
    if (clock.waiting() === 0 && bots.every((bot) => bot.tasks.length === 0)) return;
  }
}

function typed(text: string, updateId: number, clock: Clock, extra: Parameters<typeof groupUpdate>[0] = { text }): TelegramUpdate {
  const update = groupUpdate({ ...extra, text, updateId, userId: extra.userId ?? OWNER });
  if (update.message) update.message.date = Math.floor(clock.now / 1000);
  return update;
}

function forwarded(text: string, updateId: number, clock: Clock, from = "Анна"): TelegramUpdate {
  const update = typed(text, updateId, clock);
  if (update.message) {
    (update.message as TelegramMessage).forward_origin = {
      type: "user",
      date: 1_699_990_000,
      sender_user: { id: 7001, is_bot: false, first_name: from },
    };
    (update.message as TelegramMessage).forward_date = 1_699_990_000;
  }
  return update;
}

const EMBER_MESSAGE = { message_id: 5, from: { id: 1001, is_bot: true, first_name: "Эмбер", username: "Embergrog_bot" }, text: "Готово" };

describe("owner bursts", () => {
  it("a reply to Ember followed by five forwards is one wake to Ember and none to the others", async () => {
    const clock = makeClock();
    const bots = trio(clock);
    const all = [bots.helen, bots.ember, bots.liana];
    await post(all, typed("сделай по этому презу", 1, clock, { text: "x", replyTo: EMBER_MESSAGE }));
    await tick();
    // The first message gets the reaction at once, before the window runs out.
    expect(reactions(bots.ember).map((item) => item.message_id)).toEqual([31]);
    expect(reactions(bots.helen)).toEqual([]);
    expect(reactions(bots.liana)).toEqual([]);
    for (let i = 2; i <= 6; i += 1) {
      clock.now += 700;
      await post(all, forwarded(`пересланное ${i}`, i, clock));
    }
    expect(wakes(bots.ember)).toEqual([]);
    await settle(all, clock);

    expect(wakes(bots.helen)).toEqual([]);
    expect(wakes(bots.liana)).toEqual([]);
    const sent = wakes(bots.ember);
    expect(sent).toHaveLength(1);
    const wake = sent[0];
    expect(wake?.addressed_how).toBe("reply");
    expect(wake?.message.message_id).toBe(31);
    expect(wake?.message.forward_origin).toBeNull();
    expect(wake?.batch?.size).toBe(6);
    expect(wake?.batch?.messages.map((item) => item.message_id)).toEqual([31, 32, 33, 34, 35, 36]);
    expect(wake?.batch?.messages[1]?.forward_origin).toMatchObject({ type: "user", from_name: "Анна" });
    expect(wake?.batch?.messages[0]?.forward_origin).toBeNull();
    expect(wake?.batch?.messages[0]?.reply_to_message_id).toBe(5);
    expect(Object.keys(wake ?? {}).indexOf("reply")).toBe(1);
  });

  it("a reply to Ember that omitted is_bot, then forwards, wakes only Ember", async () => {
    const clock = makeClock();
    const bots = trio(clock);
    const all = [bots.helen, bots.ember, bots.liana];
    // Same shape as the 20:21 incident: an earlier ambient line woke everyone, then a reply to Ember.
    await post(all, typed("привет", 1, clock));
    await settle(all, clock);
    const emberToken = wakes(bots.ember)[0]?.reply.token ?? "";
    const sent = await handleRequest(new Request("https://bridge.example/send", {
      method: "POST",
      headers: { authorization: `Bearer ${emberToken}`, "content-type": "application/json" },
      body: JSON.stringify({ chat_id: "-500", text: "Готово по презе.", final: true }),
    }), bots.ember.deps);
    const body = await sent.json() as { message_ids?: number[] };
    await settle(all, clock);
    const emberMessageId = body.message_ids?.[0] ?? 0;
    clock.now += 30_000;
    await post(all, typed("давай доработаем", 2, clock, {
      text: "давай доработаем",
      replyTo: { message_id: emberMessageId, chat: { id: -500, type: "supergroup" }, from: { id: 1001, username: "Embergrog_bot" } },
    }));
    for (let i = 3; i <= 5; i += 1) {
      clock.now += 500;
      await post(all, forwarded(`файл ${i}`, i, clock));
    }
    await settle(all, clock);
    expect(wakes(bots.ember).map((wake) => wake.addressed_how)).toEqual(["ambient", "reply"]);
    expect(wakes(bots.ember)[1]?.batch?.size).toBe(4);
    expect(wakes(bots.helen).map((wake) => wake.addressed_how)).toEqual(["ambient"]);
    expect(wakes(bots.liana).map((wake) => wake.addressed_how)).toEqual(["ambient"]);
  });

  it("a burst with no address wakes each bridge once, not once per message", async () => {
    const clock = makeClock();
    const bots = trio(clock);
    const all = [bots.helen, bots.ember, bots.liana];
    await post(all, typed("вот задача", 1, clock));
    for (let i = 2; i <= 4; i += 1) {
      clock.now += 500;
      await post(all, forwarded(`материал ${i}`, i, clock));
    }
    await settle(all, clock);
    for (const bot of all) {
      expect(wakes(bot)).toHaveLength(1);
      expect(wakes(bot)[0]?.addressed_how).toBe("ambient");
      expect(wakes(bot)[0]?.batch?.size).toBe(4);
      expect(reactions(bot).map((item) => item.message_id)).toContain(31);
    }
  });

  it("forwards after a conversation with Ember stay with Ember and cannot wake everyone", async () => {
    const clock = makeClock();
    const bots = trio(clock);
    const all = [bots.helen, bots.ember, bots.liana];
    await post(all, typed("Эмбер, привет", 1, clock));
    await settle(all, clock);
    expect(wakes(bots.ember)).toHaveLength(1);
    expect(wakes(bots.helen)).toEqual([]);

    clock.now += 30_000;
    for (let i = 2; i <= 4; i += 1) {
      clock.now += 400;
      await post(all, forwarded(`файл ${i}`, i, clock));
    }
    await settle(all, clock);
    expect(wakes(bots.ember)).toHaveLength(2);
    expect(wakes(bots.ember)[1]?.addressed_how).toBe("ambient");
    expect(wakes(bots.ember)[1]?.batch?.size).toBe(3);
    expect(wakes(bots.ember)[1]?.message.forward_origin).toMatchObject({ from_name: "Анна" });
    expect(wakes(bots.helen)).toEqual([]);
    expect(wakes(bots.liana)).toEqual([]);
  });

  it("forwards that come first take their addressee from the typed line that follows", async () => {
    const clock = makeClock();
    const bots = trio(clock);
    const all = [bots.helen, bots.ember, bots.liana];
    for (let i = 1; i <= 3; i += 1) {
      await post(all, forwarded(`кусок ${i}`, i, clock));
      clock.now += 400;
    }
    // Nobody is in focus: forwards alone wake nobody and no reaction is set yet.
    await tick();
    expect(all.flatMap(reactions)).toEqual([]);
    await post(all, typed("Хелен, собери из этого резюме", 4, clock));
    await settle(all, clock);
    expect(wakes(bots.helen)).toHaveLength(1);
    expect(wakes(bots.helen)[0]?.message.message_id).toBe(34);
    expect(wakes(bots.helen)[0]?.addressed_how).toBe("name");
    expect(wakes(bots.helen)[0]?.batch?.messages.map((item) => item.message_id)).toEqual([31, 32, 33, 34]);
    expect(wakes(bots.ember)).toEqual([]);
    expect(wakes(bots.liana)).toEqual([]);
  });

  it("forwards alone with nobody in focus wake nobody", async () => {
    const clock = makeClock();
    const bots = trio(clock);
    const all = [bots.helen, bots.ember, bots.liana];
    for (let i = 1; i <= 3; i += 1) {
      await post(all, forwarded(`кусок ${i}`, i, clock));
      clock.now += 400;
    }
    await settle(all, clock);
    expect(all.flatMap(wakes)).toEqual([]);
  });

  it("a different addressee inside a burst splits it", async () => {
    const clock = makeClock();
    const bots = trio(clock);
    const all = [bots.helen, bots.ember, bots.liana];
    await post(all, typed("Эмбер, первое", 1, clock));
    clock.now += 500;
    await post(all, forwarded("к первому", 2, clock));
    clock.now += 500;
    await post(all, typed("Хелен, второе", 3, clock));
    await settle(all, clock);
    expect(wakes(bots.ember)).toHaveLength(1);
    expect(wakes(bots.ember)[0]?.batch?.messages.map((item) => item.message_id)).toEqual([31, 32]);
    expect(wakes(bots.helen)).toHaveLength(1);
    expect(wakes(bots.helen)[0]?.message.message_id).toBe(33);
    expect(wakes(bots.helen)[0]?.batch).toBeUndefined();
    expect(wakes(bots.liana)).toEqual([]);
  });

  it("keeps waiting while messages arrive, and a long stream is cut at the cap", async () => {
    const clock = makeClock();
    const bots = trio(clock);
    const all = [bots.helen, bots.ember, bots.liana];
    await post(all, typed("Эмбер, разбери поток", 1, clock));
    // One message every 3 s (inside the 4 s window) for 30 s.
    for (let i = 2; i <= 11; i += 1) {
      clock.now += 3000;
      await tick();
      await post(all, forwarded(`часть ${i}`, i, clock));
    }
    await settle(all, clock);
    const sizes = wakes(bots.ember).map((wake) => wake.batch?.size ?? 1);
    expect(sizes.length).toBe(2);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(11);
    expect(wakes(bots.helen)).toEqual([]);
    expect(wakes(bots.liana)).toEqual([]);
  });

  it("a message redelivered under another update id or after the burst fired wakes nothing new", async () => {
    const clock = makeClock();
    const bots = trio(clock);
    const all = [bots.helen, bots.ember, bots.liana];
    const first = typed("Эмбер, ты тут?", 1, clock);
    await post(all, first);
    // Telegram retried the same message as a new update while the first answer was slow.
    const retry = structuredClone(first);
    retry.update_id = 2;
    await post(all, retry);
    await settle(all, clock);
    expect(wakes(bots.ember)).toHaveLength(1);
    expect(wakes(bots.ember)[0]?.batch).toBeUndefined();

    clock.now += 60_000;
    const late = structuredClone(first);
    late.update_id = 3;
    await post(all, late);
    await settle(all, clock);
    expect(wakes(bots.ember)).toHaveLength(1);
    expect(bots.ember.logs.some((event) => event.event === "burst" && event.kind === "duplicate")).toBe(true);
    expect(all.flatMap(wakes)).toHaveLength(1);
  });

  it("one message arriving as two updates at once still wakes once, without batching too", async () => {
    const clock = makeClock();
    const transcript = new MemoryTranscript();
    const ember = makeBot(clock, transcript, "ember", { BATCH_WINDOW_SECONDS: "0" });
    const update = typed("Эмбер, ты тут?", 1, clock);
    const retry = structuredClone(update);
    retry.update_id = 2;
    await Promise.all([
      handleRequest(webhookRequest(update), ember.deps),
      handleRequest(webhookRequest(retry), ember.deps),
    ]);
    await settle([ember], clock);
    expect(wakes(ember)).toHaveLength(1);
  });

  it("with batching off every message wakes on its own, and forwards never wake everyone alone", async () => {
    const clock = makeClock();
    const bots = trio(clock, { BATCH_WINDOW_SECONDS: "0" });
    const all = [bots.helen, bots.ember, bots.liana];
    await post(all, typed("Эмбер, привет", 1, clock));
    await post(all, forwarded("a", 2, clock));
    await post(all, forwarded("b", 3, clock));
    await settle(all, clock);
    expect(wakes(bots.ember)).toHaveLength(3);
    expect(wakes(bots.helen)).toEqual([]);
    expect(wakes(bots.liana)).toEqual([]);
  });

  it("only the owner's group messages are batched", async () => {
    const clock = makeClock();
    const ember = makeBot(clock, null, "ember", { ALLOWLIST_USER_IDS: "42,452272222" });
    await post([ember], typed("Эмбер, привет", 1, clock, { text: "x", userId: 42 }));
    await tick();
    expect(wakes(ember)).toHaveLength(1);
    expect(clock.waiting()).toBe(0);
  });
});

describe("owner reset", () => {
  it("clears focus and history, reacts from every bridge, and wakes nobody", async () => {
    const clock = makeClock();
    const bots = trio(clock);
    const all = [bots.helen, bots.ember, bots.liana];
    await post(all, typed("Эмбер, привет", 1, clock));
    await settle(all, clock);
    expect(wakes(bots.ember)).toHaveLength(1);

    clock.now += 10_000;
    await post(all, typed("/new@helengrog_bot", 2, clock, { text: "x", entities: [{ type: "bot_command", offset: 0, length: 18 }] }));
    await settle(all, clock);
    expect(all.flatMap(wakes)).toHaveLength(1);
    // Each bridge reacts, including those that lost the transcript-reset race.
    for (const bot of all) {
      const marks = reactions(bot).filter((item) => item.message_id === 32);
      expect(marks).toHaveLength(1);
      expect(JSON.stringify(marks[0]?.reaction)).toContain("👌");
    }

    clock.now += 5000;
    await post(all, typed("а теперь вопрос", 3, clock));
    await settle(all, clock);
    // Nobody has the conversation any more: everyone wakes, and old lines are gone from short_term.
    for (const bot of all) {
      const last = wakes(bot).at(-1);
      expect(last?.message.text).toBe("а теперь вопрос");
      expect(last?.short_term.map((line) => line.text)).toEqual([]);
    }
    expect(wakes(bots.helen)).toHaveLength(1);
    expect(wakes(bots.liana)).toHaveLength(1);
    expect(wakes(bots.ember)).toHaveLength(2);
  });

  it("works for the phrases, drops a pending burst, and ignores non-owners and long sentences", async () => {
    const clock = makeClock();
    const bots = trio(clock, { ALLOWLIST_USER_IDS: "42,452272222" });
    const all = [bots.helen, bots.ember, bots.liana];
    await post(all, typed("Эмбер, задача", 1, clock));
    await tick();
    clock.now += 500;
    await post(all, typed("Начнём с нуля!", 2, clock));
    await settle(all, clock);
    expect(all.flatMap(wakes)).toEqual([]);
    for (const bot of all) {
      expect(reactions(bot).filter((item) => item.message_id === 32)).toHaveLength(1);
    }
    // The 👀 on the dropped burst's first message is set, then cleared; 👌 is on the reset.
    expect(reactions(bots.ember).map((item) => item.message_id)).toEqual([31, 31, 32]);

    await post(all, typed("новый диалог", 3, clock, { text: "x", userId: 42 }));
    await post(all, typed("давайте с чистого листа, но сначала расскажите про презентацию подробнее", 4, clock));
    await settle(all, clock);
    expect(all.flatMap(reactions).filter((item) => item.message_id === 33)).toEqual([]);
    expect(all.flatMap(reactions).filter((item) => item.message_id === 34).length).toBeGreaterThan(0);
    expect(all.flatMap(wakes).length).toBeGreaterThan(0);
  });
});

describe("burst state", () => {
  const config = { windowMs: 4000, maxMs: 20_000, maxMessages: 3 };
  const item = (id: number): BurstItem => ({ update_id: id, forwarded: false, message: { message_id: id, chat: { id: -500, type: "supergroup" }, text: `m${id}` } });
  const join = (id: number) => ({
    item: item(id),
    decision: { mine: true, explicit: true, how: "name" as const, command: null },
    focus: null,
    shortTerm: [],
  });

  it("opens, extends, and starts afresh once full", () => {
    let state = emptyBurstState();
    const ids = (n: number) => ({ burst: `b${n}`, wake: `w${n}` });
    const first = applyBurstAdd(state, join(1), 0, config, ids(1));
    expect(first.outcome).toMatchObject({ kind: "opened", becameMine: true, wakeId: "w1" });
    state = first.state;
    const second = applyBurstAdd(state, join(2), 1000, config, ids(2));
    expect(second.outcome).toMatchObject({ kind: "joined", burstId: "b1", becameMine: false });
    expect(second.state.open?.readyAt).toBe(5000);
    state = applyBurstAdd(second.state, join(3), 1500, config, ids(3)).state;
    const fourth = applyBurstAdd(state, join(4), 1600, config, ids(4));
    expect(fourth.closed.map((burst) => burst.id)).toEqual(["b1"]);
    expect(fourth.outcome).toMatchObject({ kind: "opened", burstId: "b4", closedIds: ["b1"] });
    const again = applyBurstAdd(fourth.state, join(2), 1700, config, ids(5));
    expect(again.outcome.kind).toBe("duplicate");
  });

  it("keeps burst storage in the Durable Object: add, claim once, reset", async () => {
    const storage = memoryStorage();
    const call = async (body: Record<string, unknown>) =>
      (await (await handleDoFetch(storage, testEnv(), new Request("https://do/op", { method: "POST", body: JSON.stringify(body) }))).json()) as { outcome: { kind: string }; claim: { kind: string }; cancelledWakeIds: string[] };
    const scope = "chat:-500:thread:root";
    const added = await call({ op: "burst.add", scopeKey: scope, join: join(1), now: 0, burstConfig: config, ids: { burst: "b1", wake: "w1" } });
    expect(added.outcome.kind).toBe("opened");
    expect((await call({ op: "burst.claim", scopeKey: scope, burstId: "b1", now: 1000 })).claim.kind).toBe("wait");
    // A Durable Object runs one request at a time, so claims are sequential here.
    const claims = [
      await call({ op: "burst.claim", scopeKey: scope, burstId: "b1", now: 5000 }),
      await call({ op: "burst.claim", scopeKey: scope, burstId: "b1", now: 5000 }),
    ];
    expect(claims.map((entry) => entry.claim.kind)).toEqual(["fired", "gone"]);
    await call({ op: "burst.add", scopeKey: scope, join: join(9), now: 6000, burstConfig: config, ids: { burst: "b2", wake: "w2" } });
    const reset = await call({ op: "chat.reset", chatId: "-500" });
    expect(reset.cancelledWakeIds).toEqual(["w2"]);
    expect((await call({ op: "burst.claim", scopeKey: scope, burstId: "b2", now: 99_000 })).claim.kind).toBe("gone");
  });

  it("reads forward cues from both Bot API shapes", () => {
    const base: TelegramMessage = { message_id: 1, chat: { id: -500, type: "supergroup" }, text: "x" };
    expect(isForwarded(base)).toBe(false);
    expect(forwardOrigin(base)).toBeNull();
    expect(forwardOrigin({ ...base, forward_origin: { type: "channel", chat: { title: "Новости", username: "news" }, date: 5 } })).toEqual({
      type: "channel", from_name: "Новости", from_username: "news", date: 5,
    });
    expect(forwardOrigin({ ...base, forward_origin: { type: "hidden_user", sender_user_name: "Аноним", date: 6 } })?.from_name).toBe("Аноним");
    expect(forwardOrigin({ ...base, forward_date: 9, forward_from: { id: 3, first_name: "Ада", last_name: "Л", username: "ada" } })).toEqual({
      type: "user", from_name: "Ада Л", from_username: "ada", date: 9,
    });
    expect(isForwarded({ ...base, forward_sender_name: "Скрытый" })).toBe(true);
  });
});
