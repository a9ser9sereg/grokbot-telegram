import { expect, it } from "vitest";
import { naturalWorkspaceRequest } from "../src/core/workspace-language.js";
import { scopeKey } from "../src/core/store.js";
import { createFetchMock, createTestApp, defaultResponse, dmUpdate, groupUpdate, postUpdate, testEnv } from "./helpers.js";

const repo = "https://api.github.com/repos/example/english";
const path = "Проба Наоми.md";
const fileUrl = `${repo}/contents/${encodeURIComponent(path)}`;
const base = "1".repeat(40);
const fileSha = "2".repeat(40);
const commit = "3".repeat(40);
const old = "Статус: новый";
const replacement = "Статус: проверен";
const text = `# Тест\r\n${old}\r\nХвост  \r\n`;
const updated = text.replace(old, replacement);
const auth = { OPENAI_MODEL: "model", OPENAI_API_KEY: "key", WORKSPACE_GITHUB_OWNER: "example",
  WORKSPACE_GITHUB_TOKEN: "test-workspace-secret", WAKE_ON_ANY_FROM: "42", BATCH_WINDOW_SECONDS: "4" };

function file(content: string): Response {
  const bytes = Buffer.from("\uFEFF" + content);
  return Response.json({ type: "file", path, sha: fileSha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
}

it.each([
  `/github@testbot read english ${path}`,
  `Наоми, прочитай «${path}» в репозитории english.`,
  `@testbot, пожалуйста, открой https://github.com/example/english/blob/main/${encodeURIComponent(path)}`,
  "Naomi, покажи README репозитория english",
])("reads a UTF-8 document without exposing it to the model or history: %s", async request => {
  const mock = createFetchMock(call => {
    if (call.url === repo) return Response.json({ full_name: "example/english", default_branch: "main" });
    if (call.url === `${repo}/commits/main`) return Response.json({ sha: base });
    if (call.url === `${fileUrl}?ref=${base}` || call.url === `${repo}/readme?ref=${base}`) {
      return file(text + auth.WORKSPACE_GITHUB_TOKEN);
    }
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: testEnv(auth), fetchImpl: mock.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: request }));
  const reply = mock.calls.find(call => call.url.endsWith("/sendMessage"));
  expect(reply?.body).toMatchObject({ text: expect.stringContaining(old) });
  expect(JSON.stringify(reply?.body)).not.toContain(auth.WORKSPACE_GITHUB_TOKEN);
  expect(mock.calls.some(call => call.url.startsWith("https://api.openai.com"))).toBe(false);
  const context = await app.deps.store.readContext(scopeKey("-500", null));
  expect(context.some(message => message.text === "Обработала команду GitHub.")).toBe(true);
  expect(JSON.stringify(context)).not.toContain(old);
});

it.each(["slash", "natural"] as const)("commits and reads back an exact %s replacement on a separate branch", async form => {
  let branch: string | undefined;
  const longReplacement = "<".repeat(2450);
  const expected = updated.replace(replacement, longReplacement);
  const mock = createFetchMock(call => {
    if (call.url === repo) return Response.json({ full_name: "example/english", default_branch: "main" });
    if (call.url === `${repo}/commits/main`) return Response.json({ sha: base });
    if (call.url === `${fileUrl}?ref=${base}`) return file(text);
    if (call.url === `${repo}/git/refs`) {
      const created = call.body as { ref: string; sha: string };
      expect(created).toMatchObject({ ref: expect.stringMatching(/^refs\/heads\/naomi\/telegram-/), sha: base });
      branch = created.ref.replace("refs/heads/", "");
      return Response.json({ object: { sha: base } });
    }
    if (call.url === fileUrl && call.method === "PUT") {
      const body = call.body as { content: string };
      expect(body).toMatchObject({ sha: fileSha, branch });
      expect(Buffer.from(body.content, "base64").toString()).toBe("\uFEFF" + expected);
      return Response.json({ commit: { sha: commit } });
    }
    if (call.url === `${fileUrl}?ref=${commit}`) return file(expected);
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: testEnv(auth), fetchImpl: mock.fetchImpl });
  const message = groupUpdate({
    text: form === "slash" ? `/github@testbot edit english ${path}\n${old}\n${longReplacement}` :
      `Наоми, в файле «${path}» репозитория english замени «${old}» на «${longReplacement}».`,
    replyTo: { message_id: 10, text: "前".repeat(3700) },
  });
  await postUpdate(app.deps, app.tasks, message);
  await postUpdate(app.deps, app.tasks, message);
  expect(mock.calls.filter(call => call.method === "PUT")).toHaveLength(1);
  expect(mock.calls.find(call => call.url.endsWith("/sendMessage"))?.body)
    .toMatchObject({ text: expect.stringContaining(`https://github.com/example/english/commit/${commit}`) });
});

it.each([
  groupUpdate({ text: `Наоми, замени в файле «${path}» репозитория english «${old}» на «${replacement}».`, userId: 43 }),
  groupUpdate({ text: `Наоми, замени в файле «${path}» репозитория english «${old}» на «${replacement}».`, edited: true }),
  groupUpdate({ text: `Наоми, прочитай «${path}» в репозитории english.`, chatId: -501 }),
  groupUpdate({ text: `Замени в файле «${path}» репозитория english «${old}» на «${replacement}».` }),
  groupUpdate({ text: `Наоми, в файле «${path}» репозитория english объясни, как заменить «${old}» на «${replacement}».` }),
  groupUpdate({ text: `Наоми, не заменяй в файле «${path}» репозитория english «${old}» на «${replacement}».` }),
  dmUpdate(`Прочитай https://github.com/other/english/blob/main/${encodeURIComponent(path)}.`),
  dmUpdate(`Прочитай https://github.com/example/english/blob/main/folder/../${encodeURIComponent(path)}.`),
  dmUpdate(`Прочитай «${path}» и README.md в репозитории english.`),
  dmUpdate(`Замени в «${path}» репозитория english или fork «${old}» на «${replacement}».`),
  dmUpdate(`Замени «${old}» в репозитории english.`),
  dmUpdate(`Замени в «${path}» репозитория english, если: согласуем «${old}» на «${replacement}».`),
  dmUpdate(`Замени в «${path}» репозитория english, но только в ветке feature «${old}» на «${replacement}».`),
  dmUpdate(`Замени в docs/my notes.md репозитория english «${old}» на «${replacement}».`),
  dmUpdate(`Замени в Guide.md! репозитория english «${old}» на «${replacement}».`),
  dmUpdate(`Замени в файле README репозитория english «${old}» на «${replacement}».`, 1, {
    entities: [{ type: "code", offset: "Замени в файле ".length, length: "README".length }],
  }),
  dmUpdate(`Замени в Guide.md репозитория english~ «${old}» на «${replacement}».`),
  dmUpdate(`Замени в Guide.mdрепозитория english «${old}» на «${replacement}».`),
  dmUpdate(`Замени в «${path}» репозитория english «${old}» на «${replacement}».`, 1, {
    entities: [{ type: "text_link", offset: 10, length: path.length, url: "https://github.com/example/english/blob/feature/Guide.md" }],
  }),
  groupUpdate({ text: `Наоми, в «${path}» репозитория english замени «${old}» на «${replacement}».`,
    entities: [{ type: "blockquote", offset: 0, length: 60 }] }),
  groupUpdate({ text: `Наоми, замени в «${path}» репозитория english «${old}» на «${replacement}».`,
    entities: [{ type: "code", offset: 7, length: 6 }] }),
  groupUpdate({ text: `/github@testbot edit english ${path}\n${old}\n${replacement}`, userId: 43 }),
  groupUpdate({ text: `/github@testbot edit english ${path}\n${old}\n${replacement}`, edited: true }),
  groupUpdate({ text: `/github@testbot read english ${path}`, chatId: -501 }),
  dmUpdate(`/github\u200B read english ${path}`),
  dmUpdate(`/github read english ${path}`, 1, { via_bot: { id: 5, is_bot: true, first_name: "Inline" } }),
  dmUpdate(`/github read english ${path}`, 1, { is_from_offline: true }),
  dmUpdate(`/github read ../ ${path}`),
  dmUpdate(`/github edit english .github/workflows/test.yml\n${old}\n${replacement}`),
])("does not reach GitHub for invalid or unauthorized commands", async message => {
  const app = createTestApp({ env: testEnv({ ...auth, ALLOWLIST_USER_IDS: "42" }) });
  await postUpdate(app.deps, app.tasks, message);
  expect(app.calls.some(call => call.url.startsWith("https://api.github.com"))).toBe(false);
});

it("rejects GitHub redirects without following the Location", async () => {
  const mock = createFetchMock(call => call.url === repo
    ? Response.redirect("https://example.net/redirect", 307) : defaultResponse(call, 1));
  const app = createTestApp({ env: testEnv(auth), fetchImpl: mock.fetchImpl });
  await postUpdate(app.deps, app.tasks, dmUpdate(`/github read english ${path}`));
  expect(mock.calls.filter(call => call.url.startsWith("https://api.github.com")))
    .toMatchObject([{ url: repo, redirect: "manual" }]);
  expect(mock.calls.some(call => call.url.includes("example.net"))).toBe(false);
});

it("keeps a quoted GitHub preview out of a subsequent model request", async () => {
  let modelInput: unknown;
  const mock = createFetchMock(call => {
    if (call.url === "https://api.openai.com/v1/responses") {
      modelInput = call.body;
      return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "Вижу ссылку на результат." }] }] });
    }
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: testEnv({ ...auth, BATCH_WINDOW_SECONDS: "0" }), fetchImpl: mock.fetchImpl });
  await app.deps.store.pushContext(scopeKey("-500", null), {
    message_id: 13, date: null, text: "Наоми, в Guide.md репозитория english замени «peer-old-value» на «peer-new-value».", from: null,
    message_thread_id: null,
  }, 10);
  const reply = groupUpdate({ text: "Что дальше?", replyTo: {
    message_id: 14,
    from: { id: 100, is_bot: true, first_name: "Naomi", username: "testbot" },
    text: "GitHub · чтение файла\nprivate-preview-only-in-telegram",
  } });
  await postUpdate(app.deps, app.tasks, { ...reply, message: { ...reply.message, quote: { text: "private-preview-only-in-telegram" } } });
  expect(modelInput).toBeDefined();
  expect(JSON.stringify(modelInput)).toContain("GitHub · чтение файла");
  expect(JSON.stringify(modelInput)).not.toContain("private-preview-only-in-telegram");
  expect(JSON.stringify(modelInput)).not.toContain("peer-old-value");
});

