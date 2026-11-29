import { strFromU8, unzipSync } from "fflate";
import { expect, it } from "vitest";
import { EXCEL_MIME } from "../src/core/excel-document.js";
import { MemoryTranscript } from "../src/core/transcript.js";
import { scopeKey } from "../src/core/store.js";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, postUpdate, testEnv } from "./helpers.js";

const request = 'Наоми, сделай таблицу Excel с названием «Проверка» и данными «Этап;Дней;Код\n"Сборка; QA";2;"002"\nПроверка;1,5;=2+2».';
const env = testEnv({ OPENAI_MODEL: "gpt-4.1-mini", OPENAI_API_KEY: "test-openai-key",
  OPENAI_EXCEL_DOCUMENT: "true", WAKE_ON_ANY_FROM: "42", BATCH_WINDOW_SECONDS: "0" });
const responses = "https://api.openai.com/v1/responses";

it("sends an XLSX to the right topic, preserves numbers and protects text without exposing data to the diary", async () => {
  const fetch = createFetchMock(call => call.url.endsWith("/sendDocument")
    ? Response.json({ ok: true, result: { message_id: 230 } }) : defaultResponse(call, 1));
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
  expect(file.name).toBe("naomi-workbook.xlsx");
  expect(file.type).toBe(EXCEL_MIME);
  const parts = unzipSync(new Uint8Array(await file.arrayBuffer()));
  const sheet = strFromU8(parts["xl/worksheets/sheet1.xml"]!);
  expect(strFromU8(parts["xl/workbook.xml"]!)).toContain('name="Проверка"');
  expect(sheet).toContain('<c r="B2"><v>2</v></c>');
  expect(sheet).toContain('<c r="B3"><v>1.5</v></c>');
  expect(sheet).toContain('<c r="C2" t="inlineStr"><is><t xml:space="preserve">002</t></is></c>');
  expect(sheet).toContain('<c r="C3" t="inlineStr"><is><t xml:space="preserve">=2+2</t></is></c>');
  expect(sheet).toContain("Сборка; QA");
  expect(sheet).not.toContain("<f>");
  expect(journal).toHaveLength(1);
  expect(JSON.stringify(journal)).not.toContain("Сборка; QA");
  expect(JSON.stringify(await app.deps.store.readContext(scopeKey("-500", 13)))).not.toContain("Сборка; QA");
});

it.each([
  groupUpdate({ text: request, userId: 43 }),
  groupUpdate({ text: request, edited: true }),
  groupUpdate({ text: request, entities: [{ type: "blockquote", offset: 0, length: request.length }] }),
  groupUpdate({ text: request, chatId: -501 }),
  groupUpdate({ text: request.replace("».", "», отправку отложи.") }),
  groupUpdate({ text: "Наоми, сделай таблицу Excel с данными «A;B\n1;2;3»." }),
  groupUpdate({ text: "Наоми, сделай таблицу Excel с данными «A;B\n1;\uFFFE»." }),
  groupUpdate({ text: "Наоми, сделай таблицу Excel с названием «A/B» и данными «A;B\n1;2»." }),
  groupUpdate({ text: 'Наоми, сделай таблицу Excel с данными «A;B\n1;"не закрыто».' }),
])("does not send a file for invalid or unauthorized requests", async message => {
  const app = createTestApp({ env });
  await postUpdate(app.deps, app.tasks, message);
  expect(app.calls.some(call => call.url === responses || call.url.endsWith("/sendDocument"))).toBe(false);
});

it("redacts the original table when the owner quotes the request in a later conversation", async () => {
  const fetch = createFetchMock(call => {
    if (call.url === responses) return Response.json({ output: [
      { type: "message", content: [{ type: "output_text", text: "Вижу запрос таблицы." }] },
    ] });
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  const update = groupUpdate({ text: "Наоми, какая это была просьба?", replyTo: {
    message_id: 12, from: { id: 42, first_name: "Owner", is_bot: false }, text: request,
  } });
  await postUpdate(app.deps, app.tasks, { ...update, message: { ...update.message, quote: { text: "Сборка; QA" } } });
  const body = fetch.calls.find(call => call.url === responses)?.body;
  expect(JSON.stringify(body)).toContain("Запрос на таблицу Excel");
  expect(JSON.stringify(body)).not.toContain("Сборка; QA");
});

it("does not store a document request on a bridge for another assistant, and filters earlier shared source", async () => {
  const transcript = new MemoryTranscript();
  const app = createTestApp({
    env: testEnv({ TELEGRAM_BOT_USERNAME: "helen_bot", WAKE_NAMES: "Хелен", SHARED_TRANSCRIPT: "true" }),
    transcript,
  });
  const scope = scopeKey("-500", null);
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: request, updateId: 1 }));
  expect(await app.deps.store.readContext(scope)).toEqual([]);
  await transcript.push(scope, { message_id: 31, message_thread_id: null, date: 1700000000, text: request, from: null }, 20);
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Хелен, помоги.", updateId: 3 }));
  const wake = app.calls.find(call => call.url.startsWith("https://grok.example/hook"));
  expect(wake).toBeDefined();
  expect(JSON.stringify(wake?.body)).not.toContain("Сборка; QA");
});
