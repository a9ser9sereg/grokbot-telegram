import { expect, it } from "vitest";
import { handleRequest } from "../src/core/handler.js";
import { answerWithOpenAI } from "../src/core/openai.js";
import { buildWakeEvent } from "../src/core/payload.js";
import { scopeKey } from "../src/core/store.js";
import { MemoryTranscript } from "../src/core/transcript.js";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, NOW, postUpdate, testEnv, webhookRequest } from "./helpers.js";

it("answers one Telegram wake using the shared conversation and records Naomi's reply", async () => {
  const transcript = new MemoryTranscript();
  const scope = scopeKey("-500", null);
  await transcript.push(scope, {
    message_id: 30,
    text: "Предлагаю начать с черновика.",
    date: NOW / 1000,
    message_thread_id: null,
    from: { id: "123", username: "helenbot", first_name: "Хелен", last_name: null, is_bot: true },
  }, 20);
  const mock = createFetchMock(call => call.url === "https://api.openai.com/v1/responses"
    ? Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "Я возьму черновик." }] }] })
    : defaultResponse(call, 1));
  const app = createTestApp({
    transcript,
    fetchImpl: mock.fetchImpl,
    env: testEnv({
      OPENAI_MODEL: "test-model", OPENAI_API_KEY: "test-key",
      TELEGRAM_BOT_USERNAME: "naomichatgpt_bot", BOT_DISPLAY_NAME: "Наоми",
      WAKE_NAMES: "Наоми", SHARED_TRANSCRIPT: "true",
    }),
  });
  const message = groupUpdate({ text: "Наоми, продолжи за Хелен." });
  await postUpdate(app.deps, app.tasks, message);
  await postUpdate(app.deps, app.tasks, message);
  const requests = mock.calls.filter(call => call.url === "https://api.openai.com/v1/responses");
  expect(requests).toHaveLength(1);
  const body = JSON.stringify(requests[0]?.body);
  expect(body).toContain("Предлагаю начать с черновика.");
  expect(body).not.toContain("bridge.example");
  expect(body).not.toContain("reply-token");
  const sends = mock.calls.filter(call => call.url.endsWith("/sendMessage"));
  expect(sends).toHaveLength(1);
  expect(sends[0]?.body).toMatchObject({ text: "Я возьму черновик.", reply_parameters: { message_id: 31 } });
  const recorded = await transcript.push(scope, {
    message_id: 100, text: "Спасибо", date: NOW / 1000, message_thread_id: null, from: null,
  }, 20);
  expect(recorded.prior.at(-1)).toMatchObject({
    text: "Я возьму черновик.", from: { first_name: "Наоми", is_bot: true },
  });
});

it.each([
  ["credit_balance_exhausted", "У Наоми закончились кредиты OpenAI. Ответы возобновятся после начисления кредитов."],
  ["insufficient_quota", "У ключа Наоми нет доступной квоты OpenAI. Проверь баланс в API-организации, к которой привязан ключ."],
])("reports %s without retrying OpenAI", async (code, text) => {
  const mock = createFetchMock(call => call.url === "https://api.openai.com/v1/responses"
    ? Response.json({ error: { code } }, { status: 429 })
    : defaultResponse(call, 1));
  const app = createTestApp({
    fetchImpl: mock.fetchImpl,
    env: testEnv({ OPENAI_MODEL: "test-model", OPENAI_API_KEY: "test-key", WAKE_NAMES: "Наоми" }),
  });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, привет." }));
  expect(mock.calls.filter(call => call.url === "https://api.openai.com/v1/responses")).toHaveLength(1);
  const sends = mock.calls.filter(call => call.url.endsWith("/sendMessage"));
  expect(sends).toHaveLength(1);
  expect(sends[0]?.body).toMatchObject({
    text,
    disable_notification: true,
  });
});

