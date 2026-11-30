import { strFromU8, unzipSync } from "fflate";
import { expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { answerWithOpenAI } from "../src/core/openai.js";
import type { WakeEvent } from "../src/core/types.js";
import { POWERPOINT_MIME, powerpointDocumentRequest } from "../src/core/powerpoint-document.js";
import { scopeKey } from "../src/core/store.js";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, NOW, postUpdate, testEnv } from "./helpers.js";

const request = "Наоми, сделай презентацию на 2 слайда о проверке. Заголовки «План» и «Итог».";
const env = testEnv({
  OPENAI_MODEL: "gpt-4.1-mini", OPENAI_API_KEY: "test-openai-key",
  OPENAI_POWERPOINT_DOCUMENT: "true", WAKE_ON_ANY_FROM: "42", BATCH_WINDOW_SECONDS: "4",
});
const responses = "https://api.openai.com/v1/responses";
const slides = [{ title: "План", points: ["Сборка < теста & ревью"] }, { title: "Итог", points: ["Сверить оба слайда"] }];
const draft = (value: unknown) => Response.json({ status: "completed", output: [
  { type: "message", content: [{ type: "output_text", text: JSON.stringify({ slides: value }) }] },
] });

it("sends a PPTX from an ordinary request to the right topic once and keeps its content out of history and journal", async () => {
  const fetch = createFetchMock(call => {
    if (call.url === responses) return draft(slides);
    if (call.url.endsWith("/sendDocument")) return Response.json({ ok: true, result: { message_id: 230 } });
    return defaultResponse(call, 1);
  });
  const app = createTestApp({
    env: { ...env, VAULT_GITHUB_REPO: "example/vault", VAULT_GITHUB_TOKEN: "test-vault-token" }, fetchImpl: fetch.fetchImpl,
  });
  const journal: unknown[] = [];
  app.deps.enqueueJournal = async item => { journal.push(item); };
  const update = groupUpdate({ text: request, threadId: 13, replyTo: {
    message_id: 12, from: { id: 42, first_name: "Owner", is_bot: false }, text: "Чужая тема",
  } });
  await postUpdate(app.deps, app.tasks, update);
  await postUpdate(app.deps, app.tasks, update);
  const drafts = fetch.calls.filter(call => call.url === responses);
  expect(drafts).toHaveLength(1);
  expect(drafts[0]?.body).toMatchObject({ input: request.split("презентацию ")[1], store: false });
  const sends = fetch.calls.filter(call => call.url.endsWith("/sendDocument"));
  expect(sends).toHaveLength(1);
  const form = sends[0]!.body as FormData;
  expect(form.get("chat_id")).toBe("-500");
  expect(form.get("message_thread_id")).toBe("13");
  expect(form.get("reply_parameters")).toContain('"message_id":31');
  const file = form.get("document") as File;
  expect(file.name).toBe("naomi-presentation.pptx");
  expect(file.type).toBe(POWERPOINT_MIME);
  const parts = unzipSync(new Uint8Array(await file.arrayBuffer()));
  expect(Object.keys(parts).filter(name => /^ppt\/slides\/slide\d+\.xml$/u.test(name))).toHaveLength(2);
  expect(strFromU8(parts["ppt/slides/slide1.xml"]!)).toContain("Сборка &lt; теста &amp; ревью");
  expect(strFromU8(parts["ppt/slides/slide2.xml"]!)).toContain("Сверить оба слайда");
  expect(journal).toEqual([expect.objectContaining({
    request: "Подготовить презентацию PowerPoint.", summary: "Подготовила и отправила презентацию PowerPoint.",
  })]);
  const history = JSON.stringify(await app.deps.store.readContext(scopeKey("-500", 13)));
  expect(history).not.toContain("Заголовки");
  expect(history).not.toContain("Сверить оба слайда");
});

it.each([
  groupUpdate({ text: request, userId: 43 }),
  groupUpdate({ text: request, edited: true }),
  groupUpdate({ text: request, entities: [{ type: "blockquote", offset: 0, length: request.length }] }),
  groupUpdate({ text: request, chatId: -501 }),
  groupUpdate({ text: "Наоми, сделай презентацию. Просто пример команды." }),
  groupUpdate({ text: "Наоми, сделай презентацию на 9 слайдов о встрече." }),
])("does not call the model or send a file for an invalid or unauthorized request", async update => {
  const app = createTestApp({ env });
  await postUpdate(app.deps, app.tasks, update);
  expect(app.calls.some(call => call.url === responses || call.url.endsWith("/sendDocument"))).toBe(false);
});

