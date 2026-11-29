import { expect, it } from "vitest";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, postUpdate, testEnv } from "./helpers.js";

const request = "Наоми, найди в интернете, когда появился первый RFC.";
const env = testEnv({ OPENAI_MODEL: "gpt-4.1-mini", OPENAI_API_KEY: "test-openai-key",
  OPENAI_WEB_SEARCH: "true", WAKE_ON_ANY_FROM: "42", BATCH_WINDOW_SECONDS: "0", WORKSPACE_GITHUB_OWNER: "example",
  GROK_WEBHOOK_SENDER_KEY: "synthetic-grok-sender-key-1234" });
const responses = "https://api.openai.com/v1/responses";

it("sends only the owner's explicit question to web search and delivers validated clickable sources", async () => {
  const preview = "Первый RFC опубликован в 1969 году.";
  const mock = createFetchMock(call => {
    if (call.url !== responses) return defaultResponse(call, 1);
    expect(call.body).toMatchObject({ input: "когда появился первый RFC.", tools: [{ type: "web_search" }],
      tool_choice: "required", max_tool_calls: 1, store: false });
    expect(JSON.stringify(call.body)).not.toContain("private quoted text");
    return Response.json({ status: "completed", output: [
      { type: "web_search_call", status: "completed" },
      { type: "message", content: [{ type: "output_text", text: preview + " https://example.org/unverified example\u200b.org 127.0.0.1 ➡️.ws", annotations: [
        { type: "url_citation", url: "https://www.rfc-editor.org/rfc/rfc1", end_index: preview.length },
        { type: "url_citation", url: "https://user:pass@example.net/a" },
      ] }] },
    ] });
  });
  const app = createTestApp({ env, fetchImpl: mock.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: request, replyTo: { message_id: 9, text: "private quoted text" } }));
  expect(mock.calls.filter(call => call.url === responses)).toHaveLength(1);
  const body = mock.calls.find(call => call.url.endsWith("/sendMessage"))?.body;
  expect(body).toMatchObject({ text: expect.stringContaining(preview + "\nhttps://www.rfc-editor.org/rfc/rfc1") });
  expect(JSON.stringify(body)).not.toContain("user:pass");
  expect(JSON.stringify(body)).not.toContain("example.org");
  expect(JSON.stringify(body)).not.toContain("127.0.0.1");
  expect(JSON.stringify(body)).not.toContain("➡️.ws");
});

it.each([
  groupUpdate({ text: request, userId: 43 }),
  groupUpdate({ text: request, edited: true }),
  groupUpdate({ text: request, chatId: -501 }),
  groupUpdate({ text: request, entities: [{ type: "blockquote", offset: 0, length: request.length }] }),
  groupUpdate({ text: "Наоми, найди в интернете " + "x".repeat(510) + " sk-" + "x".repeat(24) }),
  groupUpdate({ text: "Наоми, найди в интернете " + env.GROK_WEBHOOK_SENDER_KEY }),
  groupUpdate({ text: "Наоми, найди в интернете ? Это пример команды." }),
  groupUpdate({ text: "Наоми, найди в интернете …" }),
  groupUpdate({ text: "Наоми, найди в интернете … Это пример команды." }),
])("does not send search for invalid or unauthorized requests", async message => {
  const app = createTestApp({ env });
  await postUpdate(app.deps, app.tasks, message);
  expect(app.calls.some(call => call.url === responses)).toBe(false);
});

it("does not present unsupported text as a successful search", async () => {
  const mock = createFetchMock(call => call.url === responses
    ? Response.json({ status: "completed", output: [{ type: "web_search_call", status: "completed" },
      { type: "message", content: [{ type: "output_text", text: "Unverified claim" }] }] })
    : defaultResponse(call, 1));
  const app = createTestApp({ env, fetchImpl: mock.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: request }));
  const body = mock.calls.find(call => call.url.endsWith("/sendMessage"))?.body;
  expect(body).toMatchObject({ text: expect.stringContaining("Поиск не вернул источники") });
  expect(JSON.stringify(body)).not.toContain("Unverified claim");
});

it("honors explicit web search about GitHub", async () => {
  const app = createTestApp({ env });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, посмотри в интернете, когда GitHub добавил поддержку passkeys." }));
  expect(app.calls.find(call => call.url === responses)?.body).toMatchObject({
    input: "когда GitHub добавил поддержку passkeys.", tools: [{ type: "web_search" }],
  });
});

it("does not start web search after a freestanding command question", async () => {
  const mock = createFetchMock(call => call.url === responses
    ? Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Вижу пример." }] }] })
    : defaultResponse(call, 1));
  const app = createTestApp({ env, fetchImpl: mock.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, проверь в интернете? Это пример команды, ничего не ищи." }));
  expect(mock.calls.find(call => call.url === responses)?.body).not.toHaveProperty("tools");
});

it("does not report an incomplete API response as a checked answer", async () => {
  const mock = createFetchMock(call => call.url === responses
    ? Response.json({ status: "incomplete", output: [
      { type: "web_search_call", status: "completed" },
      { type: "message", status: "incomplete", content: [{ type: "output_text", text: "Partial result",
        annotations: [{ type: "url_citation", url: "https://www.rfc-editor.org/rfc/rfc1" }] }] },
    ] })
    : defaultResponse(call, 1));
  const app = createTestApp({ env, fetchImpl: mock.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: request }));
  expect(mock.calls.find(call => call.url.endsWith("/sendMessage"))?.body)
    .toMatchObject({ text: expect.stringContaining("Поиск не завершился") });
});

it("only shows validated citation URLs when annotations include an untrusted title", async () => {
  const mock = createFetchMock(call => call.url === responses
    ? Response.json({ status: "completed", output: [
      { type: "web_search_call", status: "completed" },
      { type: "message", content: [{ type: "output_text", text: "Подтверждено.",
        annotations: [{ type: "url_citation", url: "https://www.rfc-editor.org/rfc/rfc1",
          title: "https://example.org/unverified" }] }] },
    ] })
    : defaultResponse(call, 1));
  const app = createTestApp({ env, fetchImpl: mock.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: request }));
  const body = mock.calls.find(call => call.url.endsWith("/sendMessage"))?.body;
  expect(body).toMatchObject({ text: expect.stringContaining("https://www.rfc-editor.org/rfc/rfc1") });
  expect(JSON.stringify(body)).not.toContain("example.org");
});