it("retains three turns on one topic when shared bot history writes fail", async () => {
  const transcript = new MemoryTranscript();
  const sharedPush = transcript.push.bind(transcript);
  transcript.push = async (scope, message, limit) => {
    if (message.from?.is_bot) throw new Error("temporary write failure");
    return sharedPush(scope, message, limit);
  };
  const model = [
    "Тема — дело №42 и срок выполнения.",
    "По делу №42 срок считаем с пятницы.",
    "По делу №42 сроки такие-то.",
  ];
  let count = 0;
  const mock = createFetchMock(call => {
    if (call.url.endsWith("/responses")) return modelReply(model[count++]!);
    if (call.url.endsWith("/sendMessage")) return Response.json({ ok: true, result: { message_id: 30 + count * 2 } });
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ transcript, fetchImpl: mock.fetchImpl, env: naomiEnv({ SHARED_TRANSCRIPT: "true", WAKE_ON_ANY_FROM: "42" }) });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, проверь дело №42.", updateId: 1 }));
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "А какой срок?", updateId: 3 }));
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Я по это дело.", updateId: 5 }));
  const calls = mock.calls.filter(call => call.url.endsWith("/responses"));
  expect(calls).toHaveLength(3);
  expect(JSON.stringify(calls[1]?.body)).toContain(model[0]);
  expect(JSON.stringify(calls[2]?.body)).toContain(model[0]);
  expect(JSON.stringify(calls[2]?.body)).toContain(model[1]);
});

function naomiEnv(overrides: Record<string, string> = {}) {
  return testEnv({ OPENAI_MODEL: "test-model", OPENAI_API_KEY: "test-key",
    BOT_DISPLAY_NAME: "Наоми", WAKE_NAMES: "Наоми", ...overrides });
}

function modelReply(text: string) {
  return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text }] }] });
}

it("retains history beside a full batch, includes a later quote and reads a late prior reply", async () => {
  const mock = createFetchMock(call => call.url.endsWith("/responses") ? modelReply("Срок по этому делу.") : defaultResponse(call, 1));
  const { deps } = createTestApp({ env: naomiEnv(), fetchImpl: mock.fetchImpl });
  const first = groupUpdate({ text: "Наоми, продолжи.", updateId: 4 }).message!;
  const second = groupUpdate({ text: "Вот уточнение.", updateId: 5, replyTo: {
    message_id: 2, text: "общий текст родителя", from: { id: 999, is_bot: true },
  } }).message!;
  second.quote = { text: "цитируемая тема 111" };
  const long = Array.from({ length: 10 }, (_, i) => groupUpdate({ text: "Д".repeat(4000), updateId: 6 + i }).message!);
  const wake = await buildWakeEvent({ config: deps.config, message: first, edited: false, updateId: 4,
    addressedHow: "name", nowMs: NOW, command: null, burst: [first, second, ...long], shortTerm: [{
      message_id: 2, text: "ранняя тема", date: NOW / 1000, message_thread_id: null, from: null,
    }] });
  expect(wake?.short_term).toHaveLength(1);
  await deps.store.pushContext(scopeKey("-500", null), {
    message_id: 50, text: "появившийся позднее ответ на прошлый вопрос", date: NOW / 1000,
    message_thread_id: null, from: { id: "999", username: "testbot", first_name: "Наоми", last_name: null, is_bot: true },
    in_reply_to_message_id: 31,
  }, 20);
  await answerWithOpenAI(deps, wake!);
  const input = JSON.stringify(mock.calls.find(call => call.url.endsWith("/responses"))?.body);
  expect(input).toContain("цитируемая тема 111");
  expect(input).not.toContain("общий текст родителя");
  expect(input).toContain("ранняя тема");
  expect(input).toContain("появившийся позднее ответ на прошлый вопрос");
});

it("transcribes Telegram voice and supplies a Word attachment without exposing file links to OpenAI", async () => {
  const mock = createFetchMock(call => {
    if (call.url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "voice/test.ogg" } });
    if (call.url.includes("/file/bot")) return new Response(new Uint8Array([1, 2, 3, 4]));
    if (call.url.endsWith("/audio/transcriptions")) return Response.json({ text: "Проверь последний черновик" });
    if (call.url.endsWith("/responses")) return modelReply("Проверяю черновик.");
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: naomiEnv(), fetchImpl: mock.fetchImpl });
  const update = groupUpdate({ text: "Наоми, послушай.", updateId: 1 });
  Object.assign(update.message!, {
    voice: { file_id: "voice_AAA", file_size: 4 },
    document: { file_id: "docx_BBB", file_name: "draft.docx", file_size: 4 },
  });
  await postUpdate(app.deps, app.tasks, update);
  const body = JSON.stringify(mock.calls.find(call => call.url.endsWith("/responses"))?.body);
  expect(body).toContain("Проверь последний черновик");
  expect(body).toContain("wordprocessingml.document");
  expect(body).not.toContain("bridge.example");
  expect(mock.calls.filter(call => call.url.endsWith("/audio/transcriptions"))).toHaveLength(1);
});