it.each([
  { modelSlides: [] },
  { modelSlides: slides.slice(0, 1) },
  { modelSlides: [{ title: "План", points: ["\uFFFE"] }, slides[1]] },
])("does not send a file when the model returns an invalid draft (%j)", async ({ modelSlides }) => {
  const fetch = createFetchMock(call => call.url === responses ? draft(modelSlides) : defaultResponse(call, 1));
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: request }));
  expect(fetch.calls.some(call => call.url.endsWith("/sendDocument"))).toBe(false);
  expect(fetch.calls.find(call => call.url.endsWith("/sendMessage"))?.body).toMatchObject({
    text: expect.stringContaining("Укажи тему"),
  });
});

it("accepts a conversational request in a private chat and honors the feature flag", async () => {
  const text = "Можешь сделать мне презентацию в PowerPoint о запуске?";
  expect(powerpointDocumentRequest(loadConfig(env), text, true)).toBe(true);
  expect(powerpointDocumentRequest(loadConfig(env), text, false)).toBe(false);
  expect(powerpointDocumentRequest(loadConfig({ ...env, OPENAI_POWERPOINT_DOCUMENT: "false" }), text, true)).toBe(false);
});

it("ignores a stale Telegram message on its first delivery", async () => {
  const app = createTestApp({ env });
  const update = groupUpdate({ text: request });
  await postUpdate(app.deps, app.tasks, { ...update, message: { ...update.message, date: 1_699_990_000 } });
  expect(app.calls).toEqual([]);
});

it("keeps an unaddressed request in the normal conversation of another assistant", async () => {
  const app = createTestApp({ env: testEnv({ WAKE_ON_ANY_FROM: "42", WAKE_NAMES: "Хелен" }) });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Сделай презентацию к встрече." }));
  expect(app.calls.some(call => call.url.startsWith("https://grok.example/hook"))).toBe(true);
});

it("skips a queued request whose Telegram message expires while waiting", async () => {
  let now = NOW;
  const app = createTestApp({ env: { ...env, REPLY_TOKEN_TTL_SECONDS: "60" }, now: () => now });
  const queue: WakeEvent[] = [];
  app.deps.enqueueOpenAI = async wake => { queue.push(wake); };
  const update = groupUpdate({ text: request });
  await postUpdate(app.deps, app.tasks, { ...update, message: { ...update.message, date: NOW / 1000 - 50 } });
  expect(queue).toHaveLength(1);
  now += 11_000;
  expect((await answerWithOpenAI(app.deps, queue[0]!)).reason).toBe("powerpoint_expired");
  expect(app.calls.some(call => call.url === responses || call.url.endsWith("/sendDocument"))).toBe(false);
});

it("keeps an unaddressed private request available to another assistant with PowerPoint off", async () => {
  const app = createTestApp({ env: testEnv({ WAKE_ON_ANY_FROM: "42", WAKE_NAMES: "Хелен" }) });
  const update = groupUpdate({ text: "Сделай презентацию к встрече." });
  await postUpdate(app.deps, app.tasks, {
    ...update, message: { ...update.message, chat: { id: 42, type: "private" } },
  });
  expect(app.calls.some(call => call.url.startsWith("https://grok.example/hook"))).toBe(true);
});

it("does not deliver or journal a draft when the original request expires during the model call", async () => {
  let now = NOW;
  const fetch = createFetchMock(call => {
    if (call.url !== responses) return defaultResponse(call, 1);
    now += 11_000;
    return draft(slides);
  });
  const app = createTestApp({ env: { ...env, REPLY_TOKEN_TTL_SECONDS: "60",
    VAULT_GITHUB_REPO: "example/vault", VAULT_GITHUB_TOKEN: "test-vault-token" },
    fetchImpl: fetch.fetchImpl, now: () => now,
  });
  const journal: unknown[] = [];
  app.deps.enqueueJournal = async entry => { journal.push(entry); };
  const update = groupUpdate({ text: request });
  await postUpdate(app.deps, app.tasks, { ...update, message: { ...update.message, date: NOW / 1000 - 50 } });
  expect(fetch.calls.some(call => call.url === responses)).toBe(true);
  expect(fetch.calls.some(call => call.url.endsWith("/sendDocument") || call.url.endsWith("/sendMessage"))).toBe(false);
  expect(journal).toEqual([]);
});
