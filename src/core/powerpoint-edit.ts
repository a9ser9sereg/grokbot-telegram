import { zipSync, type Zippable } from "fflate";
import { isReplyToBot, messageText } from "./address.js";
import type { Config } from "./config.js";
import { hasPowerPointEditSource, isPowerPointFile, powerpointEditIntent, POWERPOINT_EDIT_REQUEST, takeQuoted, validDocumentXmlText } from "./document-request.js";
import { attr, children, OFFICE, openArchive, PACKAGE, parseXml, relation, relationPath, targetPart, type Xml } from "./ooxml.js";
import type { TelegramMessage, WakeEvent } from "./types.js";
import { workspaceChat, workspaceOwner } from "./workspace.js";
import { workspaceAddress } from "./workspace-language.js";

export const POWERPOINT_EDIT_COMMAND = "naomi:edit:powerpoint";
export const POWERPOINT_EDIT_LIMIT = 4 * 1024 * 1024;
const EXPANDED_LIMIT = 16 * 1024 * 1024;
const XML_LIMIT = 2 * 1024 * 1024;
const PRESENTATION = ["http://schemas.openxmlformats.org/presentationml/2006/main", "http://purl.oclc.org/ooxml/presentationml/main"];
const DRAWING = ["http://schemas.openxmlformats.org/drawingml/2006/main", "http://purl.oclc.org/ooxml/drawingml/main"];
const CONTENT_TYPES = ["http://schemas.openxmlformats.org/package/2006/content-types"];

type Edit = { before: string; after: string; slide?: number };
type PartEdit = { path: string; bytes: Uint8Array };
type Match = { run: Xml; offset: number };

export function powerpointEditCommand(config: Config, message: TelegramMessage): boolean {
  if (!config.openaiModel || !config.openaiPowerPointEdit) return false;
  const { addressee, body } = workspaceAddress(messageText(message));
  const addressed = addressee ? ["наоми", "naomi", "@" + config.telegramBotUsername.toLowerCase()].includes(addressee)
    : message.chat.type === "private" || isReplyToBot(message, config);
  return addressed && powerpointEditIntent(body, hasPowerPointEditSource(message));
}

function editText(text: string): Edit | null {
  const { body } = workspaceAddress(text);
  const action = POWERPOINT_EDIT_REQUEST.exec(body);
  if (!action || body.length > 1400) return null;
  const before = takeQuoted(body.slice(action[0].length));
  const after = before && /^на\s+/iu.test(before.rest) ? takeQuoted(before.rest.replace(/^на\s+/iu, "")) : null;
  if (!before || !after || before.content === after.content ||
      !/^(?:,?\s*и\s+(?:пришли|верни|отправь)\s+(?:мне\s+)?(?:изменённую\s+|измененную\s+|обновлённую\s+|обновленную\s+)?копию)?[.!?]?$/iu.test(after.rest) ||
      ![before.content, after.content].every(value => value.trim() === value && value.length > 0 &&
        value.length <= 500 && !/[\r\n\t]/u.test(value) && validDocumentXmlText(value))) return null;
  return { before: before.content, after: after.content, slide: action.groups?.slide ? Number(action.groups.slide) : undefined };
}

export function powerpointEditRequest(config: Config, wake: WakeEvent) {
  if (!config.openaiPowerPointEdit || wake.command !== POWERPOINT_EDIT_COMMAND || wake.edited || wake.batch ||
      wake.from?.is_bot || wake.message.forward_origin ||
      !workspaceOwner(config, wake.from?.id) || !workspaceChat(config, wake.chat.type, wake.chat.id, wake.from?.id)) return null;
  const { files, reply_to: parent } = wake.message;
  const candidates = parent ? parent.files ?? [] : files;
  const file = !wake.message.media_group_id && candidates.length === 1 &&
    (!parent || files.length === 0) ? candidates[0] : undefined;
  const presentation = file?.kind === "document" && isPowerPointFile(file.file_name, file.mime_type);
  return { file: presentation ? file : undefined, edit: editText(wake.message.text) };
}

function invalid(): never {
  throw new TypeError("Unsupported or ambiguous presentation edit");
}

function slides(read: (path: string) => Uint8Array): string[] {
  const packageRels = parseXml(read("_rels/.rels"), "Relationships", PACKAGE);
  const document = relation(packageRels, "officeDocument");
  if (!document) return invalid();
  const part = targetPart("", document);
  const contentTypes = parseXml(read("[Content_Types].xml"), "Types", CONTENT_TYPES);
  const declared = children(contentTypes, "Override");
  const partTypes = new Map(declared.map(item => [attr(item, "PartName"), attr(item, "ContentType")]));
  if (partTypes.size !== declared.length ||
      [...declared, ...children(contentTypes, "Default")].some(item =>
        /digital-signature|macroenabled|vbaproject/iu.test(attr(item, "ContentType") ?? "")) ||
      partTypes.get("/" + part) !== "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml") return invalid();
  const root = parseXml(read(part), "presentation", PRESENTATION);
  const list = children(root, "sldIdLst");
  if (list.length !== 1) return invalid();
  const rels = parseXml(read(relationPath(part)), "Relationships", PACKAGE);
  const slideParts = children(list[0]!, "sldId").map(slide => {
    const id = Object.values(slide.tag.attributes).find(item => item.local === "id" && OFFICE.includes(item.uri))?.value;
    const entry = id && relation(rels, "slide", id);
    if (!entry) return invalid();
    const path = targetPart(part, entry);
    if (partTypes.get("/" + path) !== "application/vnd.openxmlformats-officedocument.presentationml.slide+xml") return invalid();
    return path;
  });
  if (slideParts.length === 0 || slideParts.length > 200 || new Set(slideParts).size !== slideParts.length) return invalid();
  return slideParts;
}

