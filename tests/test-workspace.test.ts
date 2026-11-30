import { expect, it, vi } from "vitest";
import runner from "../src/adapters/cloudflare/test-workspace.js";
import type { JournalEntry } from "../src/core/journal.js";
import { TEST_REPORT_NAME } from "../src/core/test-workspace.js";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, postUpdate, testEnv } from "./helpers.js";

const text = "Наоми, запусти тесты в отдельной рабочей среде и пришли отчёт.";
const run = () => runner.fetch(new Request("https://test-workspace.internal/run", { method: "POST" }));
const env = testEnv({
  OPENAI_MODEL: "gpt-4.1-mini", OPENAI_API_KEY: "test-openai-key", WAKE_ON_ANY_FROM: "42",
  NAOMI_TEST_WORKSPACE_CHAT_ID: "-500", ALLOWLIST_CHAT_IDS: "-500,-501",
  VAULT_GITHUB_REPO: "example/vault", VAULT_GITHUB_TOKEN: "test-vault-token",
});

it("runs a separate suite once, sends its report to the originating topic and queues a matching journal entry", async () => {
  const fetch = createFetchMock(call => call.url.endsWith("/sendDocument")
    ? Response.json({ ok: true, result: { message_id: 230 } }) : defaultResponse(call, 1));
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  app.deps.runTestWorkspace = vi.fn(run);
  let receiptAtEnqueue: Awaited<ReturnType<typeof app.deps.store.readSend>> = null;
  const entry = vi.fn(async (record: JournalEntry) => {
    receiptAtEnqueue = await app.deps.store.readSend(`${record.wakeId}:final`, app.deps.now());
  });
  app.deps.enqueueJournal = entry;
  const update = groupUpdate({ text, threadId: 13 });
  await postUpdate(app.deps, app.tasks, update);
  await postUpdate(app.deps, app.tasks, update);
  expect(app.deps.runTestWorkspace).toHaveBeenCalledTimes(1);
  expect(fetch.calls.some(call => call.url.includes("api.openai.com"))).toBe(false);
  const sends = fetch.calls.filter(call => call.url.endsWith("/sendDocument"));
  expect(sends).toHaveLength(1);
  const form = sends[0]!.body as FormData;
  expect(form.get("message_thread_id")).toBe("13");
  expect(form.get("reply_parameters")).toContain('"message_id":31');
  const file = form.get("document") as File;
  expect(file.name).toBe(TEST_REPORT_NAME);
  const report = await file.text();
  expect(report.match(/^PASS /gm)).toHaveLength(3);
  expect(report).toContain("excel-smoke-v1");
  expect(entry).toHaveBeenCalledTimes(1);
  expect(receiptAtEnqueue).toMatchObject({ state: "sent", message_ids: [230] });
  expect(report).toContain(entry.mock.calls[0]![0].summary);
});

it.each([
  groupUpdate({ text, userId: 43 }),
  groupUpdate({ text, chatId: -501 }),
  groupUpdate({ text, edited: true }),
  groupUpdate({ text, entities: [{ type: "blockquote", offset: 0, length: text.length }] }),
  groupUpdate({ text: text.replace("Наоми", "@other_bot") }),
])("drops unauthorized or ineligible requests", async update => {
  const app = createTestApp({ env });
  app.deps.runTestWorkspace = vi.fn(run);
  await postUpdate(app.deps, app.tasks, update);
  expect(app.deps.runTestWorkspace).not.toHaveBeenCalled();
  expect(app.calls).toHaveLength(0);
});

it("rejects requests with input and returns a fresh receipt per run", async () => {
  const request = new Request("https://test-workspace.internal/run", { method: "POST", body: "payload" });
  expect((await runner.fetch(request)).status).toBe(404);
  const first = await (await run()).json() as { run: string; results: boolean[] };
  const second = await (await run()).json() as typeof first;
  expect(first.results).toEqual([true, true, true]);
  expect(second.run).not.toBe(first.run);
});

it("reports service failure without an attachment or model call", async () => {
  const app = createTestApp({ env });
  app.deps.runTestWorkspace = async () => Response.json({ results: [true, true, true] });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text }));
  expect(app.calls.some(call => call.url.endsWith("/sendDocument") || call.url.includes("api.openai.com"))).toBe(false);
  expect(app.calls.find(call => call.url.endsWith("/sendMessage"))?.body).toMatchObject({
    text: expect.stringContaining("Не получила отчёт"),
  });
});

it("leaves other assistants' normal conversation routing intact", async () => {
  const app = createTestApp({ env: testEnv({ TELEGRAM_BOT_USERNAME: "other_bot" }) });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: text.replace("Наоми", "@other_bot") }));
  expect(app.calls.some(call => call.url.startsWith("https://grok.example/hook"))).toBe(true);
});

