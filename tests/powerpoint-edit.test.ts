import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { expect, it } from "vitest";
import { POWERPOINT_MIME } from "../src/core/powerpoint-document.js";
import { editPowerPoint } from "../src/core/powerpoint-edit.js";
import { buildPowerPoint } from "../src/core/powerpoint-file.js";
import type { WakeEvent } from "../src/core/types.js";
import { scopeKey } from "../src/core/store.js";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, postUpdate, testEnv } from "./helpers.js";

const original = new Uint8Array(buildPowerPoint([
  { title: "План", points: ["Сверить макет"] }, { title: "Итог", points: ["Записать & подтвердить"] },
]));
const source = unzipSync(original);
const target = "ppt/slides/slide2.xml";
const request = "Наоми, замени на слайде 2 «Записать & подтвердить» на «Проверить <копию>» и пришли копию.";
const change = { before: "Записать & подтвердить", after: "Проверить <копию>" };
const document = { file_id: "powerpoint-source", file_name: "source.pptx", file_size: original.length };
const env = testEnv({ OPENAI_MODEL: "gpt-4.1-mini", OPENAI_API_KEY: "test-openai-key", OPENAI_POWERPOINT_EDIT: "true",
  WAKE_ON_ANY_FROM: "42", BATCH_WINDOW_SECONDS: "4", VAULT_GITHUB_REPO: "example/vault", VAULT_GITHUB_TOKEN: "test-vault-token" });

it.each(["addressed reply", "unnamed reply to Naomi", "caption"])("returns a separate exact copy from a %s", async mode => {
  const fetch = createFetchMock(call => {
    if (call.url.endsWith("/getFile")) {
      expect(call.body).toMatchObject({ file_id: document.file_id });
      return Response.json({ ok: true, result: { file_path: "documents/source.pptx" } });
    }
    if (call.url.includes("/file/bot")) return new Response(original);
    if (call.url.endsWith("/sendDocument")) return Response.json({ ok: true, result: { message_id: 230 } });
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  const journal: unknown[] = [];
  app.deps.enqueueJournal = async entry => { journal.push(entry); };
  const caption = mode === "caption";
  const text = mode === "unnamed reply to Naomi" ? request.replace("Наоми, ", "") : request;
  const update = groupUpdate({ text, threadId: 13, replyTo: caption ? undefined : {
    message_id: 12, from: { id: 999, first_name: "Naomi", is_bot: true }, document,
  } });
  if (caption) update.message = { ...update.message!, text: undefined, caption: request, document };
  await postUpdate(app.deps, app.tasks, update);
  await postUpdate(app.deps, app.tasks, update);

  expect(fetch.calls.some(call => call.url.includes("api.openai.com"))).toBe(false);
  const sends = fetch.calls.filter(call => call.url.endsWith("/sendDocument"));
  expect(sends).toHaveLength(1);
  const form = sends[0]!.body as FormData;
  expect(form.get("message_thread_id")).toBe("13");
  expect(form.get("reply_parameters")).toContain('"message_id":31');
  const file = form.get("document") as File;
  expect(file.name).toBe("naomi-presentation-edited.pptx");
  expect(file.type).toBe(POWERPOINT_MIME);
  const edited = unzipSync(new Uint8Array(await file.arrayBuffer()));
  expect(Object.keys(edited).sort()).toEqual(Object.keys(source).sort());
  for (const [part, bytes] of Object.entries(source)) {
    const expected = part === target
      ? strToU8(strFromU8(bytes).replace("Записать &amp; подтвердить", "Проверить &lt;копию&gt;"))
      : bytes;
    expect(edited[part]).toEqual(expected);
  }
  expect(unzipSync(original)).toEqual(source);
  expect(journal).toEqual([expect.objectContaining({
    request: "Внести указанную правку в копию презентации PowerPoint.",
    summary: "Внесла указанную правку и отправила отдельную копию PowerPoint.",
  })]);
  const history = JSON.stringify(await app.deps.store.readContext(scopeKey("-500", 13)));
  expect(history).not.toContain(change.before);
  expect(history).not.toContain(change.after);
});

it("keeps adjacent entity encodings and supports the actual presentation slide order", () => {
  const part = strFromU8(source[target]!);
  const presentation = "ppt/presentation.xml";
  const xml = strFromU8(source[presentation]!);
  const ids = xml.match(/<p:sldId [^>]+\/>/gu)!;
  const reordered = xml.replace(ids.join(""), [...ids].reverse().join(""));
  const deck = zipSync({ ...source, [presentation]: strToU8(reordered),
    [target]: strToU8(part.replace("Записать", "&#x1F680; Записать")) });
  const output = editPowerPoint(deck, { ...change, slide: 1 });
  expect(output).not.toBeNull();
  expect(strFromU8(unzipSync(new Uint8Array(output!))[target]!)).toBe(
    part.replace("Записать &amp; подтвердить", "&#x1F680; Проверить &lt;копию&gt;"),
  );
});

it("rejects missing, duplicated and cross-run matches", () => {
  const part = strFromU8(source[target]!);
  expect(editPowerPoint(original, { ...change, slide: 1 })).toBeNull();
  const split = part.replace("Записать &amp; подтвердить", "Записать</a:t></a:r><a:r><a:t> &amp; подтвердить");
  expect(editPowerPoint(zipSync({ ...source, [target]: strToU8(split) }), change)).toBeNull();
  const duplicate = part.replace("Записать &amp; подтвердить", "Записать &amp; подтвердить, Записать &amp; подтвердить");
  expect(editPowerPoint(zipSync({ ...source, [target]: strToU8(duplicate) }), change)).toBeNull();
});

it.each([
  groupUpdate({ text: request, userId: 43, replyTo: { message_id: 12, document } }),
  groupUpdate({ text: request, edited: true, replyTo: { message_id: 12, document } }),
  groupUpdate({ text: request, entities: [{ type: "blockquote", offset: 0, length: request.length }],
    replyTo: { message_id: 12, document } }),
  groupUpdate({ text: request, replyTo: { message_id: 12, document: { ...document, file_name: "another.docx" } } }),
  groupUpdate({ text: request, replyTo: { message_id: 12, document, media_group_id: "album-2" } }),
  { ...groupUpdate({ text: request }), message: { ...groupUpdate({ text: request }).message!,
    text: undefined, caption: request, document, media_group_id: "album-1" } },
])("does not download or edit a file from an invalid request", async update => {
  const app = createTestApp({ env });
  await postUpdate(app.deps, app.tasks, update);
  expect(app.calls.some(call => call.url.endsWith("/getFile") || call.url.endsWith("/sendDocument"))).toBe(false);
});

it("keeps ordinary replacements without a presentation in the regular conversation and preserves their quotes", async () => {
  const app = createTestApp({ env: { ...env, WAKE_NAMES: "Наоми", BATCH_WINDOW_SECONDS: "0" } });
  const queue: WakeEvent[] = [];
  app.deps.enqueueOpenAI = async wake => { queue.push(wake); };
  const quoted = "Замени «старое» на «новое».";
  const text = "Наоми, замени «новое» на «проверенное».";
  const update = groupUpdate({ text, replyTo: { message_id: 12, text: quoted } });
  await postUpdate(app.deps, app.tasks, update);
  expect(queue).toHaveLength(1);
  expect(queue[0]).toMatchObject({ command: null, message: { text, reply_to: { text: quoted } } });
});
