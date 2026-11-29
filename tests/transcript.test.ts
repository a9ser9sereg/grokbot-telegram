import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSession } from "../src/adapters/cloudflare/session.js";
import { createDurableTranscript, SharedTranscript } from "../src/adapters/cloudflare/transcript.js";
import type { DoNamespace } from "../src/adapters/cloudflare/backend.js";
import { handleCloudflare } from "../src/adapters/cloudflare/worker.js";
import { handleRequest } from "../src/core/handler.js";
import { scopeKey } from "../src/core/store.js";
import {
  applyTranscriptPush,
  MemoryTranscript,
  TRANSCRIPT_LIMIT,
  type Transcript,
} from "../src/core/transcript.js";
import type { AppDeps } from "../src/core/deps.js";
import type { ContextMessage } from "../src/core/types.js";
import {
  createFetchMock,
  createTestApp,
  groupUpdate,
  memoryStorage,
  postUpdate,
  testEnv,
  webhookRequest,
  type RecordedCall,
} from "./helpers.js";

const DAY = 24 * 60 * 60;

function line(id: number, text: string, date = 1_700_000_000, isBot = false): ContextMessage {
  return {
    message_id: id,
    text,
    date,
    message_thread_id: null,
    from: {
      id: isBot ? "1001" : "42",
      username: isBot ? "emberbot" : "ada",
      first_name: isBot ? "Эмбер" : "Ada",
      last_name: null,
      is_bot: isBot,
    },
  };
}

function wakes(calls: RecordedCall[]): {
  addressed_how: string;
  message: { text: string };
  short_term: { text: string; from: { first_name: string | null; is_bot: boolean } | null }[];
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

async function send(deps: AppDeps, token: string, text: string, final = true): Promise<Response> {
  return handleRequest(new Request("https://bridge.example/send", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ chat_id: "-500", text, final }),
  }), deps);
}

function bridge(options: {
  names: string;
  display: string;
  username: string;
  botId: string;
  transcript: Transcript;
  fetchImpl: typeof fetch;
  all?: string;
  log?: (event: Record<string, unknown>) => void;
}) {
  return createTestApp({
    env: testEnv({
      SHARED_TRANSCRIPT: "true",
      WAKE_NAMES: options.names,
      WAKE_ALL_NAMES: options.all ?? "все,девочки",
      BOT_DISPLAY_NAME: options.display,
      TELEGRAM_BOT_USERNAME: options.username,
      TELEGRAM_BOT_ID: options.botId,
      CONTEXT_LIMIT: "20",
    }),
    transcript: options.transcript,
    fetchImpl: options.fetchImpl,
    log: options.log,
  });
}

describe("transcript buffer", () => {
  it("keeps 20 lines, caps each at 1000 characters, and stores one row per message id", () => {
    let state: ContextMessage[] = [];
    for (let id = 1; id <= 25; id += 1) {
      const step = applyTranscriptPush(state, line(id, `m${id}`), TRANSCRIPT_LIMIT);
      state = step.next;
      if (id === 25) {
        expect(step.prior).toHaveLength(20);
        expect(step.prior[0]?.text).toBe("m5");
        expect(step.prior.at(-1)?.text).toBe("m24");
      }
    }
    expect(state).toHaveLength(20);
    expect(state[0]?.text).toBe("m6");

    const long = applyTranscriptPush([], line(1, "y".repeat(1500)), 20);
    expect(long.next[0]?.text.length).toBe(1000);

    const first = applyTranscriptPush([], line(7, "hello"), 20);
    const again = applyTranscriptPush(first.next, line(7, "hello edited"), 20);
    expect(again.next.map((item) => item.text)).toEqual(["hello edited"]);
    expect(again.prior).toEqual([]);

    const stale = applyTranscriptPush(
      [line(1, "old", 1_700_000_000 - 8 * DAY)],
      line(2, "new", 1_700_000_000),
      20,
    );
    expect(stale.prior).toEqual([]);
    expect(stale.next.map((item) => item.text)).toEqual(["new"]);
    expect(applyTranscriptPush(stale.next, line(3, ""), 20).next.map((item) => item.text)).toEqual(["new"]);
  });
});