it.each([false, true])("discards a wake reset before or during model execution (during=%s)", async during => {
  const { deps } = createTestApp({ env: naomiEnv() });
  const mock = createFetchMock(async call => {
    if (call.url.endsWith("/responses")) {
      await deps.store.resetChat("-500", 32);
      return modelReply("Устаревший ответ.");
    }
    return defaultResponse(call, 1);
  });
  deps.fetchImpl = mock.fetchImpl;
  const wake = await buildWakeEvent({
    config: deps.config, message: groupUpdate({ text: "Наоми, уточни старое." }).message!,
    edited: false, updateId: 1, addressedHow: "name", nowMs: NOW, command: null, shortTerm: [],
  });
  if (!during) await deps.store.resetChat("-500", 32);
  expect((await answerWithOpenAI(deps, wake!)).reason).toBe("wake_reset");
  expect(mock.calls.filter(call => call.url.endsWith("/responses"))).toHaveLength(during ? 1 : 0);
  expect(mock.calls.filter(call => call.url.endsWith("/sendMessage"))).toHaveLength(0);
  expect(await deps.store.readContext(scopeKey("-500", null))).toEqual([]);
});

it("does not send a failure notice for a wake reset while the model was failing", async () => {
  const { deps, tasks } = createTestApp({ env: naomiEnv({ FORWARD_FAILURE_TEXT: "Старый сбой" }) });
  const mock = createFetchMock(async call => {
    if (call.url.endsWith("/responses")) {
      await deps.store.resetChat("-500", 32);
      return new Response(null, { status: 503 });
    }
    return defaultResponse(call, 1);
  });
  deps.fetchImpl = mock.fetchImpl;
  await postUpdate(deps, tasks, groupUpdate({ text: "Наоми, уточни старое." }));
  expect(mock.calls.filter(call => call.url.endsWith("/sendMessage"))).toHaveLength(0);
});

it("acknowledges /new only after a retry successfully clears remote history", async () => {
  const transcript = new MemoryTranscript();
  const scope = scopeKey("-500", null);
  await transcript.push(scope, {
    message_id: 31, text: "Старая тема", date: NOW / 1000, message_thread_id: null, from: null,
  }, 20);
  const reset = transcript.reset.bind(transcript);
  let resetCalls = 0;
  transcript.reset = async (...args) => {
    if (++resetCalls === 1) throw new Error("temporary shared reset failure");
    return reset(...args);
  };
  const mock = createFetchMock(call => call.url.endsWith("/responses") ? modelReply("Новая тема.") : defaultResponse(call, 1));
  const app = createTestApp({ transcript, fetchImpl: mock.fetchImpl,
    env: naomiEnv({ SHARED_TRANSCRIPT: "true", WAKE_ON_ANY_FROM: "42" }) });
  const update = groupUpdate({ text: "/new", updateId: 2 });
  expect((await postUpdate(app.deps, app.tasks, update)).status).toBe(500);
  expect(await app.deps.store.contextFloor("-500")).toBe(0);
  expect(mock.calls.filter(call => call.url.endsWith("/setMessageReaction"))).toHaveLength(0);
  // Simulate a previously in-flight send reaching the shared object after the
  // failed reset and before redelivery of that same update.
  await transcript.push(scope, {
    message_id: 71, in_reply_to_message_id: 31, text: "Старый ответ", date: NOW / 1000,
    message_thread_id: null, from: null,
  }, 20);
  expect((await postUpdate(app.deps, app.tasks, update)).status).toBe(200);
  expect(await app.deps.store.contextFloor("-500")).toBe(32);
  expect(mock.calls.filter(call => call.url.endsWith("/setMessageReaction"))).toHaveLength(1);
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, новая задача.", updateId: 3 }));
  const body = JSON.stringify(mock.calls.find(call => call.url.endsWith("/responses"))?.body);
  expect(body).toContain("новая задача");
  expect(body).not.toMatch(/Старая тема|Старый ответ/);
});

it("does not send if reset landed during the final delivery claim", async () => {
  const mock = createFetchMock(call => call.url.endsWith("/responses") ? modelReply("Старый ответ.") : defaultResponse(call, 1));
  const app = createTestApp({ env: naomiEnv(), fetchImpl: mock.fetchImpl });
  const claim = app.deps.store.claimSend.bind(app.deps.store);
  app.deps.store.claimSend = async (...args) => {
    const record = await claim(...args);
    if (args[0].endsWith(":final")) await app.deps.store.resetChat("-500", 32);
    return record;
  };
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, продолжи старое." }));
  expect(mock.calls.filter(call => call.url.endsWith("/sendMessage"))).toHaveLength(0);
});

