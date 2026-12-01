import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/core/handler.js";
import { encodeWakeBody } from "../src/core/grok.js";
import { MemoryTranscript } from "../src/core/transcript.js";
import type { TelegramUpdate, WakeEvent } from "../src/core/types.js";
import {
  createFetchMock,
  createTestApp,
  groupUpdate,
  postUpdate,
  settle,
  testEnv,
  type RecordedCall,
} from "./helpers.js";

const BOT_TOKEN = "123456:ABCDEFghij";
const BYTES = Uint8Array.from({ length: 64 }, (_, i) => (i < 4 ? [80, 75, 3, 4][i]! : i));

interface FileHost {
  getFile?: (fileId: string) => Response;
  file?: (path: string) => Response;
}

function telegramMock(host: FileHost = {}) {
  let next = 500;
  return createFetchMock((call) => {
    if (call.url.endsWith("/sendMessage") || call.url.endsWith("/sendDocument") || call.url.endsWith("/sendPhoto")) {
      next += 1;
      return Response.json({ ok: true, result: { message_id: next } });
    }
    if (/\/(sendChatAction|setMessageReaction|sendMessageDraft)$/.test(call.url)) {
      return Response.json({ ok: true, result: true });
    }
    if (call.url.endsWith("/getFile")) {
      const id = (call.body as { file_id: string }).file_id;
      return host.getFile
        ? host.getFile(id)
        : Response.json({ ok: true, result: { file_id: id, file_path: "documents/file_12.pptx", file_size: BYTES.byteLength } });
    }
    if (call.url.startsWith(`https://api.telegram.org/file/bot${BOT_TOKEN}/`)) {
      const path = call.url.slice(`https://api.telegram.org/file/bot${BOT_TOKEN}/`.length);
      return host.file ? host.file(path) : new Response(BYTES, { headers: { "content-length": String(BYTES.byteLength) } });
    }
    if (call.url.startsWith("https://grok.example/hook")) return new Response("accepted", { status: 202 });
    return new Response("unexpected", { status: 500 });
  });
}

function setup(options: { env?: Record<string, string>; host?: FileHost; transcript?: MemoryTranscript } = {}) {
  const mock = telegramMock(options.host);
  const logs: Record<string, unknown>[] = [];
  const app = createTestApp({
    env: testEnv({ ...options.env }),
    fetchImpl: mock.fetchImpl,
    log: (event) => logs.push(event),
    ...(options.transcript ? { transcript: options.transcript } : {}),
  });
  return { ...app, calls: mock.calls, logs };
}

function wakesOf(calls: RecordedCall[]): WakeEvent[] {
  return calls.filter((call) => call.url.startsWith("https://grok.example/hook")).map((call) => call.body as WakeEvent);
}

function fileUpdate(extra: Record<string, unknown>, options: { caption?: string; updateId?: number } = {}): TelegramUpdate {
  const update = groupUpdate({ text: "", updateId: options.updateId ?? 1 });
  const message = update.message;
  if (!message) throw new Error("no message");
  delete message.text;
  if (options.caption !== undefined) {
    message.caption = options.caption;
    message.caption_entities = [{ type: "mention", offset: 0, length: "@testbot".length }];
  }
  Object.assign(message, extra);
  return update;
}

const DOC = { file_id: "BQACAgIAAxkBAAIB_doc", file_unique_id: "u1", file_name: "plan.pptx", mime_type: "application/vnd.ms-powerpoint", file_size: 1234 };

async function wakeWithDoc(app: ReturnType<typeof setup>, extra: Record<string, unknown> = { document: DOC }): Promise<WakeEvent> {
  const response = await postUpdate(app.deps, app.tasks, fileUpdate(extra, { caption: "@testbot вот файл" }));
  expect(response.status).toBe(200);
  const wake = wakesOf(app.calls).at(-1);
  if (!wake) throw new Error("no wake");
  return wake;
}

function get(app: ReturnType<typeof setup>, url: string, token: string | null): Promise<Response> {
  return handleRequest(new Request(url, { headers: token ? { authorization: `Bearer ${token}` } : {} }), app.deps);
}

