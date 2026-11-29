import { strToU8, zipSync } from "fflate";
import type { Config } from "./config.js";
import type { AppDeps } from "./deps.js";
import { takeQuoted } from "./document-request.js";
import type { WakeEvent } from "./types.js";
import { workspaceAddress } from "./workspace-language.js";
import { workspaceChat, workspaceOwner } from "./workspace.js";

export const EXCEL_DOCUMENT_COMMAND = "naomi:document:excel";
export const EXCEL_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const REQUEST = /^(?:пожалуйста,?\s+)?(?:создай|сделай|подготовь|собери|оформи)\s+(?:excel[ -](?:таблицу|файл)|(?:таблицу|файл)\s+(?:excel|xlsx)|xlsx)(?=$|[\s,:.?!])/iu;
const MAX_ROWS = 60;
const MAX_COLUMNS = 12;
const SHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006/relationships";
type Cell = string | number;
type WorkbookData = { name: string; rows: Cell[][] };
type ExcelExchange = { reply: string; request: string; summary: string; file?: ArrayBuffer };

export function excelDocumentRequest(config: Config, text: string, privateChat: boolean): boolean {
  if (!config.openaiModel || !config.openaiExcelDocument) return false;
  const { addressee, body } = workspaceAddress(text);
  const addressed = addressee
    ? addressee === `@${config.telegramBotUsername.toLowerCase()}` || addressee === "наоми" || addressee === "naomi"
    : privateChat;
  return addressed && REQUEST.test(body);
}

function parseRow(line: string): Cell[] | null {
  const row: Cell[] = [];
  let pos = 0;
  for (;;) {
    const quoted = line[pos] === '"';
    let value: string;
    if (quoted) {
      const field = /^"((?:""|[^"])*)"(?=;|$)/u.exec(line.slice(pos));
      if (!field) return null;
      value = field[1]!.replaceAll('""', '"');
      pos += field[0].length;
    } else {
      const separator = line.indexOf(";", pos);
      const end = separator === -1 ? line.length : separator;
      value = line.slice(pos, end);
      if (value.includes('"')) return null;
      pos = end;
    }
    if (value.length > 300 || row.length >= MAX_COLUMNS) return null;
    const numeric = !quoted && /^-?(?:0|[1-9]\d*)(?:[,.]\d+)?$/u.test(value) && value.replace(/\D/g, "").length <= 15;
    row.push(numeric ? Number(value.replace(",", ".")) : value);
    if (pos === line.length) return row;
    pos += 1;
  }
}