it.each([true, false])("does not restore an answer across a concurrent reset (shared reset=%s)", async sharedReset => {
  const transcript = new MemoryTranscript();
  const scope = scopeKey("-500", null);
  const mock = createFetchMock(call => call.url.endsWith("/responses") ? modelReply("Старый ответ.") : defaultResponse(call, 1));
  const app = createTestApp({ env: naomiEnv({ SHARED_TRANSCRIPT: "true" }), fetchImpl: mock.fetchImpl, transcript });
  const push = app.deps.store.pushContext.bind(app.deps.store);
  app.deps.store.pushContext = async (key, item, limit) => {
    if (item.from?.is_bot) {
      await app.deps.store.resetChat("-500", 32);
      if (sharedReset) await transcript.reset(scope, 32);
    }
    return push(key, item, limit);
  };
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, продолжи старое." }));
  const recorded = await transcript.push(scope, {
    message_id: 94, text: "Начнём заново.", date: NOW / 1000, message_thread_id: null, from: null,
  }, 20);
  expect(recorded.prior.filter(item => item.from?.is_bot)).toEqual([]);
});

it("does not acknowledge a concurrent /new duplicate when shared reset is unavailable", async () => {
  const transcript = new MemoryTranscript();
  const reset = transcript.reset.bind(transcript);
  let attempts = 0;
  let startFirst!: () => void;
  let failFirst!: () => void;
  const firstStarted = new Promise<void>(resolve => { startFirst = resolve; });
  const firstFailure = new Promise<void>(resolve => { failFirst = resolve; });
  transcript.reset = async (...args) => {
    if (++attempts === 1) {
      startFirst();
      await firstFailure;
      throw new Error("temporary shared reset failure");
    }
    if (attempts === 2) throw new Error("temporary shared reset failure");
    return reset(...args);
  };
  const app = createTestApp({ transcript, env: naomiEnv({ SHARED_TRANSCRIPT: "true", WAKE_ON_ANY_FROM: "42" }) });
  const update = groupUpdate({ text: "/new", updateId: 2 });
  const first = handleRequest(webhookRequest(update), app.deps);
  await firstStarted;
  const duplicate = await handleRequest(webhookRequest(update), app.deps);
  failFirst();
  expect((await first).status).toBe(500);
  expect(duplicate.status).toBe(500);
  expect(await app.deps.store.contextFloor("-500")).toBe(0);
  expect(app.calls.filter(call => call.url.endsWith("/setMessageReaction"))).toHaveLength(0);
  expect((await postUpdate(app.deps, app.tasks, update)).status).toBe(200);
  expect(await app.deps.store.contextFloor("-500")).toBe(32);
});

