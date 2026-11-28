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

it.each([42, 17])("sends a real GitHub document only for the owner (sender %s)", async userId => {
  const sha = "a".repeat(40);
  const bytes = new Uint8Array(64).fill(87);
  const api = "https://api.github.com/repos/";
  const repo = "a9ser9sereg/work";
  const mock = createFetchMock(call => {
    if (call.url === "https://api.openai.com/v1/responses") {
      const body = call.body as { tools?: { name: string }[] };
      const tool = body.tools?.[0]?.name;
      if (!tool) return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "Файл недоступен." }] }] });
      return Response.json({
        output: [{
          type: "function_call", name: tool, call_id: "call_1",
          arguments: JSON.stringify(tool === "find_documents" ? { query: "оперативка pptx" } : { id: 0 }),
        }],
      });
    }
    if (call.url === `${api}${repo}/git/trees/HEAD?recursive=1`) {
      return Response.json({ tree: [{ type: "blob", path: "Оперативка/Доклад.pptx", sha, size: bytes.length }] });
    }
    if (call.url === `${api}a9ser9sereg/it-vault/git/trees/HEAD?recursive=1`) return Response.json({ tree: [] });
    if (call.url === `${api}${repo}/git/blobs/${sha}`) return new Response(bytes);
    if (call.url.endsWith("/sendDocument")) return Response.json({ ok: true, result: { message_id: 200 } });
    return defaultResponse(call, 1);
  });
  const app = createTestApp({
    fetchImpl: mock.fetchImpl,
    env: testEnv({
      OPENAI_MODEL: "test-model", OPENAI_API_KEY: "test-key", GITHUB_DOCUMENT_TOKEN: "github-secret",
      WAKE_ON_ANY_FROM: "42", WAKE_NAMES: "Наоми",
    }),
  });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, пришли PDF или PPTX по оперативке.", userId }));
  const sent = mock.calls.filter(call => call.url.endsWith("/sendDocument"));
  expect(sent).toHaveLength(userId === 42 ? 1 : 0);
  if (userId !== 42) {
    expect(mock.calls.some(call => call.url.startsWith(api))).toBe(false);
    return;
  }
  const upload = (sent[0]?.body as FormData).get("document") as File;
  expect(upload.name).toBe("Доклад.pptx");
  expect(new Uint8Array(await upload.arrayBuffer())).toEqual(bytes);
  expect(mock.calls.some(call => call.url.endsWith("/sendMessage"))).toBe(false);
  const openai = mock.calls.filter(call => call.url === "https://api.openai.com/v1/responses");
  expect(JSON.stringify(openai)).not.toContain("github-secret");
});
