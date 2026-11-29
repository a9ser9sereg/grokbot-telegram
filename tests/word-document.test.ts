import { expect, it } from "vitest";
import { scopeKey } from "../src/core/store.js";
import { WORD_MIME } from "../src/core/word-document.js";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, postUpdate, testEnv } from "./helpers.js";

const request = "Наоми, сделай Word-документ с заголовком «Проверка Наоми» и текстом «Документ создан из Telegram».";
const env = testEnv({ OPENAI_MODEL: "gpt-4.1-mini", OPENAI_API_KEY: "test-openai-key",
  OPENAI_WORD_DOCUMENT: "true", WAKE_ON_ANY_FROM: "42", BATCH_WINDOW_SECONDS: "0" });
const responses = "https://api.openai.com/v1/responses";

it("sends a real Word file in the correct topic, keeps its text out of history and journals delivery once", async () => {
  const fetch = createFetchMock(call => {
    if (call.url.endsWith("/sendDocument")) return Response.json({ ok: true, result: { message_id: 190 } });
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: { ...env, VAULT_GITHUB_REPO: "example/vault", VAULT_GITHUB_TOKEN: "test-vault-token" },
    fetchImpl: fetch.fetchImpl });
  const journal: unknown[] = [];
  app.deps.enqueueJournal = async item => { journal.push(item); };
  const update = groupUpdate({ text: request, threadId: 13 });
  await postUpdate(app.deps, app.tasks, update);
  await postUpdate(app.deps, app.tasks, update);
  expect(fetch.calls.some(call => call.url === responses)).toBe(false);
  const sends = fetch.calls.filter(call => call.url.endsWith("/sendDocument"));
  expect(sends).toHaveLength(1);
  const form = sends[0]!.body as FormData;
  expect(form.get("chat_id")).toBe("-500");
  expect(form.get("message_thread_id")).toBe("13");
  expect(form.get("reply_parameters")).toContain('"message_id":31');
  const file = form.get("document") as File;
  expect(file.name).toBe("naomi-document.docx");
  expect(file.type).toBe(WORD_MIME);
  expect(Array.from(new Uint8Array(await file.arrayBuffer()).slice(0, 4))).toEqual([80, 75, 3, 4]);
  expect(journal).toHaveLength(1);
  expect(JSON.stringify(journal)).not.toContain("Документ создан из Telegram");
  expect(JSON.stringify(await app.deps.store.readContext(scopeKey("-500", 13)))).not.toContain("Документ создан из Telegram");
});

it("drafts prose only from the direct document brief, then sends the resulting Word file", async () => {
  const fetch = createFetchMock(call => {
    if (call.url === responses) return Response.json({ status: "completed", output: [
      { type: "message", content: [{ type: "output_text", text: JSON.stringify({ title: "План встречи", paragraphs: ["Обсудить этапы."] }) }] },
    ] });
    if (call.url.endsWith("/sendDocument")) return Response.json({ ok: true, result: { message_id: 191 } });
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, подготовь документ Word на тему «Краткий план встречи».",
    replyTo: { message_id: 5, text: "private quoted context" } }));
  const call = fetch.calls.find(item => item.url === responses);
  expect(call?.body).toMatchObject({ input: "Краткий план встречи", store: false, text: { format: { name: "word_document" } } });
  expect(JSON.stringify(call?.body)).not.toContain("private quoted context");
  expect(fetch.calls.some(item => item.url.endsWith("/sendDocument"))).toBe(true);
});

it.each([
  groupUpdate({ text: request, userId: 43 }),
  groupUpdate({ text: request, edited: true }),
  groupUpdate({ text: request, entities: [{ type: "blockquote", offset: 0, length: request.length }] }),
  groupUpdate({ text: request, chatId: -501 }),
  groupUpdate({ text: request.replace("Проверка Наоми", "Проверка \uFFFF") }),
  groupUpdate({ text: "Наоми, создай Word-документ? Это пример." }),
  groupUpdate({ text: "Наоми, сделай Word-документ с планом встречи, но не создавай и не отправляй файл." }),
  groupUpdate({ text: "Наоми, сделай Word-документ с планом встречи только после моего подтверждения." }),
  groupUpdate({ text: "Наоми, подготовь документ Word на тему «Краткий план встречи», но не нужно отправлять его." }),
  groupUpdate({ text: "Наоми, подготовь документ Word на тему «Краткий план встречи», отправку пока отложи." }),
  groupUpdate({ text: "Наоми, подготовь документ Word на тему «Краткий план встречи», когда будет время." }),
  groupUpdate({ text: "Наоми, подготовь документ Word на тему «Краткий план встречи». Пока отправлять не надо." }),
])("does not prepare a file for invalid or unauthorized requests", async message => {
  const app = createTestApp({ env });
  await postUpdate(app.deps, app.tasks, message);
  expect(app.calls.some(call => call.url === responses || call.url.endsWith("/sendDocument"))).toBe(false);
});

it("packages an exact body in straight quotes without sending it to the model", async () => {
  const fetch = createFetchMock(call => call.url.endsWith("/sendDocument")
    ? Response.json({ ok: true, result: { message_id: 192 } }) : defaultResponse(call, 1));
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: 'Наоми, сделай Word-документ с текстом "Неизменная фраза".' }));
  expect(fetch.calls.some(call => call.url === responses)).toBe(false);
  expect(fetch.calls.some(call => call.url.endsWith("/sendDocument"))).toBe(true);
});

it("packages nested guillemets literally", async () => {
  const fetch = createFetchMock(call => call.url.endsWith("/sendDocument")
    ? Response.json({ ok: true, result: { message_id: 193 } }) : defaultResponse(call, 1));
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text:
    "Наоми, сделай Word-документ с заголовком «Проверка» и текстом «Открыть раздел «План».»." }));
  expect(fetch.calls.some(call => call.url === responses)).toBe(false);
  expect(fetch.calls.some(call => call.url.endsWith("/sendDocument"))).toBe(true);
});