it("keeps a new turn in fallback history if it arrived while /new waited on the shared reset", async () => {
  const transcript = new MemoryTranscript();
  const reset = transcript.reset.bind(transcript);
  let startReset!: () => void;
  let unblockReset!: () => void;
  const resetStarted = new Promise<void>(resolve => { startReset = resolve; });
  const resetCanFinish = new Promise<void>(resolve => { unblockReset = resolve; });
  transcript.reset = async (...args) => {
    startReset();
    await resetCanFinish;
    return reset(...args);
  };
  const mock = createFetchMock(call => call.url.endsWith("/responses") ? modelReply("Ответ.") : defaultResponse(call, 1));
  const app = createTestApp({ transcript, fetchImpl: mock.fetchImpl,
    env: naomiEnv({ SHARED_TRANSCRIPT: "true", WAKE_ON_ANY_FROM: "42" }) });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Старая тема.", updateId: 1 }));
  const pending = handleRequest(webhookRequest(groupUpdate({ text: "/new", updateId: 2 })), app.deps);
  await resetStarted;
  expect((await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, новая тема 33.", updateId: 3 }))).status)
    .toBe(200);
  unblockReset();
  expect((await pending).status).toBe(200);
  transcript.push = async () => { throw new Error("shared transcript temporarily unavailable"); };
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, продолжи.", updateId: 4 }));
  const body = JSON.stringify(mock.calls.filter(call => call.url.endsWith("/responses")).at(-1)?.body);
  expect(body).toContain("новая тема 33");
  expect(body).not.toContain("Старая тема");
});

it("makes a voice-only reply the current turn and anchors it to Naomi's quoted answer", async () => {
  const mock = createFetchMock(call => {
    if (call.url.endsWith("/getFile")) {
      return Response.json({ ok: true, result: { file_path: "voice/short.ogg" } });
    }
    if (call.url.includes("/file/bot")) return new Response(new Uint8Array([1, 2, 3, 4]));
    if (call.url.endsWith("/audio/transcriptions")) return Response.json({ text: "Ты поэтому думаешь?" });
    if (call.url.endsWith("/responses")) return modelReply("Да, 17 декабря раньше 24-го.");
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: naomiEnv({ TELEGRAM_BOT_ID: "999" }), fetchImpl: mock.fetchImpl });
  const update = groupUpdate({
    text: "", updateId: 5,
    replyTo: {
      message_id: 34, from: { id: 999, is_bot: true, first_name: "Наоми" },
      text: "Маяк сдаём 17 декабря, а Север — 24-го.",
    },
  });
  update.message!.voice = { file_id: "voice_AAA", file_size: 4 };
  await postUpdate(app.deps, app.tasks, update);
  const request = mock.calls.find(call => call.url.endsWith("/responses"))!.body as {
    input: { content: { text: string }[] }[];
  };
  expect(JSON.parse(request.input[0]!.content[0]!.text)).toMatchObject({
    current: [{
      message_id: 35, text: "Ты поэтому думаешь?", from_voice: true, voice_unavailable: false,
      reply_to: { message_id: 34, speaker: "Наоми", assistant: true, text: "Маяк сдаём 17 декабря, а Север — 24-го." },
    }],
  });
  expect((await app.deps.store.readContext(scopeKey("-500", null))).find(row => row.message_id === 35)?.voice_text)
    .toBe("Ты поэтому думаешь?");

  const follow = groupUpdate({
    text: "Наоми, я про предыдущий вопрос.", updateId: 6,
    replyTo: { message_id: 35, text: "", from: { id: 42, first_name: "Алексей" } },
  });
  await postUpdate(app.deps, app.tasks, follow);
  const next = mock.calls.filter(call => call.url.endsWith("/responses")).at(-1)?.body as typeof request;
  const nextContext = JSON.parse(next.input[0]!.content[0]!.text);
  expect(nextContext).toMatchObject({
    current: [{ reply_to: { message_id: 35, text: "Ты поэтому думаешь?" } }],
  });

  const selected = groupUpdate({
    text: "Наоми, поясни этот фрагмент.", updateId: 7,
    replyTo: { message_id: 35, text: "Полная подпись", from: { id: 42, first_name: "Алексей" } },
  });
  selected.message!.quote = { text: "Выделенная цитата" };
  await postUpdate(app.deps, app.tasks, selected);
  const quoted = mock.calls.filter(call => call.url.endsWith("/responses")).at(-1)?.body as typeof request;
  expect(JSON.parse(quoted.input[0]!.content[0]!.text)).toMatchObject({
    current: [{ reply_to: { message_id: 35, text: "Выделенная цитата", voice_text: "Ты поэтому думаешь?" } }],
  });
});

it("marks an inaccessible voice in its own turn rather than treating it as words", async () => {
  const mock = createFetchMock(call => {
    if (call.url.endsWith("/getFile")) return new Response(null, { status: 503 });
    if (call.url.endsWith("/responses")) return modelReply("Расшифровка недоступна.");
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: naomiEnv(), fetchImpl: mock.fetchImpl });
  const update = groupUpdate({ text: "Наоми, послушай." });
  update.message!.voice = { file_id: "voice_AAA", file_size: 4 };
  await postUpdate(app.deps, app.tasks, update);
  const request = mock.calls.find(call => call.url.endsWith("/responses"))!.body as {
    input: { content: { text: string }[] }[];
  };
  expect(JSON.parse(request.input[0]!.content[0]!.text)).toMatchObject({
    current: [{ text: "Наоми, послушай.", from_voice: false, voice_unavailable: true }],
  });
  expect(mock.calls.some(call => call.url.endsWith("/audio/transcriptions"))).toBe(false);
});

it("does not reuse the history of replaced quoted audio if downloading the new file fails", async () => {
  const mock = createFetchMock(call => {
    if (call.url.endsWith("/getFile")) return new Response(null, { status: 503 });
    if (call.url.endsWith("/responses")) return modelReply("Расшифровка недоступна.");
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: naomiEnv(), fetchImpl: mock.fetchImpl });
  const scope = scopeKey("-500", null);
  await app.deps.store.pushContext(scope, {
    message_id: 31, text: "[voice]", voice_text: "Расшифровка прежнего файла", date: NOW / 1000,
    message_thread_id: null, from: null,
    files: [{ kind: "voice", file_id: "voice_old", size: 4, file_name: null,
      mime_type: null, height: null, width: null, duration: 2 }],
  }, 20);
  await postUpdate(app.deps, app.tasks, groupUpdate({
    text: "Наоми, ответь на голосовое.", updateId: 3,
    replyTo: { message_id: 31, voice: { file_id: "voice_new", file_size: 4 } },
  }));
  const request = mock.calls.find(call => call.url.endsWith("/responses"))!.body as {
    input: { content: { text: string }[] }[];
  };
  const payload = request.input[0]!.content[0]!.text;
  expect(payload).not.toMatch(/Расшифровка прежнего файла|voice_(old|new)/);
  expect(JSON.parse(payload)).toMatchObject({ current: [{ reply_to: { message_id: 31, text: "[voice]" } }] });
});

it.each([34, 36])("takes a fresh reset floor after saving speech (floor %s)", async floor => {
  const mock = createFetchMock(call => {
    if (call.url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "voice/short.ogg" } });
    if (call.url.includes("/file/bot")) return new Response(new Uint8Array([1, 2, 3, 4]));
    if (call.url.endsWith("/audio/transcriptions")) return Response.json({ text: "А сейчас?" });
    if (call.url.endsWith("/responses")) return modelReply("Ответ.");
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: naomiEnv(), fetchImpl: mock.fetchImpl });
  const scope = scopeKey("-500", null);
  await app.deps.store.pushContext(scope, {
    message_id: 31, text: "Тема до сброса", date: NOW / 1000, message_thread_id: null, from: null,
  }, 20);
  const replace = app.deps.store.replaceContextVoice.bind(app.deps.store);
  app.deps.store.replaceContextVoice = async (...args) => {
    await app.deps.store.resetChat("-500", floor);
    return replace(...args);
  };
  const update = groupUpdate({ text: "Наоми, послушай.", updateId: 5 });
  update.message!.voice = { file_id: "voice_AAA", file_size: 4 };
  await postUpdate(app.deps, app.tasks, update);
  const request = mock.calls.filter(call => call.url.endsWith("/responses"));
  if (floor > 35) {
    expect(request).toHaveLength(0);
  } else {
    expect(request).toHaveLength(1);
    expect(JSON.stringify(request[0]?.body)).toContain("А сейчас?");
    expect(JSON.stringify(request[0]?.body)).not.toContain("Тема до сброса");
  }
});

