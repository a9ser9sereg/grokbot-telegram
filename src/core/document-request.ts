import { workspaceAddress } from "./workspace-language.js";

export const EXCEL_CELLS_HEADER = "Ячейки Excel из вложения";

export const EXCEL_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const EXCEL_CELL_REQUEST = /^(?:пожалуйста,?\s+)?(?:открой\s+(?:именно\s+)?(?:вложенн(?:ую\s+книгу|ый\s+файл)\s+)?(?:excel|xlsx)[.!]\s+)?(?:(?:какие\s+)?значени[ея]\s+(?:в\s+)?ячейк(?:е|ах)|(?:покажи|прочитай|назови|скажи)\s+(?:значени[ея]\s+(?:в\s+)?)?(?:ячейк(?:у|и|е|ах)|ячеек))(?=$|[\s:?!.,])/iu;

export function excelCellIntent(text: string): string | null {
  const { body } = workspaceAddress(text);
  const value = body.trim();
  const intent = EXCEL_CELL_REQUEST.exec(value);
  return intent ? value.slice(intent[0].length) : null;
}

export function isExcelWorkbook(name: string | null | undefined, mime: string | null | undefined): boolean {
  return /\.xlsx$/iu.test(name ?? "") || mime === EXCEL_MIME;
}

export const WORD_REQUEST = /^(?:пожалуйста,?\s+)?(?:создай|сделай|подготовь|собери|оформи)\s+(?:word[ -](?:документ|файл)|(?:документ|файл)\s+(?:word|docx)|docx)(?=$|[\s,:.?!])/iu;
export const EXCEL_REQUEST = /^(?:пожалуйста,?\s+)?(?:создай|сделай|подготовь|собери|оформи)\s+(?:excel[ -](?:таблицу|файл)|(?:таблицу|файл)\s+(?:excel|xlsx)|xlsx)(?=$|[\s,:.?!])/iu;
export const POWERPOINT_REQUEST = /^(?:пожалуйста,?\s+)?(?:(?:можешь|могла\s+бы)\s+(?:создать|сделать|подготовить|собрать|оформить)|создай|сделай|подготовь|собери|оформи)\s+(?:мне\s+)?(?:презентацию(?:\s+(?:в\s+)?(?:powerpoint|\.?pptx))?|(?:powerpoint|\.?pptx)[ -](?:презентацию|файл)|файл\s+(?:powerpoint|\.?pptx)|\.?pptx)(?=$|[\s,:.?!])/iu;
export function documentRequestLabel(text: string, allowUnaddressedPowerPoint = false): string | null {
  const { body, addressee } = workspaceAddress(text);
  if ((!addressee || ["наоми", "naomi", "@naomichatgpt_bot"].includes(addressee)) &&
      excelCellIntent(text) !== null) return "Запрос значений ячеек Excel";
  if (EXCEL_REQUEST.test(body)) return "Запрос на таблицу Excel";
  if ((addressee ? ["наоми", "naomi", "@naomichatgpt_bot"].includes(addressee) : allowUnaddressedPowerPoint) && POWERPOINT_REQUEST.test(body)) return "Запрос на презентацию PowerPoint";
  if (WORD_REQUEST.test(body)) return "Запрос на документ Word";
  return null;
}

export function takeQuoted(input: string): { content: string; rest: string } | null {
  const open = input[0];
  if (open !== "«" && open !== '"') return null;
  const close = open === "«" ? "»" : open;
  let depth = 1;
  for (let i = 1; i < input.length; i += 1) {
    if (open !== close && input[i] === open) depth += 1;
    if (input[i] === close && --depth === 0) return { content: input.slice(1, i), rest: input.slice(i + 1).trim() };
  }
  return null;
}

export function validDocumentXmlText(text: string): boolean {
  // eslint-disable-next-line no-control-regex -- XML 1.0 permits only TAB, LF and CR below space.
  return !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF\uD800-\uDFFF]/u.test(text);
}
