import { signFileLink } from "./crypto.js";
import { cleanLabel } from "./text.js";
import { joinUrl } from "./text.js";
import type { TelegramMessage, WakeFile } from "./types.js";

const FILE_ID = /^[A-Za-z0-9_-]{1,256}$/;
const MAX_FILES = 8;
const FILE_KINDS = ["photo", "document", "video", "audio", "voice", "animation", "video_note", "sticker"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export interface FileRef {
  kind: FileKind;
  file_id: string;
  size: number | null;
  file_name: string | null;
  mime_type: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
}

export function isFileId(value: unknown): value is string {
  return typeof value === "string" && FILE_ID.test(value);
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function str(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = cleanLabel(value, max);
  return cleaned ? cleaned : null;
}

function refOf(kind: FileKind, raw: unknown): FileRef | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (!isFileId(record.file_id)) return null;
  return {
    kind,
    file_id: record.file_id,
    size: num(record.file_size),
    file_name: str(record.file_name, 128),
    mime_type: str(record.mime_type, 100),
    width: num(record.width),
    height: num(record.height),
    duration: num(record.duration),
  };
}

/**
 * The largest photo size the bridge may download. Telegram sends several
 * resolutions of one photo; a size over the cap is skipped for a smaller one.
 */
function bestPhoto(raw: unknown, maxBytes: number): FileRef | null {
  if (!Array.isArray(raw)) return null;
  const sizes = raw
    .map((item) => refOf("photo", item))
    .filter((item): item is FileRef => item !== null);
  if (sizes.length === 0) return null;
  const area = (item: FileRef) => (item.width ?? 0) * (item.height ?? 0);
  sizes.sort((a, b) => area(a) - area(b));
  const fitting = sizes.filter((item) => item.size === null || item.size <= maxBytes);
  return fitting.at(-1) ?? sizes[0] ?? null;
}

/** Files attached to one message, at most one per kind. Telegram's own metadata, cleaned. */
export function extractFiles(message: TelegramMessage, maxBytes: number): FileRef[] {
  const out: FileRef[] = [];
  const photo = bestPhoto(message.photo, maxBytes);
  if (photo) out.push(photo);
  for (const kind of FILE_KINDS) {
    if (kind === "photo") continue;
    const ref = refOf(kind, (message as unknown as Record<string, unknown>)[kind]);
    if (ref) out.push(ref);
  }
  return out.slice(0, MAX_FILES);
}

/**
 * Stand-in text for a message that carries a file and no words, so the shared
 * transcript and the focus logic still see that the owner spoke.
 */
export function filePlaceholder(message: TelegramMessage): string {
  const refs = extractFiles(message, Number.MAX_SAFE_INTEGER);
  if (refs.length === 0) return "";
  return refs.map((ref) => (ref.file_name ? `[${ref.kind}: ${ref.file_name}]` : `[${ref.kind}]`)).join(" ");
}

/** What the routine sees for each file: metadata, plus a signed link when the file is small enough. */
export async function wakeFiles(options: {
  message: TelegramMessage;
  maxBytes: number;
  secret: string;
  base: string;
  prefix: string;
  chatId: string;
  wakeId: string;
}): Promise<WakeFile[]> {
  const refs = extractFiles(options.message, options.maxBytes);
  const out: WakeFile[] = [];
  for (const ref of refs) {
    const tooLarge = ref.size !== null && ref.size > options.maxBytes;
    let downloadUrl: string | null = null;
    if (!tooLarge) {
      const sig = await signFileLink(options.secret, options.chatId, options.wakeId, ref.file_id);
      downloadUrl = `${joinUrl(options.base, options.prefix, "/file")}?id=${encodeURIComponent(ref.file_id)}&sig=${sig}`;
    }
    out.push({
      kind: ref.kind,
      file_name: ref.file_name,
      mime_type: ref.mime_type,
      size: ref.size,
      width: ref.width,
      height: ref.height,
      duration: ref.duration,
      download_url: downloadUrl,
      skipped: tooLarge ? "too_large" : null,
    });
  }
  return out;
}

/** Sign already-extracted file refs for this wake. Used for recent_media. */
export async function wakeFilesFromRefs(
  refs: FileRef[],
  options: Omit<Parameters<typeof wakeFiles>[0], "message">,
): Promise<WakeFile[]> {
  const out: WakeFile[] = [];
  for (const ref of refs) {
    const tooLarge = ref.size !== null && ref.size > options.maxBytes;
    let downloadUrl: string | null = null;
    if (!tooLarge) {
      const sig = await signFileLink(options.secret, options.chatId, options.wakeId, ref.file_id);
      downloadUrl = `${joinUrl(options.base, options.prefix, "/file")}?id=${encodeURIComponent(ref.file_id)}&sig=${sig}`;
    }
    out.push({
      kind: ref.kind,
      file_name: ref.file_name,
      mime_type: ref.mime_type,
      size: ref.size,
      width: ref.width,
      height: ref.height,
      duration: ref.duration,
      download_url: downloadUrl,
      skipped: tooLarge ? "too_large" : null,
    });
  }
  return out;
}

/** Keep Telegram file metadata on a transcript line (no signed URL). */
export function storedFiles(message: TelegramMessage, maxBytes: number): FileRef[] {
  return extractFiles(message, maxBytes);
}

export function storedMediaGroupId(message: TelegramMessage): string | undefined {
  const value = message.media_group_id;
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : undefined;
}
