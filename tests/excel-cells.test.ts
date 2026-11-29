import { strToU8, zipSync } from "fflate";
import { expect, it } from "vitest";
import { handleRequest } from "../src/core/handler.js";
import { buildExcelDocument } from "../src/core/excel-document.js";
import { readExcelCells } from "../src/core/excel-cells.js";
import { MemoryTranscript } from "../src/core/transcript.js";
import { scopeKey } from "../src/core/store.js";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, postUpdate, settle, testEnv, webhookRequest, NOW } from "./helpers.js";

const workbook = new Uint8Array(buildExcelDocument({ name: "Контроль", rows: [
  ["Этап", "Дней", "Код"], ["Сборка", 2, "007"], ["Проверка", 1.5, "011"],
] }));
const request = "Наоми, открой именно вложенную книгу Excel. Какие значения в ячейках B3 и C2?";
const env = testEnv({ OPENAI_MODEL: "gpt-4.1-mini", OPENAI_API_KEY: "test-openai-key", WAKE_NAMES: "Наоми",
  OPENAI_EXCEL_DOCUMENT: "true", WAKE_ON_ANY_FROM: "42", BATCH_WINDOW_SECONDS: "0",
  VAULT_GITHUB_REPO: "example/vault", VAULT_GITHUB_TOKEN: "test-vault-token" });
const document = { file_id: "xlsx_quote", file_name: "attachment.xlsx", file_size: workbook.length };
const responses = "https://api.openai.com/v1/responses";

it("reads the replied-to workbook by exact coordinate and keeps values out of the model, context and journal", async () => {
  const fetch = createFetchMock(call => {
    if (call.url.endsWith("/getFile")) {
      expect(call.body).toMatchObject({ file_id: document.file_id });
      return Response.json({ ok: true, result: { file_path: "documents/book.xlsx" } });
    }
    if (call.url.includes("/file/bot")) return new Response(workbook);
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  const journal: unknown[] = [];
  app.deps.enqueueJournal = async item => { journal.push(item); };
  const update = groupUpdate({ text: request, threadId: 13, replyTo: { message_id: 11, document } });
  await postUpdate(app.deps, app.tasks, update);
  expect(fetch.calls.some(call => call.url === responses)).toBe(false);
  expect(fetch.calls.filter(call => call.url.endsWith("/sendMessage"))).toHaveLength(1);
  expect(fetch.calls.find(call => call.url.endsWith("/sendMessage"))?.body).toMatchObject({
    text: 'Ячейки Excel из вложения\nЛист "Контроль"\nB3 — 1,5\nC2 — "007"',
    message_thread_id: 13, reply_parameters: { message_id: 31 },
  });
  expect(journal).toHaveLength(1);
  expect(JSON.stringify(journal)).toContain("Прочитала указанные ячейки из вложенной книги Excel.");
  expect(JSON.stringify(journal)).not.toContain("007");
  expect(JSON.stringify(await app.deps.store.readContext(scopeKey("-500", 13)))).not.toContain("007");
});

it("sanitizes later Telegram quotes of a cell reply before giving the model context", async () => {
  const fetch = createFetchMock(call => call.url === responses ? Response.json({ output: [
    { type: "message", content: [{ type: "output_text", text: JSON.stringify({
      reply: "Это результат чтения книги.", request: "Уточнить результат.", summary: "Объяснила источник." }),
    }] },
  ] }) : defaultResponse(call, 1));
  const app = createTestApp({ env, fetchImpl: fetch.fetchImpl });
  app.deps.enqueueJournal = async () => undefined;
  const update = groupUpdate({ text: "Наоми, откуда эти данные?", replyTo: {
    message_id: 12, from: { id: 999, first_name: "Naomi", is_bot: true },
    text: 'Ячейки Excel из вложения\nЛист "Контроль"\nC2 — "007"',
  } });
  await postUpdate(app.deps, app.tasks, { ...update, message: { ...update.message, quote: { text: "007" } } });
  const model = JSON.stringify(fetch.calls.find(call => call.url === responses)?.body);
  expect(model).toContain("Ячейки Excel из вложения");
  expect(model).not.toContain("007");
});

it("asks for one attached workbook without selecting recent media or using the model", async () => {
  const app = createTestApp({ env });
  app.deps.enqueueJournal = async () => undefined;
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: request }));
  expect(app.calls.some(call => call.url === responses || call.url.endsWith("/getFile"))).toBe(false);
  expect(app.calls.find(call => call.url.endsWith("/sendMessage"))?.body).toMatchObject({
    text: expect.stringContaining("ответом на одну книгу"),
  });
});

