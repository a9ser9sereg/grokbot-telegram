import { strToU8, zipSync } from "fflate";
import { validDocumentXmlText } from "./document-request.js";

export type Slide = { title: string; points: string[] };

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const DRAW = "http://schemas.openxmlformats.org/drawingml/2006/main";
const PRESENTATION = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NS = `xmlns:a="${DRAW}" xmlns:r="${OFFICE}" xmlns:p="${PRESENTATION}"`;
const WIDTH = 12192000;
const HEIGHT = 6858000;
const color = (value: string) => `<a:solidFill><a:srgbClr val="${value}"/></a:solidFill>`;
const colorMap = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"';
const masterColor = "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>";
const rect = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>';

function relations(entries: [string, string][]): string {
  return '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    entries.map(([type, target], index) =>
      `<Relationship Id="rId${index + 1}" Type="${OFFICE}/${type}" Target="${target}"/>`).join("") + "</Relationships>";
}

function escapeText(text: string): string {
  if (!validDocumentXmlText(text)) throw new TypeError("Invalid XML character");
  return text.trim().replace(/_x[0-9a-f]{4}_/gi, token => "_x005F_" + token.slice(1))
    .replace(/[&<>]/g, value => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[value]!);
}

function position(x: number, y: number, w: number, h: number): string {
  const emu = (inch: number) => Math.round(inch * 914400);
  return `<a:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></a:xfrm>`;
}

function textBox(id: number, text: string, top: number, title: boolean): string {
  const name = title ? "Slide title" : "Slide point";
  const paragraph = title ? '<a:pPr><a:buNone/></a:pPr>'
    : '<a:pPr marL="266700" indent="-266700"><a:buChar char="•"/></a:pPr>';
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr>${position(0.85, top, 11.6, title ? 1.56 : 0.95)}${rect}<a:noFill/></p:spPr>` +
    '<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0"><a:normAutofit/></a:bodyPr><a:lstStyle/>' +
    `<a:p>${paragraph}<a:r><a:rPr sz="${title ? 3600 : 2200}" b="${title ? 1 : 0}">${color(title ? "142D49" : "21384F")}` +
    `<a:latin typeface="Arial"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/></a:rPr><a:t>${escapeText(text)}</a:t></a:r></a:p></p:txBody></p:sp>`;
}

function slideTree(shapes = "", background = ""): string {
  return `<p:cSld>${background}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes}</p:spTree></p:cSld>`;
}

function slideXml({ title, points }: Slide): string {
  const accent = '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Accent"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    `<p:spPr>${position(0.85, 0.76, 0.7, 0.08)}${rect}${color("1D63B7")}<a:ln><a:noFill/></a:ln></p:spPr></p:sp>`;
  const shapes = accent + textBox(3, title, 1.05, true) +
    points.map((point, i) => textBox(i + 4, point, 2.83 + i, false)).join("");
  const background = `<p:bg><p:bgPr>${color("F6F8FC")}<a:effectLst/></p:bgPr></p:bg>`;
  return `<p:sld ${NS}>${slideTree(shapes, background)}${masterColor}</p:sld>`;
}

function themeXml(): string {
  const palette = { dk1: "142D49", lt1: "FFFFFF", dk2: "21384F", lt2: "F6F8FC", accent1: "1D63B7",
    accent2: "535E89", accent3: "286251", accent4: "956049", accent5: "53476F", accent6: "62666B",
    hlink: "1D63B7", folHlink: "53476F" };
  const colors = Object.entries(palette).map(([name, value]) =>
    `<a:${name}><a:srgbClr val="${value}"/></a:${name}>`).join("");
  const font = '<a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/>';
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  return `<a:theme xmlns:a="${DRAW}" name="Naomi"><a:themeElements><a:clrScheme name="Naomi">${colors}</a:clrScheme>` +
    `<a:fontScheme name="Arial"><a:majorFont>${font}</a:majorFont><a:minorFont>${font}</a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="Naomi"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>` +
    [9525, 19050, 28575].map(width => `<a:ln w="${width}">${fill}</a:ln>`).join("") +
    `</a:lnStyleLst><a:effectStyleLst>${"<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3)}</a:effectStyleLst>` +
    `<a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
}

export function buildPowerPoint(slides: Slide[]): ArrayBuffer {
  const paths = slides.map((_, index) => `slides/slide${index + 1}.xml`);
  const ids = paths.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${3 + index}"/>`).join("");
  const parts: [string, string][] = [
    ["presentation.xml", "presentationml.presentation.main"],
    ["presProps.xml", "presentationml.presProps"],
    ["slideMasters/master.xml", "presentationml.slideMaster"],
    ["slideLayouts/blank.xml", "presentationml.slideLayout"],
    ["theme/theme.xml", "theme"],
    ...paths.map((path): [string, string] => [path, "presentationml.slide"]),
  ];
  const types = parts.map(([path, type]) =>
    `<Override PartName="/ppt/${path}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join("");
  const files: Record<string, string> = {
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' + types + "</Types>",
    "_rels/.rels": relations([["officeDocument", "ppt/presentation.xml"]]),
    "ppt/presentation.xml": `<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
      `<p:sldIdLst>${ids}</p:sldIdLst><p:sldSz cx="${WIDTH}" cy="${HEIGHT}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": relations([["slideMaster", "slideMasters/master.xml"],
      ["presProps", "presProps.xml"], ...paths.map((path): [string, string] => ["slide", path])]),
    "ppt/presProps.xml": `<p:presentationPr ${NS}/>`,
    "ppt/slideMasters/master.xml": `<p:sldMaster ${NS}>${slideTree()}<p:clrMap ${colorMap}/>` +
      '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>',
    "ppt/slideMasters/_rels/master.xml.rels": relations([["slideLayout", "../slideLayouts/blank.xml"], ["theme", "../theme/theme.xml"]]),
    "ppt/slideLayouts/blank.xml": `<p:sldLayout ${NS} type="blank" preserve="1">${slideTree()}${masterColor}</p:sldLayout>`,
    "ppt/slideLayouts/_rels/blank.xml.rels": relations([["slideMaster", "../slideMasters/master.xml"]]),
    "ppt/theme/theme.xml": themeXml(),
  };
  slides.forEach((slide, index) => {
    files[`ppt/${paths[index]}`] = slideXml(slide);
    files[`ppt/slides/_rels/slide${index + 1}.xml.rels`] = relations([["slideLayout", "../slideLayouts/blank.xml"]]);
  });
  const archive = Object.fromEntries(Object.entries(files).map(([path, xml]) => [path, strToU8(XML + xml)]));
  return Uint8Array.from(zipSync(archive, { level: 3 })).buffer;
}