function upload(app: ReturnType<typeof setup>, token: string, query: Record<string, string>, body: Uint8Array | string = BYTES, type = "application/octet-stream") {
  const url = new URL("https://bridge.example/send/file");
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return handleRequest(new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": type },
    body,
  }), app.deps);
}

describe("inbound files", () => {
  it("lists a document with a signed download link and the send_file_url", async () => {
    const app = setup();
    const wake = await wakeWithDoc(app);
    expect(wake.message.media).toEqual(["document"]);
    expect(wake.message.files).toHaveLength(1);
    const file = wake.message.files[0];
    expect(file).toMatchObject({ kind: "document", file_name: "plan.pptx", mime_type: "application/vnd.ms-powerpoint", size: 1234, skipped: null });
    expect(file?.download_url).toMatch(/^https:\/\/bridge\.example\/file\?id=BQACAgIAAxkBAAIB_doc&sig=[A-Za-z0-9_-]{43}$/);
    expect(wake.reply.send_file_url).toBe("https://bridge.example/send/file");
    expect(JSON.stringify(wake)).not.toContain(BOT_TOKEN);
  });

  it("has an empty files list for a plain text message", async () => {
    const app = setup();
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "@testbot привет" }));
    expect(wakesOf(app.calls).at(-1)?.message.files).toEqual([]);
  });

  it("picks the largest photo size that fits, and skips a file over the cap", async () => {
    const app = setup({ env: { MAX_FILE_BYTES: "5000" } });
    const wake = await wakeWithDoc(app, {
      photo: [
        { file_id: "small", width: 90, height: 90, file_size: 900 },
        { file_id: "medium", width: 320, height: 320, file_size: 4000 },
        { file_id: "huge", width: 2000, height: 2000, file_size: 90_000 },
      ],
      document: { ...DOC, file_id: "bigdoc", file_size: 6000 },
    });
    const photo = wake.message.files.find((file) => file.kind === "photo");
    expect(photo?.download_url).toContain("id=medium&");
    expect(photo?.size).toBe(4000);
    const big = wake.message.files.find((file) => file.kind === "document");
    expect(big).toMatchObject({ download_url: null, skipped: "too_large", size: 6000 });
  });

  it("covers audio, voice, video, video_note, animation and sticker, and ignores malformed entries", async () => {
    const app = setup();
    const wake = await wakeWithDoc(app, {
      audio: { file_id: "a1", duration: 61, mime_type: "audio/mpeg", file_name: "song.mp3" },
      voice: { file_id: "v1", duration: 3 },
      video: { file_id: "vid1", width: 640, height: 360 },
      video_note: { file_id: "vn1" },
      animation: { file_id: "an1" },
      sticker: { file_id: "st1" },
      document: { file_id: "has space and /slash" },
    });
    expect(wake.message.files.map((file) => file.kind).sort()).toEqual(["animation", "audio", "sticker", "video", "video_note", "voice"]);
    expect(wake.message.files.find((file) => file.kind === "audio")).toMatchObject({ duration: 61, file_name: "song.mp3" });
  });

  it("gives the routine the files of the message being replied to", async () => {
    const app = setup();
    const update = groupUpdate({
      text: "@testbot отправь это Лиане",
      replyTo: { message_id: 7, text: "версия", chat: { id: -500, type: "supergroup" }, from: { id: 1, is_bot: false }, document: DOC },
    });
    await postUpdate(app.deps, app.tasks, update);
    const wake = wakesOf(app.calls).at(-1);
    expect(wake?.message.reply_to?.files[0]).toMatchObject({ kind: "document", file_name: "plan.pptx" });
    expect(wake?.message.reply_to?.files[0]?.download_url).toContain("/file?id=");
  });

  it("records a file with no caption in the shared transcript as a placeholder line", async () => {
    const transcript = new MemoryTranscript();
    const app = setup({ env: { SHARED_TRANSCRIPT: "true", WAKE_NAMES: "Тест" }, transcript });
    await postUpdate(app.deps, app.tasks, fileUpdate({ document: DOC }, { updateId: 1 }));
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "@testbot что там?", updateId: 2 }));
    const wake = wakesOf(app.calls).at(-1);
    expect(wake?.short_term.map((line) => line.text)).toContain("[document: plan.pptx]");
  });
});