const p = "http://schemas.openxmlformats.org/package/2006/relationships";
const r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const s = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

function thirdPartyWorkbook(shared?: string, target = "/sheet.xml"): Uint8Array {
  const parts = {
    "_rels/.rels": `<Relationships xmlns="${p}"><Relationship Id="a" Target="files/book.xml" Type="${r}/officeDocument"/></Relationships>`,
    "files/book.xml": `<workbook xmlns="${s}" xmlns:rel="${r}"><sheets><sheet name="Скрытый" sheetId="1" state="hidden" rel:id="missing"/><sheet name="Видимый" sheetId="2" rel:id="b"/></sheets></workbook>`,
    "files/_rels/book.xml.rels": `<Relationships xmlns="${p}"><Relationship Id="b" Target="${target}" Type="${r}/worksheet"/><Relationship Id="c" Target="strings.xml" Type="${r}/sharedStrings"/></Relationships>`,
    "sheet.xml": `<worksheet xmlns="${s}"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="b"><v>1</v></c><c r="F1"><f>2+3</f><v>5</v></c><c r="G1"><f>2+4</f></c></row></sheetData></worksheet>`,
    "files/strings.xml": shared ?? `<sst xmlns="${s}"><si><r><t>00</t></r><r><t>7 &amp; _x005F_x000A_</t></r><rPh><t>не часть строки</t></rPh></si></sst>`,
  };
  return zipSync(Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)])));
}

it("resolves workbook and sheet relationships, shared rich strings, sparse cells and cached formulas", () => {
  expect(readExcelCells(thirdPartyWorkbook(), { addresses: ["A1", "B1", "C1", "F1", "G1", "XFE1"] })).toEqual({
    sheet: "Видимый",
    cells: [
      { address: "A1", value: '"007 & _x000A_"', cached: false },
      { address: "B1", value: "пусто" },
      { address: "C1", value: "ИСТИНА", cached: false },
      { address: "F1", value: "5", cached: true },
      { address: "G1", value: "у формулы нет сохранённого результата" },
      { address: "XFE1", value: "адрес вне листа" },
    ],
  });
  expect(readExcelCells(thirdPartyWorkbook(), { addresses: ["A1"], sheet: "видимый" })?.sheet).toBe("Видимый");
  expect(readExcelCells(thirdPartyWorkbook(), { addresses: ["A1"], sheet: "Нет" })).toBeNull();
});

it("rejects unsupported ZIP and XML, external targets and oversized decompressed parts", () => {
  for (const input of [
    new Uint8Array([80, 75, 3, 4]),
    thirdPartyWorkbook(undefined, "https://example.com"),
    thirdPartyWorkbook(`<!DOCTYPE sst><sst xmlns="${s}"/>`),
    thirdPartyWorkbook(`<sst xmlns="${s}"><si><t>${"0".repeat(4 * 1024 * 1024)}</t></si></sst>`),
  ]) {
    expect(readExcelCells(input, { addresses: ["A1"] })).toBeNull();
  }
});

it("keeps a captioned exact read out of an ordinary burst and future recent media or quotes", async () => {
  const fetch = createFetchMock(call => {
    if (call.url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "documents/book.xlsx" } });
    if (call.url.includes("/file/bot")) return new Response(workbook);
    if (call.url === responses) return Response.json({ output: [
      { type: "message", content: [{ type: "output_text", text: JSON.stringify({
        reply: "Уточнила.", request: "Уточнить.", summary: "Ответила." }),
      }] },
    ] });
    if (call.url.endsWith("/sendMessage")) {
      const body = call.body as { reply_parameters: { message_id: number } };
      return Response.json({ ok: true, result: { message_id: body.reply_parameters.message_id + 200 } });
    }
    return defaultResponse(call, 1);
  });
  let now = NOW;
  let finishSleep: (() => void) | undefined;
  const app = createTestApp({ env: { ...env, BATCH_WINDOW_SECONDS: "4" }, fetchImpl: fetch.fetchImpl,
    now: () => now, sleep: () => new Promise(resolve => { finishSleep = resolve; }) });
  app.deps.enqueueJournal = async () => undefined;
  const ordinary = groupUpdate({ text: "Наоми, обычный вопрос.", updateId: 1 });
  const caption = groupUpdate({ text: "", updateId: 2 });
  caption.message = { ...caption.message!, text: undefined, caption: request, document };
  await handleRequest(webhookRequest(ordinary), app.deps);
  await handleRequest(webhookRequest(caption), app.deps);
  now += 5_000;
  finishSleep?.();
  await settle(app.tasks);
  expect(fetch.calls.filter(call => call.url === responses)).toHaveLength(1);
  expect(fetch.calls.find(call => call.url.endsWith("/sendMessage") &&
    JSON.stringify(call.body).includes("Ячейки Excel из вложения"))?.body).toMatchObject({
    reply_parameters: { message_id: 32 },
  });
  expect(JSON.stringify(await app.deps.store.readContext(scopeKey("-500", null)))).not.toContain(document.file_id);

  const follow = groupUpdate({ text: "Наоми, объясни.", updateId: 3, replyTo: { ...caption.message } });
  await handleRequest(webhookRequest(follow), app.deps);
  now += 5_000;
  finishSleep?.();
  await settle(app.tasks);
  const modelCalls = fetch.calls.filter(call => call.url === responses);
  expect(modelCalls).toHaveLength(2);
  expect(modelCalls.every(call => !JSON.stringify(call.body).includes("input_file"))).toBe(true);
  expect(fetch.calls.filter(call => call.url.endsWith("/getFile"))).toHaveLength(1);
});

