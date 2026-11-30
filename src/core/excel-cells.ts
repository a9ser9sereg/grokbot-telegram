import { excelCellIntent, isExcelWorkbook } from "./document-request.js";
import { attr, children, OFFICE, openArchive, PACKAGE, parseXml, relation, relationPath, targetPart, type Xml } from "./ooxml.js";
import type { Config } from "./config.js";
import type { WakeEvent, WakeFile } from "./types.js";
import { workspaceAddress } from "./workspace-language.js";
import { workspaceChat, workspaceOwner } from "./workspace.js";

export const EXCEL_CELLS_COMMAND = "naomi:cells:excel";
export const EXCEL_CELL_FILE_LIMIT = 4 * 1024 * 1024;
const MAX_XML_BYTES = 4 * 1024 * 1024;
const MAX_CELLS = 10;
const SHEET = ["http://schemas.openxmlformats.org/spreadsheetml/2006/main", "http://purl.oclc.org/ooxml/spreadsheetml/main"];
const CELL = /^(\$?[a-z]{1,3})\$?([1-9]\d{0,6})$/iu;
const PARAMETERS = /^\s+([^\r\n«»"!?]+?)(?:\s+(?:на\s+листе|листа)\s+(?:«([^»\r\n]{1,31})»|"([^"\r\n]{1,31})"))?\s*[.?!]?$/iu;

type Coordinates = { addresses: string[]; sheet?: string };
type Query = { file?: WakeFile; coordinates: Coordinates | null };
type CellValue = { address: string; value: string; cached?: boolean };

export function excelCellsCommand(config: Config, text: string, privateChat: boolean, repliesToNaomi: boolean): boolean {
  if (!config.openaiModel || !config.openaiExcelDocument || excelCellIntent(text) === null) return false;
  const { addressee } = workspaceAddress(text);
  return addressee ? ["наоми", "naomi", "@" + config.telegramBotUsername.toLowerCase()].includes(addressee)
    : privateChat || repliesToNaomi;
}

export function excelCellsRequest(config: Config, wake: WakeEvent): Query | null {
  if (!config.openaiExcelDocument || wake.command !== EXCEL_CELLS_COMMAND || wake.message.forward_origin ||
      !workspaceOwner(config, wake.from?.id) || !workspaceChat(config, wake.chat.type, wake.chat.id, wake.from?.id)) return null;
  const parameters = excelCellIntent(wake.message.text);
  if (parameters === null) return null;
  const match = parameters.length <= 360 ? PARAMETERS.exec(parameters) : null;
  const addresses = match?.[1]?.trim().split(/\s*,\s*|\s+и\s+/iu) ?? [];
  const valid = addresses.length > 0 && addresses.length <= MAX_CELLS && addresses.every(address => CELL.test(address));
  const fileIsWorkbook = (file: WakeFile) => file.kind === "document" &&
    isExcelWorkbook(file.file_name, file.mime_type);
  const direct = wake.message.files.filter(fileIsWorkbook);
  const quoted = (wake.message.reply_to?.files ?? []).filter(fileIsWorkbook);
  // A reply is an explicit selection. Never take a workbook from ambient history.
  const selected = wake.message.reply_to ? quoted : direct;
  const file = selected.length === 1 && (!wake.message.reply_to || direct.length === 0) ? selected[0] : undefined;
  return { file, coordinates: valid && match
    ? { addresses: [...new Set(addresses.map(address => address.toUpperCase().replaceAll("$", "")))], sheet: match[2] ?? match[3] }
    : null };
}

function invalid(): never {
  throw new TypeError("Unsupported workbook");
}

function sheetId(sheet: Xml): string | undefined {
  return Object.values(sheet.tag.attributes).find(a => a.local === "id" && OFFICE.includes(a.uri))?.value;
}

function stringValue(node: Xml): string {
  return node.children.flatMap(child => {
    if (child.tag.uri !== node.tag.uri) return [];
    if (child.tag.local === "t") return [child.text];
    return child.tag.local === "r" ? children(child, "t").map(text => text.text) : [];
  }).map(text => text.replace(/_x([\da-f]{4})_/giu, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))).join("");
}

export function displayString(value: string): string {
  if (value.length > 240) return "текст длиннее 240 символов";
  const escaped = JSON.stringify(value)
    .replace(/[\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/gu, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
  return escaped.length <= 240 ? escaped : "текст слишком длинный для ответа";
}

function columnNumber(letters: string): number {
  return [...letters].reduce((col, c) => col * 26 + c.charCodeAt(0) - 64, 0);
}

function columnLetters(column: number): string {
  let letters = "";
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + (n - 1) % 26) + letters;
  }
  return letters;
}

export function readExcelCells(bytes: Uint8Array, query: Coordinates): { sheet: string; cells: CellValue[] } | null {
  try {
    const archive = openArchive(bytes, EXCEL_CELL_FILE_LIMIT, 8 * 1024 * 1024);
    const read = (path: string, root: string, ns: string[]) => parseXml(archive.read(path, MAX_XML_BYTES), root, ns);
    const rootRel = relation(read("_rels/.rels", "Relationships", PACKAGE), "officeDocument");
    if (!rootRel) return invalid();
    const workbookPath = targetPart("", rootRel);
    const workbook = read(workbookPath, "workbook", SHEET);
    const rels = read(relationPath(workbookPath), "Relationships", PACKAGE);
    const sheets = children(workbook, "sheets").flatMap(node => children(node, "sheet"));
    const worksheetIds = new Set(children(rels, "Relationship").filter(node =>
      OFFICE.some(prefix => attr(node, "Type") === prefix + "/worksheet")).map(node => attr(node, "Id")));
    const selected = sheets.find(sheet => {
      if (query.sheet !== undefined) return attr(sheet, "name")?.toLowerCase() === query.sheet.toLowerCase();
      const relationId = sheetId(sheet);
      return (attr(sheet, "state") ?? "visible") === "visible" && Boolean(relationId && worksheetIds.has(relationId));
    });
    const name = selected && attr(selected, "name");
    const id = selected && sheetId(selected);
    const sheetRel = id && relation(rels, "worksheet", id);
    if (!name || !sheetRel) return invalid();
    const worksheet = read(targetPart(workbookPath, sheetRel), "worksheet", SHEET);
    const data = children(worksheet, "sheetData");
    if (data.length !== 1) return invalid();
    const requested = new Set(query.addresses);
    const byRef = new Map<string, Xml>();
    let rowNumber = 0;
    for (const row of children(data[0]!, "row")) {
      const rowCells = children(row, "c");
      const firstCellRef = rowCells.find(cell => attr(cell, "r") !== undefined);
      const firstRef = firstCellRef && CELL.exec(attr(firstCellRef, "r")!);
      const rowRef = attr(row, "r") ?? firstRef?.[2];
      const next = rowRef === undefined ? rowNumber + 1 : Number(rowRef);
      if (!Number.isInteger(next) || next <= rowNumber || next > 1_048_576) return invalid();
      rowNumber = next;
      let column = 0;
      for (const cell of rowCells) {
        const ref = attr(cell, "r")?.toUpperCase();
        const explicit = ref === undefined ? null : CELL.exec(ref);
        if (ref !== undefined && (!explicit || Number(explicit[2]) !== rowNumber)) return invalid();
        const nextColumn = explicit ? columnNumber(explicit[1]!) : column + 1;
        if (nextColumn <= column || nextColumn > 16_384) return invalid();
        column = nextColumn;
        const address = ref ?? columnLetters(column) + rowNumber;
        if (requested.has(address)) byRef.set(address, cell);
      }
    }
    let strings: Xml[] | undefined;
    const cells = query.addresses.map((address): CellValue => {
      const coordinate = CELL.exec(address);
      if (!coordinate || Number(coordinate[2]) > 1_048_576 ||
          columnNumber(coordinate[1]!) > 16_384) {
        return { address, value: "адрес вне листа" };
      }
      const cell = byRef.get(address);
      if (!cell) return { address, value: "пусто" };
      const type = attr(cell, "t") ?? "n";
      const formula = children(cell, "f").length > 0;
      const inline = children(cell, "is")[0];
      const values = children(cell, "v");
      if (values.length > 1) return invalid();
      const raw = values[0]?.text;
      if (type === "inlineStr" && inline) return { address, value: displayString(stringValue(inline)), ...(formula ? { cached: true } : {}) };
      if (!raw && !(raw === "" && type === "str")) return { address, value: formula ? "у формулы нет сохранённого результата" : "пусто" };
      if (raw === undefined) return invalid();
      let value = raw;
      if (type === "s") {
        if (!strings) {
          const shared = relation(rels, "sharedStrings");
          if (!shared) return invalid();
          strings = children(read(targetPart(workbookPath, shared), "sst", SHEET), "si");
        }
        const entry = /^\d+$/u.test(raw) ? strings[Number(raw)] : undefined;
        if (!entry) return invalid();
        value = displayString(stringValue(entry));
      } else if (type === "str") value = displayString(raw);
      else if (type === "b") {
        if (raw !== "0" && raw !== "1") return invalid();
        value = raw === "1" ? "ИСТИНА" : "ЛОЖЬ";
      } else if (type === "n") {
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(raw)) return invalid();
        value = raw.length > 80 ? "слишком длинная числовая запись" : raw.replace(".", ",");
      } else if (type === "d" || type === "e") value = displayString(raw);
      else return invalid();
      return { address, value, cached: formula };
    });
    return { sheet: name, cells };
  } catch {
    return null;
  }
}