describe("shared transcript across bridges", () => {
  it("does nothing when the flag is off, even if a transcript was injected", async () => {
    const shared = new MemoryTranscript();
    const scope = scopeKey("-500", null);
    await shared.push(scope, line(1, "от эмбер", 1_700_000_000, true), 20);
    const app = createTestApp({
      env: testEnv({ WAKE_NAMES: "Хелен" }),
      transcript: shared,
    });
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "просто", updateId: 1 }));
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Хелен", updateId: 2 }));
    const body = wakes(app.calls).at(-1);
    expect(body?.addressed_how).toBe("name");
    expect(body?.short_term.map((item) => item.text)).toEqual(["просто"]);
  });

  it("lets each bot read the others' replies, and never wakes on a bot line", async () => {
    const shared = new MemoryTranscript();
    const helenFetch = fetchWithIds(2000);
    const emberFetch = fetchWithIds(3000);
    const logs: Record<string, unknown>[] = [];
    const helen = bridge({
      names: "Хелен",
      display: "Хелен",
      username: "helengrog_bot",
      botId: "999",
      transcript: shared,
      fetchImpl: helenFetch.fetchImpl,
      log: (event) => logs.push(event),
    });
    const ember = bridge({
      names: "Эмбер",
      display: "Эмбер",
      username: "emberbot",
      botId: "1001",
      transcript: shared,
      fetchImpl: emberFetch.fetchImpl,
      log: (event) => logs.push(event),
    });

    await postUpdate(helen.deps, helen.tasks, groupUpdate({ text: "просто болтаем", updateId: 1 }));
    await postUpdate(ember.deps, ember.tasks, groupUpdate({ text: "просто болтаем", updateId: 1 }));

    const botLine = groupUpdate({ text: "Хелен, я бот и не должна тебя будить", updateId: 2 });
    if (botLine.message?.from) botLine.message.from.is_bot = true;
    await postUpdate(helen.deps, helen.tasks, botLine);

    await postUpdate(ember.deps, ember.tasks, groupUpdate({ text: "Эмбер, ты тут?", updateId: 3 }));
    await postUpdate(helen.deps, helen.tasks, groupUpdate({ text: "Эмбер, ты тут?", updateId: 3 }));
    const emberWake = wakes(emberFetch.calls).at(-1);
    expect(emberWake?.addressed_how).toBe("name");
    expect(emberWake?.short_term.map((item) => item.text)).toEqual(["просто болтаем"]);
    expect(wakes(helenFetch.calls)).toHaveLength(0);

    const sent = await send(ember.deps, emberWake?.reply.token ?? "", "Я тут.");
    expect(sent.status).toBe(200);
    expect(wakes(emberFetch.calls)).toHaveLength(1);

    await postUpdate(helen.deps, helen.tasks, groupUpdate({ text: "Хелен, что сказала Эмбер?", updateId: 4 }));
    const helenWake = wakes(helenFetch.calls).at(-1);
    expect(helenWake?.addressed_how).toBe("name");
    expect(helenWake?.short_term.map((item) => item.text)).toEqual([
      "просто болтаем",
      "Эмбер, ты тут?",
      "Я тут.",
    ]);
    const reply = helenWake?.short_term.at(-1);
    expect(reply?.from).toMatchObject({ first_name: "Эмбер", is_bot: true });

    await postUpdate(ember.deps, ember.tasks, groupUpdate({ text: "девочки, оба", updateId: 5 }));
    await postUpdate(helen.deps, helen.tasks, groupUpdate({ text: "девочки, оба", updateId: 5 }));
    expect(wakes(helenFetch.calls)).toHaveLength(2);
    expect(wakes(emberFetch.calls)).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain("Я тут");
    expect(JSON.stringify(logs)).not.toContain("просто болтаем");
  });

  it("records a send once, caps it, and still returns 200 when the transcript fails", async () => {
    const shared = new MemoryTranscript();
    const fetchImpl = fetchWithIds(4000);
    const app = bridge({
      names: "Хелен",
      display: "Хелен",
      username: "helengrog_bot",
      botId: "999",
      transcript: shared,
      fetchImpl: fetchImpl.fetchImpl,
    });
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Хелен", updateId: 1 }));
    const token = wakes(fetchImpl.calls)[0]?.reply.token ?? "";
    const long = await send(app.deps, token, "z".repeat(1500));
    expect(long.status).toBe(200);
    const again = await send(app.deps, token, "z".repeat(1500));
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ already_sent: true });

    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Хелен ещё", updateId: 2 }));
    const second = wakes(fetchImpl.calls).at(-1);
    expect(second?.short_term.map((item) => item.text)).toEqual(["Хелен", "z".repeat(1000)]);
    expect(second?.short_term[1]?.from).toMatchObject({ is_bot: true, first_name: "Хелен" });

    const logs: Record<string, unknown>[] = [];
    const phrase = "секретная-реплика-12345";
    const brokenFetch = fetchWithIds(6000);
    const brokenApp = bridge({
      names: "Хелен",
      display: "Хелен",
      username: "helengrog_bot",
      botId: "999",
      transcript: {
        async push() {
          throw new Error(`boom ${phrase}`);
        },
        async reset() {
          return { applied: false };
        },
      },
      fetchImpl: brokenFetch.fetchImpl,
      log: (event) => logs.push(event),
    });
    await postUpdate(brokenApp.deps, brokenApp.tasks, groupUpdate({ text: `Хелен ${phrase}`, updateId: 1 }));
    expect(logs).toContainEqual(expect.objectContaining({ event: "transcript_failed", error: "Error" }));
    expect(wakes(brokenFetch.calls)).toHaveLength(1);
    const wakeToken = wakes(brokenFetch.calls)[0]?.reply.token ?? "";
    const sent = await send(brokenApp.deps, wakeToken, phrase);
    expect(sent.status).toBe(200);
    expect(JSON.stringify(logs)).not.toContain(phrase);
  });

  it("keeps forum topics apart", async () => {
    const shared = new MemoryTranscript();
    const fetchImpl = fetchWithIds(7000);
    const app = bridge({
      names: "Хелен",
      display: "Хелен",
      username: "helengrog_bot",
      botId: "999",
      transcript: shared,
      fetchImpl: fetchImpl.fetchImpl,
    });
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "только в теме", updateId: 1, threadId: 9 }));
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Хелен в корне", updateId: 2 }));
    expect(wakes(fetchImpl.calls).at(-1)?.short_term).toEqual([]);
  });
});