describe("GET /file", () => {
  it("streams the bytes with the reply token and the signed link, and never exposes the bot token", async () => {
    const app = setup();
    const wake = await wakeWithDoc(app);
    const response = await get(app, wake.message.files[0]?.download_url ?? "", wake.reply.token);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="file_12.pptx"');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(BYTES);
    expect(JSON.stringify([...response.headers])).not.toContain(BOT_TOKEN);
    expect(JSON.stringify(app.logs)).not.toContain(BOT_TOKEN);
    const hosts = new Set(app.calls.map((call) => new URL(call.url).host));
    expect([...hosts].sort()).toEqual(["api.telegram.org", "grok.example"]);
  });

  it("needs a bearer, and only a reply token (not the operator key)", async () => {
    const app = setup({ env: { OUTBOUND_API_KEY: "k".repeat(40) } });
    const wake = await wakeWithDoc(app);
    const url = wake.message.files[0]?.download_url ?? "";
    expect((await get(app, url, null)).status).toBe(401);
    expect((await get(app, url, "k".repeat(40))).status).toBe(403);
    expect((await get(app, url, "v1.garbage.garbage")).status).toBe(401);
  });

  it("refuses a file id the wake was not shown, a forged signature, and another wake's link", async () => {
    const app = setup();
    const first = await wakeWithDoc(app);
    const url = new URL(first.message.files[0]?.download_url ?? "");
    const other = new URL(url);
    other.searchParams.set("id", "SomeOtherFileId");
    expect((await get(app, other.toString(), first.reply.token)).status).toBe(403);
    const forged = new URL(url);
    forged.searchParams.set("sig", "A".repeat(43));
    expect((await get(app, forged.toString(), first.reply.token)).status).toBe(403);
    const missing = new URL(url);
    missing.searchParams.delete("sig");
    expect((await get(app, missing.toString(), first.reply.token)).status).toBe(400);

    await postUpdate(app.deps, app.tasks, fileUpdate({ document: DOC }, { caption: "@testbot ещё", updateId: 2 }));
    const second = wakesOf(app.calls).at(-1);
    expect(second?.reply.wake_id).not.toBe(first.reply.wake_id);
    // The first wake's link signed under another wake id does not open with the second wake's token.
    expect((await get(app, url.toString(), second?.reply.token ?? "")).status).toBe(403);
    const bad = new URL(url);
    bad.searchParams.set("id", "has space");
    expect((await get(app, bad.toString(), first.reply.token)).status).toBe(400);
  });

  it("refuses a file over the cap by size, by header, and while streaming", async () => {
    const bySize = setup({
      env: { MAX_FILE_BYTES: "1024" },
      host: { getFile: (id) => Response.json({ ok: true, result: { file_id: id, file_path: "documents/a.bin", file_size: 5000 } }) },
    });
    const wakeA = await wakeWithDoc(bySize, { document: { ...DOC, file_size: 100 } });
    const a = await get(bySize, wakeA.message.files[0]?.download_url ?? "", wakeA.reply.token);
    expect(a.status).toBe(413);
    expect(bySize.calls.some((call) => call.url.startsWith("https://api.telegram.org/file/"))).toBe(false);

    const byHeader = setup({
      env: { MAX_FILE_BYTES: "1024" },
      host: {
        getFile: (id) => Response.json({ ok: true, result: { file_id: id, file_path: "documents/a.bin" } }),
        file: () => new Response(new Uint8Array(10), { headers: { "content-length": "999999" } }),
      },
    });
    const wakeB = await wakeWithDoc(byHeader, { document: { ...DOC, file_size: 100 } });
    expect((await get(byHeader, wakeB.message.files[0]?.download_url ?? "", wakeB.reply.token)).status).toBe(413);

    const streaming = setup({
      env: { MAX_FILE_BYTES: "1024" },
      host: {
        getFile: (id) => Response.json({ ok: true, result: { file_id: id, file_path: "documents/a.bin" } }),
        file: () => new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(800));
            controller.enqueue(new Uint8Array(800));
            controller.close();
          },
        })),
      },
    });
    const wakeC = await wakeWithDoc(streaming, { document: { ...DOC, file_size: 100 } });
    const response = await get(streaming, wakeC.message.files[0]?.download_url ?? "", wakeC.reply.token);
    expect(response.status).toBe(200);
    await expect(response.arrayBuffer()).rejects.toThrow();
  });

  it("maps Telegram failures to 404 and 502, and rejects an unsafe file_path", async () => {
    const gone = setup({ host: { getFile: () => Response.json({ ok: false, description: "Bad Request: file is too big" }, { status: 400 }) } });
    const wakeA = await wakeWithDoc(gone);
    expect((await get(gone, wakeA.message.files[0]?.download_url ?? "", wakeA.reply.token)).status).toBe(404);

    const down = setup({ host: { getFile: () => new Response("x", { status: 500 }) } });
    const wakeB = await wakeWithDoc(down);
    expect((await get(down, wakeB.message.files[0]?.download_url ?? "", wakeB.reply.token)).status).toBe(502);

    const traversal = setup({ host: { getFile: (id) => Response.json({ ok: true, result: { file_id: id, file_path: "../../etc/passwd" } }) } });
    const wakeC = await wakeWithDoc(traversal);
    const response = await get(traversal, wakeC.message.files[0]?.download_url ?? "", wakeC.reply.token);
    expect(response.status).toBe(502);
    expect(traversal.calls.some((call) => call.url.startsWith("https://api.telegram.org/file/"))).toBe(false);
  });

  it("is GET only", async () => {
    const app = setup();
    const response = await handleRequest(new Request("https://bridge.example/file", { method: "POST" }), app.deps);
    expect(response.status).toBe(405);
  });

});