it("returns deterministic usage for too many addresses without downloading the workbook", async () => {
  const app = createTestApp({ env });
  app.deps.enqueueJournal = async () => undefined;
  const text = "Наоми, назови значения ячеек " + Array.from({ length: 11 }, (_, idx) => "A" + (idx + 1)).join(", ");
  await postUpdate(app.deps, app.tasks, groupUpdate({ text, replyTo: { message_id: 22, document } }));
  expect(app.calls.some(call => call.url === responses || call.url.endsWith("/getFile"))).toBe(false);
  expect(app.calls.find(call => call.url.endsWith("/sendMessage"))?.body).toMatchObject({
    text: expect.stringContaining("до 10 отдельных адресов"),
  });
});

it("bounds rendered text including escaped characters so replies stay in one labeled message", () => {
  const bytes = new Uint8Array(buildExcelDocument({ name: "Контроль",
    rows: [Array.from({ length: 10 }, (_, idx) => "Код " + idx), Array(10).fill(String.fromCharCode(0x202e).repeat(240))] }));
  const cells = readExcelCells(bytes, { addresses: Array.from("ABCDEFGHIJ", col => col + "2") })?.cells;
  expect(cells).toHaveLength(10);
  expect(cells?.every(cell => cell.value === "текст слишком длинный для ответа")).toBe(true);
});

it("filters captioned exact reads already stored by a sibling bot before loading recent attachments", async () => {
  const transcript = new MemoryTranscript();
  await transcript.push(scopeKey("-500", null), {
    message_id: 12, message_thread_id: null, date: NOW / 1000,
    text: request, from: { id: "42", username: "ada", first_name: "Ada", last_name: null, is_bot: false },
    files: [{ kind: "document", file_id: "xlsx_peer", file_name: "private.xlsx", size: 100, mime_type: null,
      width: null, height: null, duration: null }],
  }, 20);
  const fetch = createFetchMock(call => call.url === responses ? Response.json({ output: [
    { type: "message", content: [{ type: "output_text", text: JSON.stringify({
      reply: "Ответ.", request: "Вопрос.", summary: "Ответила." }),
    }] },
  ] }) : defaultResponse(call, 1));
  const app = createTestApp({ env: { ...env, SHARED_TRANSCRIPT: "true" }, transcript, fetchImpl: fetch.fetchImpl });
  app.deps.enqueueJournal = async () => undefined;
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, новый вопрос." }));
  expect(fetch.calls.some(call => call.url.endsWith("/getFile"))).toBe(false);
  const model = JSON.stringify(fetch.calls.find(call => call.url === responses)?.body);
  expect(model).toContain("новый вопрос");
  expect(model).not.toContain("B3");
  expect(model).not.toContain("private.xlsx");
});

it("rejects compressed XML whose real output exceeds the size declared in the ZIP directory", () => {
  const xml = `<sst xmlns="${s}"><si><t>007</t></si></sst>`;
  const bytes = thirdPartyWorkbook(xml + " ".repeat(100_000));
  const view = new DataView(bytes.buffer);
  const directory = view.getUint32(bytes.length - 6, true);
  for (let cursor = directory; view.getUint32(cursor, true) === 0x02014b50;) {
    const nameLength = view.getUint16(cursor + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    if (name === "files/strings.xml") {
      expect(view.getUint16(cursor + 10, true)).toBe(8);
      view.setUint32(cursor + 24, strToU8(xml).length, true);
      break;
    }
    cursor += 46 + nameLength + view.getUint16(cursor + 30, true) + view.getUint16(cursor + 32, true);
  }
  expect(readExcelCells(bytes, { addresses: ["A1"] })).toBeNull();
});