it("does not queue a report summary when Telegram rejects the attachment", async () => {
  const fetch = createFetchMock(call => call.url.endsWith("/sendDocument")
    ? Response.json({ ok: false }, { status: 400 }) : defaultResponse(call, 1));
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  app.deps.runTestWorkspace = run;
  const journal = vi.fn(async () => {});
  app.deps.enqueueJournal = journal;
  await postUpdate(app.deps, app.tasks, groupUpdate({ text }));
  expect(fetch.calls.some(call => call.url.endsWith("/sendDocument"))).toBe(true);
  expect(journal).not.toHaveBeenCalled();
});

const longText = "Наоми, запусти длительную проверку в отдельной рабочей среде и пришли отчёт.";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

it("delivers progress before running and journals only after the final Telegram receipt", async () => {
  const ready = deferred<void>();
  const running = deferred<void>();
  const upload = deferred<void>();
  const uploading = deferred<FormData>();
  const fetch = createFetchMock(async call => {
    if (!call.url.endsWith("/sendDocument")) return defaultResponse(call, 1);
    uploading.resolve(call.body as FormData);
    await upload.promise;
    return Response.json({ ok: true, result: { message_id: 231 } });
  });
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  const journal = vi.fn(async (_entry: JournalEntry) => {});
  app.deps.enqueueJournal = journal;
  app.deps.runLongTestWorkspace = vi.fn(async () => {
    running.resolve();
    await ready.promise;
    return run();
  });
  const pending = postUpdate(app.deps, app.tasks, groupUpdate({ text: longText, threadId: 13 }));
  try {
    await Promise.race([running.promise, pending.then(() => { throw new Error("No long run"); })]);
    const progress = fetch.calls.filter(call => call.url.endsWith("/sendMessage"));
    expect(progress).toHaveLength(1);
    expect(progress[0]!.body).toMatchObject({
      chat_id: "-500", message_thread_id: 13, reply_parameters: { message_id: 31 },
      text: expect.stringContaining("Начинаю длительную проверку"),
    });
    expect(fetch.calls.some(call => call.url.endsWith("/sendDocument"))).toBe(false);
    expect(journal).not.toHaveBeenCalled();

    ready.resolve();
    const form = await Promise.race([uploading.promise, pending.then(() => { throw new Error("No report"); })]);
    expect(form.get("chat_id")).toBe("-500");
    expect(form.get("message_thread_id")).toBe("13");
    expect(form.get("reply_parameters")).toContain('"message_id":31');
    expect(journal).not.toHaveBeenCalled();
    upload.resolve();
    await pending;

    const file = form.get("document") as File;
    expect(file.name).toBe(TEST_REPORT_NAME);
    const report = await file.text();
    expect(report.match(/^PASS /gm)).toHaveLength(3);
    expect(journal).toHaveBeenCalledTimes(1);
    const entry = journal.mock.calls[0]![0];
    expect(report).toContain(entry.summary);
    expect(await app.deps.store.readSend(`${entry.wakeId}:final`, app.deps.now())).toMatchObject({
      state: "sent", message_ids: [231],
    });
  } finally {
    ready.resolve();
    upload.resolve();
    await pending;
  }
});

it("does not route a disabled long test to the short runner or the model", async () => {
  const app = createTestApp({ env });
  app.deps.runTestWorkspace = vi.fn(run);
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: longText }));
  expect(app.deps.runTestWorkspace).not.toHaveBeenCalled();
  expect(app.calls).toHaveLength(0);
});

it("returns the report without repeating progress when the status receipt is ambiguous", async () => {
  const fetch = createFetchMock(call => {
    if (call.url.endsWith("/sendMessage")) return new Response(null, { status: 503 });
    if (call.url.endsWith("/sendDocument")) return Response.json({ ok: true, result: { message_id: 231 } });
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  app.deps.runLongTestWorkspace = vi.fn(run);
  app.deps.enqueueJournal = vi.fn(async () => {});
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: longText, threadId: 13 }));
  expect(app.deps.runLongTestWorkspace).toHaveBeenCalledTimes(1);
  expect(fetch.calls.filter(call => call.url.endsWith("/sendMessage"))).toHaveLength(1);
  expect(fetch.calls.filter(call => call.url.endsWith("/sendDocument"))).toHaveLength(1);
  expect(app.deps.enqueueJournal).toHaveBeenCalledTimes(1);
});

it("does not start a long test when the delivery journal is unconfigured", async () => {
  const app = createTestApp({ env: { ...env, VAULT_GITHUB_TOKEN: "" } });
  app.deps.runLongTestWorkspace = vi.fn(run);
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: longText }));
  expect(app.deps.runLongTestWorkspace).not.toHaveBeenCalled();
  expect(app.calls).toHaveLength(0);
});