describe("POST /send/file", () => {
  function form(call: RecordedCall | undefined): FormData {
    expect(call?.body).toBeInstanceOf(FormData);
    return call?.body as FormData;
  }

  it("uploads one document with a caption, reply target and the final flag", async () => {
    const app = setup();
    const wake = await wakeWithDoc(app);
    const response = await upload(app, wake.reply.token, {
      chat_id: wake.reply.chat_id,
      filename: "итог.pptx",
      caption: "Готово",
      reply_to_message_id: String(wake.message.message_id),
      final: "true",
    }, BYTES, "application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; message_ids: number[] };
    expect(body.ok).toBe(true);
    expect(body.message_ids).toHaveLength(1);
    const call = app.calls.find((item) => item.url.endsWith("/sendDocument"));
    expect(call?.url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`);
    const data = form(call);
    expect(data.get("chat_id")).toBe("-500");
    expect(data.get("caption")).toBe("Готово");
    expect(JSON.parse(String(data.get("reply_parameters")))).toMatchObject({ message_id: wake.message.message_id });
    expect(data.get("disable_notification")).toBe("false");
    const document = data.get("document") as File;
    expect(document.name).toBe("итог.pptx");
    expect(document.type).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(new Uint8Array(await document.arrayBuffer())).toEqual(BYTES);
    // A second final on the same wake is a repeat, never a second upload.
    const again = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "x.pptx", final: "true" });
    expect(((await again.json()) as { already_sent?: boolean }).already_sent).toBe(true);
    expect(app.calls.filter((item) => item.url.endsWith("/sendDocument"))).toHaveLength(1);
  });

  it("sends a progress file silently and keeps the wake open", async () => {
    const app = setup();
    const wake = await wakeWithDoc(app);
    const response = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "draft.txt", idempotency_key: "draft-1" }, "черновик", "text/plain; charset=utf-8");
    expect(response.status).toBe(200);
    const data = form(app.calls.find((item) => item.url.endsWith("/sendDocument")));
    expect(data.get("disable_notification")).toBe("true");
    expect((data.get("document") as File).type).toBe("text/plain");
    const repeat = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "draft.txt", idempotency_key: "draft-1" }, "черновик");
    expect(((await repeat.json()) as { already_sent?: boolean }).already_sent).toBe(true);
    const final = await handleRequest(new Request("https://bridge.example/send", {
      method: "POST",
      headers: { authorization: `Bearer ${wake.reply.token}`, "content-type": "application/json" },
      body: JSON.stringify({ chat_id: "-500", text: "вот", final: true }),
    }), app.deps);
    expect(final.status).toBe(200);
  });

  it("sends an image as a photo only when asked and only for a supported type", async () => {
    const app = setup();
    const wake = await wakeWithDoc(app);
    const ok = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "a.png", as: "photo", idempotency_key: "p1" }, BYTES, "image/png");
    expect(ok.status).toBe(200);
    expect(app.calls.some((call) => call.url.endsWith("/sendPhoto"))).toBe(true);
    expect(form(app.calls.find((call) => call.url.endsWith("/sendPhoto"))).get("photo")).toBeInstanceOf(File);
    const bad = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "a.pptx", as: "photo", idempotency_key: "p2" });
    expect(bad.status).toBe(400);
    const wrong = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "a.pptx", as: "video", idempotency_key: "p3" });
    expect(wrong.status).toBe(400);
  });

  it("requires auth and scope before it reads the body", async () => {
    const app = setup();
    const wake = await wakeWithDoc(app);
    const anonymous = await handleRequest(new Request("https://bridge.example/send/file?chat_id=-500", { method: "POST", body: BYTES }), app.deps);
    expect(anonymous.status).toBe(401);
    const wrongChat = await upload(app, wake.reply.token, { chat_id: "-999", filename: "a.bin" });
    expect(wrongChat.status).toBe(403);
    const wrongThread = await upload(app, wake.reply.token, { chat_id: "-500", filename: "a.bin", message_thread_id: "5" });
    expect(wrongThread.status).toBe(403);
    expect(app.calls.some((call) => call.url.endsWith("/sendDocument"))).toBe(false);
  });

  it("accepts the operator key only for an allowlisted chat", async () => {
    const app = setup({ env: { OUTBOUND_API_KEY: "k".repeat(40) } });
    const ok = await upload(app, "k".repeat(40), { chat_id: "-500", filename: "ops.txt", idempotency_key: "op-1" }, BYTES, "text/plain");
    expect(ok.status).toBe(200);
    const denied = await upload(app, "k".repeat(40), { chat_id: "-777", filename: "ops.txt", idempotency_key: "op-2" }, BYTES, "text/plain");
    expect(denied.status).toBe(403);
  });

  it("delivers a Codex file only to the configured private owner", async () => {
    const key = "c".repeat(40);
    const operatorKey = "o".repeat(40);
    const app = setup({ env: {
      CODEX_FILE_DELIVERY_KEY: key, WAKE_ON_ANY_FROM: "42",
      OUTBOUND_API_KEY: operatorKey, ALLOWLIST_USER_IDS: "42",
    } });
    for (const selection of [
      { chat_id: "-500" }, { chat_id: "42" }, { message_thread_id: "5" },
      { reply_to_message_id: "1" }, { wake_id: "wake" }, { final: "true" },
    ] as Record<string, string>[]) {
      const denied = await upload(app, key, selection);
      expect(denied.status).toBe(403);
    }
    const deniedText = await handleRequest(new Request("https://bridge.example/send", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ chat_id: "42", text: "not a file" }),
    }), app.deps);
    expect(deniedText.status).toBe(401);
    expect(app.calls.some((call) => call.url.endsWith("/sendDocument"))).toBe(false);

    const query = { filename: "codex.txt", idempotency_key: "codex-1" };
    const accepted = await upload(app, key, query);
    expect(accepted.status).toBe(200);
    expect((await upload(app, key, query)).status).toBe(200);
    const sent = app.calls.filter((call) => call.url.endsWith("/sendDocument"));
    expect(sent).toHaveLength(1);
    expect((sent[0].body as FormData).get("chat_id")).toBe("42");
    expect((sent[0].body as FormData).has("message_thread_id")).toBe(false);
    const operator = await upload(app, operatorKey, { ...query, chat_id: "42", filename: "operator.txt" });
    expect(operator.status).toBe(200);
    expect(app.calls.filter((call) => call.url.endsWith("/sendDocument"))).toHaveLength(2);
  });

  it.each(["", "-500", "42,43", "42,garbage"])("disables the Codex key without one valid positive owner (%s)", async (owners) => {
    const key = "c".repeat(40);
    const app = setup({ env: { CODEX_FILE_DELIVERY_KEY: key, WAKE_ON_ANY_FROM: owners } });
    expect((await upload(app, key, { filename: "codex.txt" })).status).toBe(401);
    expect(app.calls.some((call) => call.url.endsWith("/sendDocument"))).toBe(false);
  });

  it("enforces the size cap by header and while streaming, and rejects empty files and long captions", async () => {
    const app = setup({ env: { MAX_FILE_BYTES: "1024" } });
    const wake = await wakeWithDoc(app);
    const big = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "big.bin", idempotency_key: "b1" }, new Uint8Array(2048));
    expect(big.status).toBe(413);
    const chunked = await handleRequest(new Request(`https://bridge.example/send/file?chat_id=-500&filename=c.bin&idempotency_key=b2`, {
      method: "POST",
      headers: { authorization: `Bearer ${wake.reply.token}` },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(700));
          controller.enqueue(new Uint8Array(700));
          controller.close();
        },
      }),
      duplex: "half",
    }), app.deps);
    expect(chunked.status).toBe(413);
    const empty = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "e.bin", idempotency_key: "b3" }, new Uint8Array(0));
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ error: "empty_file" });
    const tiny = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "t.bin", idempotency_key: "b3b" }, new Uint8Array(2));
    expect(tiny.status).toBe(400);
    const tinyBody = await tiny.json() as { error: string; min_bytes: number };
    expect(tinyBody.error).toBe("tiny_file");
    expect(tinyBody.min_bytes).toBeGreaterThan(2);
    const caption = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "e.bin", caption: "я".repeat(1025), idempotency_key: "b4" });
    expect(caption.status).toBe(413);
    expect(app.calls.some((call) => call.url.endsWith("/sendDocument"))).toBe(false);
  });

  it("cleans the filename and the declared type", async () => {
    const app = setup();
    const wake = await wakeWithDoc(app);
    await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: '../../etc/pa"ss\nwd.pptx', idempotency_key: "n1" }, BYTES, "not a mime type");
    const data = form(app.calls.find((call) => call.url.endsWith("/sendDocument")));
    const document = data.get("document") as File;
    expect(document.name).not.toMatch(/[\\/"\n\r]/);
    expect(document.name.endsWith("pptx")).toBe(true);
    expect(document.type).toBe("application/octet-stream");
  });

  it("frees the key on a Telegram refusal so the file can be sent again", async () => {
    let fail = true;
    const mock = createFetchMock((call) => {
      if (call.url.endsWith("/sendDocument")) {
        if (fail) return Response.json({ ok: false, description: "Bad Request: wrong file" }, { status: 400 });
        return Response.json({ ok: true, result: { message_id: 600 } });
      }
      if (/\/(sendChatAction|setMessageReaction)$/.test(call.url)) return Response.json({ ok: true, result: true });
      if (call.url.startsWith("https://grok.example/hook")) return new Response("accepted", { status: 202 });
      return new Response("unexpected", { status: 500 });
    });
    const app = createTestApp({ env: testEnv(), fetchImpl: mock.fetchImpl });
    await postUpdate(app.deps, app.tasks, fileUpdate({ document: DOC }, { caption: "@testbot hi" }));
    const wake = wakesOf(mock.calls).at(-1);
    if (!wake) throw new Error("no wake");
    const first = await handleRequest(new Request(`https://bridge.example/send/file?chat_id=-500&filename=a.bin&final=true`, {
      method: "POST", headers: { authorization: `Bearer ${wake.reply.token}` }, body: BYTES,
    }), app.deps);
    expect(first.status).toBe(502);
    fail = false;
    const second = await handleRequest(new Request(`https://bridge.example/send/file?chat_id=-500&filename=a.bin&final=true`, {
      method: "POST", headers: { authorization: `Bearer ${wake.reply.token}` }, body: BYTES,
    }), app.deps);
    expect(second.status).toBe(200);
    await settle(app.tasks);
  });

  it("writes the sent file into the shared transcript and is POST only", async () => {
    const transcript = new MemoryTranscript();
    const app = setup({ env: { SHARED_TRANSCRIPT: "true", BOT_DISPLAY_NAME: "Эмбер" }, transcript });
    const wake = await wakeWithDoc(app);
    await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "plan.pptx", caption: "держи", idempotency_key: "t1" });
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "@testbot и что?", updateId: 3 }));
    const next = wakesOf(app.calls).at(-1);
    expect(next?.short_term.some((line) => line.from?.is_bot && line.text === "[file: plan.pptx] держи")).toBe(true);
    const response = await handleRequest(new Request("https://bridge.example/send/file", { method: "GET" }), app.deps);
    expect(response.status).toBe(405);
  });

  it("derives a filename and extension from Content-Type when they are missing", async () => {
    const app = setup();
    const wake = await wakeWithDoc(app);
    const unnamed = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, idempotency_key: "fn1" }, BYTES, "application/pdf");
    expect(unnamed.status).toBe(200);
    const noExt = await upload(app, wake.reply.token, { chat_id: wake.reply.chat_id, filename: "отчёт", idempotency_key: "fn2" }, BYTES, "image/jpeg");
    expect(noExt.status).toBe(200);
    const docs = app.calls.filter((call) => call.url.endsWith("/sendDocument"));
    const names = docs.map((call) => (form(call).get("document") as File).name);
    expect(names).toContain("file.pdf");
    expect(names).toContain("отчёт.jpg");
  });
});

