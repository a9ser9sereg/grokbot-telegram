import { Inflate } from "fflate";
import { SaxesParser, type SaxesTagNS } from "saxes";

export const OFFICE = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  "http://purl.oclc.org/ooxml/officeDocument/relationships",
];
export const PACKAGE = ["http://schemas.openxmlformats.org/package/2006/relationships", "http://purl.oclc.org/ooxml/package/relationships"];
const MAX_XML_NODES = 65_000;

export type Xml = { tag: SaxesTagNS; children: Xml[]; text: string; start: number; end: number };

function invalid(): never {
  throw new TypeError("Unsupported Office package");
}

export function parseXml(bytes: Uint8Array, local: string, namespaces: string[]): Xml {
  const parser = new SaxesParser({ xmlns: true });
  const stack: Xml[] = [];
  let root: Xml | undefined;
  let count = 0;
  parser.on("doctype", invalid);
  parser.on("opentag", tag => {
    if (++count > MAX_XML_NODES || stack.length >= 32) invalid();
    const node: Xml = { tag, children: [], text: "", start: parser.position, end: parser.position };
    const parent = stack.at(-1);
    if (parent) parent.children.push(node);
    else root = node;
    stack.push(node);
  });
  const append = (chunk: string) => {
    const node = stack.at(-1);
    if (node) node.text += chunk;
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => { stack.pop()!.end = parser.position; });
  parser.write(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)).close();
  if (!root || root.tag.local !== local || !namespaces.includes(root.tag.uri)) return invalid();
  return root;
}

export function children(node: Xml, local: string): Xml[] {
  return node.children.filter(child => child.tag.local === local && child.tag.uri === node.tag.uri);
}

export function attr(node: Xml, key: string): string | undefined {
  return node.tag.attributes[key]?.value;
}

export function relationPath(part: string): string {
  const end = part.lastIndexOf("/") + 1;
  return part.slice(0, end) + "_rels/" + part.slice(end) + ".rels";
}

export function targetPart(part: string, entry: Xml): string {
  const target = attr(entry, "Target");
  if (!target || (attr(entry, "TargetMode") ?? "Internal") !== "Internal" ||
      !/^[a-z0-9_./-]+$/iu.test(target) || target.startsWith("//")) return invalid();
  const path = target.startsWith("/") ? [] : part.split("/").slice(0, -1);
  for (const item of target.replace(/^\//u, "").split("/")) {
    if (item === ".." && path.length > 0) path.pop();
    else if (item === ".." || !item) return invalid();
    else if (item !== ".") path.push(item);
  }
  return path.join("/");
}

export function relation(root: Xml, type: string, id?: string): Xml | undefined {
  const matches = children(root, "Relationship").filter(node =>
    OFFICE.some(prefix => attr(node, "Type") === prefix + "/" + type) && (id === undefined || attr(node, "Id") === id));
  if (matches.length > 1) return invalid();
  return matches[0];
}

type ZipEntry = { offset: number; size: number; compressed: number; compression: number; flags: number; name: string };

function inflatePart(data: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  let written = 0;
  const stream = new Inflate(chunk => {
    if (written + chunk.length > expected) return invalid();
    out.set(chunk, written);
    written += chunk.length;
  });
  // Feed a bounded amount of input before checking actual decompressed output.
  for (let offset = 0; offset < data.length; offset += 1024) {
    const next = Math.min(data.length, offset + 1024);
    stream.push(data.subarray(offset, next), next === data.length);
  }
  return written === expected ? out : invalid();
}

export function openArchive(bytes: Uint8Array, fileLimit: number, expandedLimit: number) {
  if (bytes.length < 22 || bytes.length > fileLimit) return invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const earliestEnd = Math.max(0, bytes.length - 65_557);
  let end = bytes.length - 22;
  while (end >= earliestEnd && !(u32(end) === 0x06054b50 && u16(end + 20) === bytes.length - end - 22)) end -= 1;
  if (end < earliestEnd) return invalid();
  const count = u16(end + 10);
  const directory = u32(end + 16);
  const limit = directory + u32(end + 12);
  if (count < 1 || count > 2048 || u32(end + 4) !== 0 || u16(end + 8) !== count ||
      (end >= 20 && u32(end - 20) === 0x07064b50) || limit > end) return invalid();

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries = new Map<string, ZipEntry>();
  let cursor = directory;
  for (let i = 0; i < count; i += 1) {
    if (cursor + 46 > limit || u32(cursor) !== 0x02014b50 || u16(cursor + 34) !== 0) return invalid();
    const nameStart = cursor + 46;
    const nameEnd = nameStart + u16(cursor + 28);
    const next = nameEnd + u16(cursor + 30) + u16(cursor + 32);
    if (nameEnd === nameStart || next > limit) return invalid();
    const name = decoder.decode(bytes.subarray(nameStart, nameEnd));
    if (entries.has(name)) return invalid();
    entries.set(name, { name, offset: u32(cursor + 42), size: u32(cursor + 24), compressed: u32(cursor + 20),
      compression: u16(cursor + 10), flags: u16(cursor + 8) });
    cursor = next;
  }
  if (cursor !== limit) return invalid();

  let remaining = expandedLimit;
  const read = (path: string, partLimit: number) => {
    const entry = entries.get(path);
    if (!entry || entry.size > partLimit || entry.size > remaining ||
        (entry.flags & 0x2041) !== 0) return invalid();
    const local = entry.offset;
    if (local + 30 > directory || u32(local) !== 0x04034b50 ||
        u16(local + 6) !== entry.flags || u16(local + 8) !== entry.compression) return invalid();
    const nameEnd = local + 30 + u16(local + 26);
    const dataStart = nameEnd + u16(local + 28);
    const dataEnd = dataStart + entry.compressed;
    if (dataEnd > directory || decoder.decode(bytes.subarray(local + 30, nameEnd)) !== entry.name) return invalid();
    const data = bytes.subarray(dataStart, dataEnd);
    const part = entry.compression === 8 && data.length ? inflatePart(data, entry.size)
      : entry.compression === 0 && data.length === entry.size ? data : invalid();
    remaining -= part.length;
    return part;
  };
  return { paths: [...entries.keys()], read };
}