function parseWorkbook(brief: string): WorkbookData | null {
  const titlePrefix = /^с\s+названием\s+/iu.exec(brief);
  const title = titlePrefix && takeQuoted(brief.slice(titlePrefix[0].length));
  if (titlePrefix && (!title || !/^и\s+/iu.test(title.rest))) return null;
  const name = title?.content ?? "Данные";
  if (!name.trim() || name.length > 31 || /[\n\t\\/*?:[\]]/u.test(name) ||
      name.startsWith("'") || name.endsWith("'") || name.toLowerCase() === "history") return null;
  const rest = title ? title.rest.replace(/^и\s+/iu, "") : brief;
  const prefix = /^(?:с\s+)?данными\s+/iu.exec(rest);
  const data = prefix && takeQuoted(rest.slice(prefix[0].length));
  if (!data || !/^[.!?]?$/u.test(data.rest)) return null;
  const lines = data.content.replace(/^\n|\n$/g, "").split("\n");
  if (lines.length < 2 || lines.length > MAX_ROWS) return null;
  const rows: Cell[][] = [];
  for (const line of lines) {
    const row = parseRow(line);
    if (!row || (rows[0] && rows[0].length !== row.length)) return null;
    rows.push(row);
  }
  if (!rows[0]?.every(cell => String(cell).trim())) return null;
  return { name, rows };
}

function xmlText(text: string): string {
  // Escape literal OOXML token spellings as well as XML syntax.
  return text.replace(/_x[0-9a-f]{4}_/gi, match => "_x005F_" + match.slice(1))
    .replace(/[&<>"']/g, value => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[value]!);
}

function relations(entries: Array<[string, string]>): string {
  return `<Relationships xmlns="${PACKAGE}">${entries.map(([type, target], index) =>
    `<Relationship Id="rId${index + 1}" Type="${OFFICE}/${type}" Target="${target}"/>`).join("")}</Relationships>`;
}

export function buildExcelDocument(data: WorkbookData): ArrayBuffer {
  const cols = data.rows[0]!.map((_, index) => {
    const width = Math.min(44, Math.max(12, ...data.rows.map(row => String(row[index]).length + 3)));
    return `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`;
  }).join("");
  const cells = data.rows.map((row, index) => {
    const n = index + 1;
    const values = row.map((value, column) => {
      const ref = String.fromCharCode(65 + column) + n;
      const style = n === 1 ? ' s="1"' : "";
      return typeof value === "number"
        ? `<c r="${ref}"${style}><v>${value}</v></c>`
        : `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${xmlText(value)}</t></is></c>`;
    }).join("");
    return `<row r="${n}">${values}</row>`;
  }).join("");
  const last = String.fromCharCode(64 + data.rows[0]!.length) + data.rows.length;
  const sheet = `<worksheet xmlns="${SHEET}"><dimension ref="A1:${last}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="16"/><cols>${cols}</cols><sheetData>${cells}</sheetData><autoFilter ref="A1:${last}"/></worksheet>`;
  const styles = `<styleSheet xmlns="${SHEET}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF234461"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  const types = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${contentType}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${contentType}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${contentType}.styles+xml"/></Types>`;
  const xml = '<?xml version="1.0" encoding="UTF-8"?>';
  const entries = {
    "[Content_Types].xml": types,
    "_rels/.rels": relations([["officeDocument", "xl/workbook.xml"]]),
    "xl/workbook.xml": `<workbook xmlns="${SHEET}" xmlns:r="${OFFICE}"><bookViews><workbookView activeTab="0"/></bookViews><sheets><sheet name="${xmlText(data.name)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relations([["worksheet", "worksheets/sheet1.xml"], ["styles", "styles.xml"]]),
    "xl/styles.xml": styles,
    "xl/worksheets/sheet1.xml": sheet,
  };
  const files = Object.fromEntries(Object.entries(entries).map(([path, document]) => [path, strToU8(xml + document)]));
  return Uint8Array.from(zipSync(files, { level: 3 })).buffer;
}

export function answerExcelDocument(deps: AppDeps, wake: WakeEvent): ExcelExchange {
  const { config } = deps;
  if (!excelDocumentRequest(config, wake.message.text, wake.chat.type === "private") ||
      !workspaceOwner(config, wake.from?.id) || !workspaceChat(config, wake.chat.type, wake.chat.id, wake.from?.id) ||
      wake.from?.is_bot || wake.edited || wake.batch || wake.message.forward_origin ||
      wake.message.files.length || !(Date.parse(wake.reply.expires_at) > deps.now())) {
    return { reply: "Таблицу Excel могу подготовить по отдельной просьбе владельца.", request: "", summary: "" };
  }
  const request = "Подготовить таблицу Excel.";
  const text = workspaceAddress(wake.message.text).body.replace(REQUEST, "").trim();
  const data = text.length <= 2500 ? parseWorkbook(text) : null;
  if (!data) return {
    reply: "Пришли данные в кавычках «…». Раздели колонки точкой с запятой, а строки переносом. Начни с заголовков.",
    request, summary: "Уточнила данные для таблицы Excel.",
  };
  try {
    const file = buildExcelDocument(data);
    return { reply: "Подготовила таблицу Excel.", request, summary: "Подготовила и отправила таблицу Excel.", file };
  } catch {
    deps.log({ event: "naomi_excel_document_failed" });
    return { reply: "Не удалось собрать таблицу Excel. Попробуй позже.", request, summary: "Сборка таблицы завершилась ошибкой." };
  }
}