describe("recent media from an earlier message by the same sender", () => {
  it("signs earlier photos into recent_media on a later text wake, and keeps them off short_term", async () => {
    const app = setup();
    const photos = Array.from({ length: 4 }, (_, i) => fileUpdate({
      photo: [{ file_id: `photo_early_${i}`, file_unique_id: `u${i}`, width: 800, height: 600, file_size: 20_000 }],
      media_group_id: "album-4",
    }, { updateId: 10 + i }));
    for (const update of photos) {
      const message = update.message!;
      delete message.caption;
      delete message.caption_entities;
      const response = await postUpdate(app.deps, app.tasks, update);
      expect(response.status).toBe(200);
    }
    await postUpdate(app.deps, app.tasks, groupUpdate({
      text: "@testbot переделай ту фото где трое",
      updateId: 20,
      entities: [{ type: "mention", offset: 0, length: 8 }],
    }));
    const wakes = wakesOf(app.calls);
    const last = wakes.at(-1);
    expect(last).toBeDefined();
    const keys = Object.keys(last!);
    expect(keys.indexOf("message")).toBeLessThan(keys.indexOf("recent_media")!);
    expect(keys.indexOf("recent_media")).toBeLessThan(keys.indexOf("short_term"));
    expect(last!.recent_media?.omitted).toBe(0);
    expect(last!.recent_media?.messages.map((item) => item.message_id)).toEqual(photos.map((item) => item.message!.message_id));
    expect(last!.recent_media?.messages.every((item) => item.media_group_id === "album-4")).toBe(true);
    expect(last!.recent_media?.messages.every((item) => item.files.some((file) => file.kind === "photo" && file.download_url?.includes("/file?id=")))).toBe(true);
    expect(last!.short_term.some((item) => "files" in item && item.files)).toBe(false);
    expect(JSON.stringify(last!.short_term)).not.toContain("photo_early_");
    expect(JSON.stringify(last!.short_term)).not.toContain("file_id");
    expect(new TextEncoder().encode(encodeWakeBody(last!)).length).toBeLessThanOrEqual(16 * 1024);
  });
});
