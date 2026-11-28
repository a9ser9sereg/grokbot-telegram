import { expect, it } from "vitest";
import { scopeKey } from "../src/core/store.js";
import { MemoryTranscript } from "../src/core/transcript.js";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, NOW, postUpdate, testEnv } from "./helpers.js";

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
  ["credit_balance_exhausted", "Наоми: закончились кредиты OpenAI. Ответы возобновятся после начисления кредитов."],
  ["insufficient_quota", "Наоми: у ключа нет доступной квоты OpenAI. Проверь баланс в API-организации, к которой привязан ключ."],
])("reports %s without retrying OpenAI", async (code, text) => {
  const mock = createFetchMock(call => call.url === "https://api.openai.com/v1/responses"
    ? Response.json({ error: { code } }, { status: 429 })
    : defaultResponse(call, 1));
  const app = createTestApp({
    fetchImpl: mock.fetchImpl,
    env: testEnv({ OPENAI_MODEL: "test-model", OPENAI_API_KEY: "test-key", WAKE_NAMES: "Наоми", BOT_DISPLAY_NAME: "Наоми" }),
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

it("uses the configured assistant name and instructions for OpenAI", async () => {
  const mock = createFetchMock(call => call.url === "https://api.openai.com/v1/responses"
    ? Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "Привет." }] }] })
    : defaultResponse(call, 1));
  const app = createTestApp({
    fetchImpl: mock.fetchImpl,
    env: testEnv({
      OPENAI_MODEL: "test-model",
      OPENAI_API_KEY: "test-key",
      BOT_DISPLAY_NAME: "Лиана",
      WAKE_NAMES: "Лиана",
      OPENAI_INSTRUCTIONS: "Начинай рабочие ответы с результата.",
    }),
  });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Лиана, привет." }));
  const body = mock.calls.find(call => call.url === "https://api.openai.com/v1/responses")?.body as { instructions: string };
  expect(body.instructions).toContain("Ты Лиана");
  expect(body.instructions).toContain("Начинай рабочие ответы с результата.");
  expect(body.instructions).not.toContain("Наоми");
});