function sessionNamespace(env: Record<string, unknown>): DoNamespace {
  const sessions = new Map<string, ChatSession>();
  return {
    idFromName(name: string) {
      return { toString: () => name };
    },
    get(id) {
      const name = id.toString();
      let session = sessions.get(name);
      if (!session) {
        session = new ChatSession({ storage: memoryStorage() }, env);
        sessions.set(name, session);
      }
      return {
        fetch(input: Request | string | URL, init?: RequestInit) {
          const request = input instanceof Request ? input : new Request(input, init);
          return session.fetch(request);
        },
      };
    },
  };
}

function transcriptNamespace(): DoNamespace {
  const objects = new Map<string, SharedTranscript>();
  return {
    idFromName(name: string) {
      return { toString: () => name };
    },
    get(id) {
      const name = id.toString();
      let object = objects.get(name);
      if (!object) {
        object = new SharedTranscript({ storage: memoryStorage() }, {});
        objects.set(name, object);
      }
      return {
        fetch(input: Request | string | URL, init?: RequestInit) {
          const request = input instanceof Request ? input : new Request(input, init);
          return object.fetch(request);
        },
      };
    },
  };
}

describe("transcript durable object", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects an unknown op and shares one chat between two clients", async () => {
    const storage = memoryStorage();
    const object = new SharedTranscript({ storage }, {});
    const denied = await object.fetch(new Request("https://transcript.internal/op", {
      method: "POST",
      body: JSON.stringify({ op: "nope" }),
    }));
    expect(denied.status).toBe(400);

    const namespace = transcriptNamespace();
    const helen = createDurableTranscript(namespace);
    const ember = createDurableTranscript(namespace);
    const scope = scopeKey("-500", null);
    await helen.push(scope, line(1, "от человека"), 20);
    const prior = await ember.push(scope, line(2, "я".repeat(1500), 1_700_000_000, true), 20);
    expect(prior.prior.map((item) => item.text)).toEqual(["от человека"]);
    const other = await helen.push(scopeKey("-77", null), line(3, "другой чат"), 20);
    expect(other.prior).toEqual([]);
    const root = await ember.push(scopeKey("-500", 4), line(4, "тема"), 20);
    expect(root.prior).toEqual([]);
    const next = await helen.push(scope, line(5, "ещё"), 20);
    expect(next.prior.map((item) => item.text)).toEqual(["от человека", "я".repeat(1000)]);
  });

  it("keeps messages after a delayed reset and rejects replies tied to older turns", async () => {
    const namespace = transcriptNamespace();
    const helen = createDurableTranscript(namespace);
    const naomi = createDurableTranscript(namespace);
    const scope = scopeKey("-500", null);
    await helen.push(scope, line(31, "старая тема"), 20);
    await naomi.push(scope, { ...line(71, "поздний старый ответ"), in_reply_to_message_id: 31 }, 20);
    await helen.push(scope, line(72, "сообщение после /new"), 20);
    expect(await naomi.reset(scope, 32)).toEqual({ applied: true });
    expect(await helen.reset(scope, 32)).toEqual({ applied: false });
    await naomi.push(scope, { ...line(73, "ещё один старый ответ"), in_reply_to_message_id: 31 }, 20);
    const recent = await helen.push(scope, line(74, "новая тема"), 20);
    expect(recent.prior.map(item => item.text)).toEqual(["сообщение после /new"]);
  });

  it("excludes a late Grok reply with a signed origin even when /send omits a reply id", async () => {
    const transcript = createDurableTranscript(transcriptNamespace());
    const scope = scopeKey("-500", null);
    let startSend!: () => void;
    let finishSend!: () => void;
    const sentToTelegram = new Promise<void>(resolve => { startSend = resolve; });
    const telegramReceipt = new Promise<void>(resolve => { finishSend = resolve; });
    const mock = createFetchMock(async call => {
      if (call.url.endsWith("/sendMessage")) {
        startSend();
        await telegramReceipt;
        return Response.json({ ok: true, result: { message_id: 71 } });
      }
      if (call.url.startsWith("https://grok.example/hook")) return new Response("accepted", { status: 202 });
      return Response.json({ ok: true, result: true });
    });
    const app = createTestApp({ transcript, fetchImpl: mock.fetchImpl, env: testEnv({
      SHARED_TRANSCRIPT: "true", WAKE_NAMES: "Хелен", WAKE_ON_ANY_FROM: "42",
    }) });
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Хелен, старая тема", updateId: 1 }));
    const late = send(app.deps, wakes(mock.calls)[0]!.reply.token, "Ответ на старую тему");
    await sentToTelegram;
    expect((await postUpdate(app.deps, app.tasks, groupUpdate({ text: "/new", updateId: 2 }))).status).toBe(200);
    finishSend();
    expect((await late).status).toBe(200);
    const next = await transcript.push(scope, line(72, "новая тема"), 20);
    expect(next.prior).toEqual([]);
  });

  it("tells /healthz when the flag is on and the binding is missing", async () => {
    const ctx = { waitUntil: () => undefined };
    const missing = await handleCloudflare(
      new Request("https://bridge.example/healthz"),
      testEnv({ SHARED_TRANSCRIPT: "true" }),
      ctx,
    );
    const missingBody = await missing.json() as { ready: boolean; problems: string[] };
    expect(missingBody.ready).toBe(false);
    expect(missingBody.problems).toContain("SHARED_TRANSCRIPT");

    const bound = await handleCloudflare(
      new Request("https://bridge.example/healthz"),
      {
        ...testEnv({ SHARED_TRANSCRIPT: "true" }),
        CHAT_SESSION: sessionNamespace(testEnv()),
        TRANSCRIPT: transcriptNamespace(),
      },
      ctx,
    );
    const boundBody = await bound.json() as { ready: boolean; problems: string[] };
    expect(boundBody.ready).toBe(true);
    expect(boundBody.problems).not.toContain("SHARED_TRANSCRIPT");
  });

  it("serves a name wake whose short_term came from the shared object", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      let body: unknown = init?.body ?? null;
      if (typeof body === "string") body = JSON.parse(body) as unknown;
      const call: RecordedCall = { url, method: init?.method ?? "GET", headers, body };
      calls.push(call);
      if (url.startsWith("https://grok.example/hook")) return new Response("accepted", { status: 202 });
      if (url.endsWith("/sendMessage")) return Response.json({ ok: true, result: { message_id: 50 } });
      return Response.json({ ok: true, result: true });
    };
    vi.stubGlobal("fetch", fetchImpl);
    const tasks: Promise<unknown>[] = [];
    const shared = transcriptNamespace();
    await createDurableTranscript(shared).push(scopeKey("-500", null), line(4, "сказала эмбер", 1_700_000_000, true), 20);
    const env = {
      ...testEnv({
        SHARED_TRANSCRIPT: "true",
        WAKE_NAMES: "Хелен",
        BOT_DISPLAY_NAME: "Хелен",
        CONTEXT_LIMIT: "20",
      }),
      CHAT_SESSION: sessionNamespace(testEnv()),
      TRANSCRIPT: shared,
    };
    const response = await handleCloudflare(
      webhookRequest(groupUpdate({ text: "Хелен, ты видела?", updateId: 8 })),
      env,
      { waitUntil: (promise) => tasks.push(promise) },
    );
    expect(response.status).toBe(200);
    await Promise.all(tasks);
    const payload = wakes(calls).at(-1);
    expect(payload?.addressed_how).toBe("name");
    expect(payload?.short_term.map((item) => item.text)).toEqual(["сказала эмбер"]);
    expect(payload?.short_term[0]?.from?.is_bot).toBe(true);
  });
});