it("suppresses a retained transcription when replies in one batch quote conflicting versions", async () => {
  const mock = createFetchMock(call => {
    if (call.url.endsWith("/getFile")) return new Response(null, { status: 503 });
    if (call.url.endsWith("/responses")) return modelReply("Не удалось получить голосовое.");
    return defaultResponse(call, 1);
  });
  const { deps } = createTestApp({ env: naomiEnv(), fetchImpl: mock.fetchImpl });
  const old = {
    message_id: 31, text: "[voice]", voice_text: "Старый вариант записи", date: NOW / 1000,
    message_thread_id: null, from: null,
    files: [{ kind: "voice", file_id: "voice_old", size: 4, file_name: null,
      mime_type: null, height: null, width: null, duration: 2 }],
  };
  await deps.store.pushContext(scopeKey("-500", null), old, 20);
  const primary = groupUpdate({ text: "Наоми, поясни.", updateId: 4,
    replyTo: { message_id: 31, voice: { file_id: "voice_new", file_size: 4 } } }).message!;
  const second = groupUpdate({ text: "Я про эту запись.", updateId: 5,
    replyTo: { message_id: 31, voice: { file_id: "voice_old", file_size: 4 } } }).message!;
  const wake = await buildWakeEvent({ config: deps.config, message: primary, updateId: 4, edited: false,
    addressedHow: "name", command: null, shortTerm: [old], nowMs: NOW, burst: [primary, second] });
  await answerWithOpenAI(deps, wake!);
  const request = mock.calls.find(call => call.url.endsWith("/responses"))!.body as {
    input: { content: { text: string }[] }[];
  };
  const payload = request.input[0]!.content[0]!.text;
  expect(payload).not.toMatch(/Старый вариант записи|voice_(old|new)/);
  expect(JSON.parse(payload)).toMatchObject({
    current: [{ reply_to: { message_id: 31 } }, { reply_to: { message_id: 31 } }],
  });
});