it("does not create a GitHub branch after a conversation reset during the read", async () => {
  let resetChat: () => Promise<unknown> = async () => undefined;
  const mock = createFetchMock(async call => {
    if (call.url === repo) return Response.json({ full_name: "example/english", default_branch: "main" });
    if (call.url === `${repo}/commits/main`) return Response.json({ sha: base });
    if (call.url === `${fileUrl}?ref=${base}`) {
      await resetChat();
      return file(text);
    }
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: testEnv(auth), fetchImpl: mock.fetchImpl });
  resetChat = () => app.deps.store.resetChat("-500", 99);
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: `/github@testbot edit english ${path}\n${old}\n${replacement}` }));
  expect(mock.calls.some(call => call.url === `${fileUrl}?ref=${base}`)).toBe(true);
  expect(mock.calls.filter(call => call.url.startsWith(repo)).map(call => call.method)).toEqual(["GET", "GET", "GET"]);
});

it("never forwards an unaddressed group command into the bot's later context", async () => {
  const app = createTestApp({ env: testEnv(auth) });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: `/github edit english ${path}\n${old}\n${replacement}` }));
  expect(app.calls).toHaveLength(0);
  expect(await app.deps.store.readContext(scopeKey("-500", null))).toEqual([]);
});

it("lets the owner reset the private workspace even with a group-only general allowlist", async () => {
  const app = createTestApp({ env: testEnv({ ...auth, ALLOWLIST_USER_IDS: "", ALLOWLIST_CHAT_IDS: "-500" }) });
  await postUpdate(app.deps, app.tasks, dmUpdate("/new"));
  expect(await app.deps.store.contextFloor("42")).toBe(11);
});