function paragraphs(node: Xml): Xml[] {
  if (DRAWING.includes(node.tag.uri) && node.tag.local === "p") return [node];
  return node.children.flatMap(paragraphs);
}

function findMatch(paragraph: Xml, before: string): Match | null {
  const segments = paragraph.children.filter(node => node.tag.uri === paragraph.tag.uri).flatMap(node => {
    if (node.tag.local === "br") return [{ text: "\n", run: undefined }];
    if (node.tag.local !== "r" && node.tag.local !== "fld") return [];
    return children(node, "t").map(text => ({ text: text.text, run: node.tag.local === "r" ? text : undefined }));
  });
  const text = segments.map(segment => segment.text).join("");
  const start = text.indexOf(before);
  if (start < 0) return null;
  if (text.indexOf(before, start + 1) >= 0) return invalid();
  let offset = start;
  for (const segment of segments) {
    if (offset < segment.text.length) {
      if (!segment.run || offset + before.length > segment.text.length) return invalid();
      return { run: segment.run, offset };
    }
    offset -= segment.text.length;
  }
  return invalid();
}

// Map decoded offsets back to the source XML so entity spellings and other
// text in the same run are preserved byte for byte.
function xmlOffset(raw: string, offset: number): number {
  let extra = 0;
  for (const token of raw.matchAll(/&[^;]+;|\r\n?/gu)) {
    const start = token.index - extra;
    if (start >= offset) break;
    const entity = token[0];
    const point = entity.startsWith("&#x") ? parseInt(entity.slice(3, -1), 16)
      : entity.startsWith("&#") ? parseInt(entity.slice(2, -1), 10) : 0;
    const width = point > 0xffff ? 2 : 1;
    if (offset < start + width) return invalid();
    extra += entity.length - width;
  }
  return offset + extra;
}

function editSlide(path: string, bytes: Uint8Array, edit: Edit): PartEdit | null {
  const root = parseXml(bytes, "sld", PRESENTATION);
  let match: Match | null = null;
  for (const paragraph of paragraphs(root)) {
    const candidate = findMatch(paragraph, edit.before);
    if (!candidate) continue;
    if (match) return invalid();
    match = candidate;
  }
  if (!match) return null;
  const { run, offset } = match;
  const xml = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const end = xml.lastIndexOf("</", run.end - 1);
  const raw = xml.slice(run.start, end);
  if (end < run.start || raw.includes("<")) return invalid();
  const before = run.start + xmlOffset(raw, offset);
  const after = run.start + xmlOffset(raw, offset + edit.before.length);
  const escaped = edit.after.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const updated = new TextEncoder().encode(xml.slice(0, before) + escaped + xml.slice(after));
  parseXml(updated, "sld", PRESENTATION);
  return { path, bytes: updated };
}

export function editPowerPoint(bytes: Uint8Array, edit: Edit): ArrayBuffer | null {
  try {
    const archive = openArchive(bytes, POWERPOINT_EDIT_LIMIT, EXPANDED_LIMIT);
    if (archive.paths.some(path => path === "__proto__" || path.startsWith("/") || path.includes("\\") || path.includes("\0") ||
        path.split("/").some(segment => segment === ".." || segment === ".") ||
        /(?:^|\/)_xmlsignatures\/|(?:^|\/)vbaproject\.bin$/iu.test(path))) return null;
    const contents: Zippable = Object.create(null);
    let match: PartEdit | null = null;
    const readXml = (path: string) => contents[path] = archive.read(path, XML_LIMIT);
    const ordered = slides(readXml);
    const selected = edit.slide === undefined ? ordered : ordered.slice(edit.slide - 1, edit.slide);
    for (const path of selected) {
      const candidate = editSlide(path, readXml(path), edit);
      if (!candidate) continue;
      if (match) return null;
      match = candidate;
    }
    if (!match) return null;
    for (const path of archive.paths) {
      if (!Object.hasOwn(contents, path)) contents[path] = archive.read(path, EXPANDED_LIMIT);
    }
    contents[match.path] = match.bytes;
    const result = zipSync(contents, { level: 3 });
    return result.length <= POWERPOINT_EDIT_LIMIT ? Uint8Array.from(result).buffer : null;
  } catch {
    return null;
  }
}