it("keeps an unaddressed discussion about a repository on the normal chat route", async () => {
  const mock = createFetchMock(call => {
    if (call.url.endsWith("/responses")) {
      return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "Давай уточним структуру." }] }] });
    }
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: testEnv({ ...auth, BATCH_WINDOW_SECONDS: "0" }), fetchImpl: mock.fetchImpl });
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Покажи структуру документа в репозитории english." }));
  expect(mock.calls.some(call => call.url.endsWith("/responses"))).toBe(true);
  expect(mock.calls.some(call => call.url.startsWith(repo))).toBe(false);
});

it("keeps a forwarded workspace preview out of the owner's following model request", async () => {
  const app = createTestApp({ env: testEnv(auth) });
  await postUpdate(app.deps, app.tasks, dmUpdate("GitHub · чтение файла\nprivate-preview", 1, {
    forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Naomi" },
  }));
  expect(app.calls).toHaveLength(0);
});

it.each([
  ["Наоми, прочитай `README` репозитория english.", { path: "README", readme: false }],
  ["Наоми, прочитай Guide.md.abcdefghijklm репозитория english.", { path: "Guide.md.abcdefghijklm" }],
  ["Наоми, прочитай «Guide.md!» репозитория english.", { path: "Guide.md!" }],
  ["Наоми, прочитай «Dockerfile» репозитория english.", { path: "Dockerfile" }],
  ["Наоми, открой https://github.com/example/english/blob/develop/Guide.md!", { path: "Guide.md!", ref: "develop" }],
])("keeps an explicit file and ref intact: %s", (request, target) => {
  expect(naturalWorkspaceRequest(request)?.command).toMatchObject(target);
});

it("does not reintroduce private natural edit text through a Telegram quote", async () => {
  const mock = createFetchMock(call => {
    if (call.url.endsWith("/responses")) {
      return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "Вижу запрос." }] }] });
    }
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: testEnv({ ...auth, ALLOWLIST_USER_IDS: "42" }), fetchImpl: mock.fetchImpl });
  await postUpdate(app.deps, app.tasks, dmUpdate("Что дальше?", 1, {
    reply_to_message: dmUpdate("Замени в Guide.md репозитория english «private-old» на «private-new».", 2).message,
    quote: { text: "private-new" },
  }));
  const request = mock.calls.find(call => call.url.endsWith("/responses"));
  expect(JSON.stringify(request?.body)).toContain("Запрос к GitHub");
  expect(JSON.stringify(request?.body)).not.toContain("private-new");
});
