import type { Config, DriveSandboxConfig } from "./config.js";
import { bytesToBase64Url } from "./crypto.js";
import type { AppDeps } from "./deps.js";
import { takeQuoted, validDocumentXmlText } from "./document-request.js";
import { readLimitedBytes } from "./http.js";
import { cleanText } from "./text.js";
import type { WakeEvent } from "./types.js";
import { workspaceOwner } from "./workspace.js";
import { DRIVE_SANDBOX_HEADER, workspaceAddress } from "./workspace-language.js";

export const DRIVE_SANDBOX_COMMAND = "naomi:drive:sandbox";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_URL = "https://www.googleapis.com/drive/v3/files/";
const DOCS_URL = "https://docs.googleapis.com/v1/documents/";
const DOCS_MIME = "application/vnd.google-apps.document";
const SCOPES = [
  "https://www.googleapis.com/auth/drive.metadata.readonly",
  "https://www.googleapis.com/auth/documents",
].join(" ");
const MAX_TEXT = 1800;
const encoder = new TextEncoder();
const SIGNATURE_ALGORITHM = "RSASSA-PKCS1-v1_5";

type Command = { op: "read" } | { op: "edit"; before: string; after: string };
type Exchange = { reply: string; request: string; summary: string };
type FileMetadata = {
  id?: string;
  mimeType?: string;
  parents?: string[];
  trashed?: boolean;
  version?: string;
  webViewLink?: string;
  capabilities?: { canEdit?: boolean };
};
type StructuralElement = {
  sectionBreak?: object;
  paragraph?: {
    suggestedParagraphStyleChanges?: Record<string, unknown>;
    elements?: Array<{
      textRun?: {
        content?: string;
        suggestedInsertionIds?: string[];
        suggestedDeletionIds?: string[];
        suggestedTextStyleChanges?: Record<string, unknown>;
      };
    }>;
  };
};
type DocumentBody = {
  documentId?: string;
  revisionId?: string;
  tabs?: Array<{
    tabProperties?: { tabId?: string };
    childTabs?: object[];
    documentTab?: {
      suggestedDocumentStyleChanges?: Record<string, unknown>;
      suggestedNamedStylesChanges?: Record<string, unknown>;
      body?: { content?: StructuralElement[] };
      headers?: Record<string, unknown>;
      footers?: Record<string, unknown>;
      footnotes?: Record<string, unknown>;
    };
  }>;
};

export function driveSandboxAllowed(
  config: Config, chatType: string, chatId: string, userId: string | null | undefined, addressee: string | null,
): boolean {
  return Boolean(config.driveSandbox && (chatType === "group" || chatType === "supergroup") &&
    chatId === config.driveSandbox.chatId && workspaceOwner(config, userId) &&
    addressee && ["наоми", "naomi", "@" + config.telegramBotUsername.toLowerCase()].includes(addressee));
}

function parseCommand(body: string): Command | null {
  if (/^прочитай\s+исходник\s+в\s+google\s+drive[.!?]?$/iu.test(body)) return { op: "read" };
  const prefix = /^замени\s+в\s+копии\s+в\s+google\s+drive\s+/iu.exec(body);
  if (!prefix || body.length > 600) return null;
  const before = takeQuoted(body.slice(prefix[0].length));
  const after = before && /^на\s+/iu.test(before.rest) ? takeQuoted(before.rest.replace(/^на\s+/iu, "")) : null;
  if (!before || !after || before.content === after.content ||
      !/^(?:,?\s*и\s+пришли\s+ссылку)?[.!?]?$/iu.test(after.rest) ||
      ![before.content, after.content].every(value => value.trim() === value && value.length > 0 &&
        value.length <= 200 && !/[\r\n\t]/u.test(value) && validDocumentXmlText(value))) return null;
  return { op: "edit", before: before.content, after: after.content };
}

async function requestJson<T>(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<T> {
  const response = await fetchImpl(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(8_000) });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("google_request_failed");
  }
  const result = await readLimitedBytes(response, 128 * 1024);
  if (!result.ok) throw new Error("google_response_too_large");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.bytes)) as T;
}

export async function driveSigningKey(account: DriveSandboxConfig["serviceAccount"]) {
  return crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(account.key), ch => ch.charCodeAt(0)),
    { name: SIGNATURE_ALGORITHM, hash: "SHA-256" }, false, ["sign"]);
}

async function accessToken(deps: AppDeps, cfg: DriveSandboxConfig): Promise<string> {
  const account = cfg.serviceAccount;
  const key = await driveSigningKey(account);
  const encode = (value: object) => bytesToBase64Url(encoder.encode(JSON.stringify(value)));
  const now = Math.floor(deps.now() / 1000);
  const unsigned = encode({ alg: "RS256", typ: "JWT", kid: account.keyId }) + "." +
    encode({ iss: account.email, scope: SCOPES, aud: TOKEN_URL, iat: now, exp: now + 300 });
  const signature = await crypto.subtle.sign(SIGNATURE_ALGORITHM, key, encoder.encode(unsigned));
  const token = await requestJson<{ access_token?: string }>(deps.fetchImpl, TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: unsigned + "." + bytesToBase64Url(new Uint8Array(signature)),
    }),
  });
  if (typeof token.access_token !== "string" || !/^[\w.+/=-]{1,4096}$/u.test(token.access_token)) {
    throw new Error("invalid_access_token");
  }
  return token.access_token;
}

async function checkFolder(fetchImpl: typeof fetch, headers: RequestInit["headers"], folderId: string) {
  const query = new URLSearchParams({
    supportsAllDrives: "true", fields: "id,mimeType,trashed,capabilities(canEdit)",
  });
  const folder = await requestJson<FileMetadata>(fetchImpl, DRIVE_URL + folderId + "?" + query, { headers });
  if (folder.id !== folderId || folder.mimeType !== "application/vnd.google-apps.folder" ||
      folder.trashed !== false || folder.capabilities?.canEdit !== false) throw new Error("invalid_sandbox_folder");
}

async function metadata(fetchImpl: typeof fetch, headers: RequestInit["headers"], cfg: DriveSandboxConfig, copy: boolean) {
  const id = copy ? cfg.copyId : cfg.sourceId;
  const query = new URLSearchParams({
    supportsAllDrives: "true", fields: "id,mimeType,parents,trashed,version,webViewLink,capabilities(canEdit)",
  });
  const file = await requestJson<FileMetadata>(fetchImpl, DRIVE_URL + id + "?" + query, { headers });
  if (file.id !== id || file.mimeType !== DOCS_MIME || file.trashed !== false ||
      file.parents?.length !== 1 || file.parents[0] !== cfg.folderId ||
      file.capabilities?.canEdit !== copy || typeof file.version !== "string" || !/^\d+$/u.test(file.version)) {
    throw new Error("drive_file_outside_sandbox");
  }
  const link = new URL(file.webViewLink ?? "");
  if (link.origin !== "https://docs.google.com" || link.username || link.password ||
      !["/document/d/" + id, "/document/d/" + id + "/edit"].includes(link.pathname)) {
    throw new Error("invalid_drive_link");
  }
  link.search = "";
  link.hash = "";
  return { id, version: file.version, link: link.href };
}

function tabText(tab: NonNullable<DocumentBody["tabs"]>[number]): string {
  const content = tab.documentTab;
  const elements = content?.body?.content;
  if (!content || !elements?.length || [
    content.headers, content.footers, content.footnotes, content.suggestedDocumentStyleChanges, content.suggestedNamedStylesChanges,
  ].some(items => Object.keys(items ?? {}).length)) {
    throw new Error("unsupported_document");
  }
  let result = "";
  for (const [index, element] of elements.entries()) {
    if (index === 0 && element.sectionBreak) continue;
    if (!element.paragraph?.elements?.length ||
        Object.keys(element.paragraph.suggestedParagraphStyleChanges ?? {}).length) throw new Error("unsupported_document");
    for (const part of element.paragraph.elements) {
      const run = part.textRun;
      const text = run?.content;
      if (!run || typeof text !== "string" || run.suggestedInsertionIds?.length || run.suggestedDeletionIds?.length ||
          Object.keys(run.suggestedTextStyleChanges ?? {}).length) {
        throw new Error("unsupported_document");
      }
      result += text;
    }
    if (result.length > MAX_TEXT) throw new Error("document_too_large");
  }
  if (!result.trim() || !validDocumentXmlText(result) || cleanText(result) !== result) throw new Error("unsupported_text");
  return result;
}

async function document(fetchImpl: typeof fetch, headers: RequestInit["headers"], id: string, editable: boolean) {
  const query = new URLSearchParams({
    includeTabsContent: "true",
    suggestionsViewMode: editable ? "SUGGESTIONS_INLINE" : "PREVIEW_WITHOUT_SUGGESTIONS",
    fields: "documentId,revisionId,tabs(tabProperties(tabId),childTabs(tabProperties),documentTab(body(content),headers,footers,footnotes,suggestedDocumentStyleChanges,suggestedNamedStylesChanges))",
  });
  const doc = await requestJson<DocumentBody>(fetchImpl, DOCS_URL + id + "?" + query, { headers });
  const tab = doc.tabs?.[0];
  const tabId = tab?.tabProperties?.tabId;
  if (doc.documentId !== id || doc.tabs?.length !== 1 || !tab || !tabId || tab.childTabs?.length) {
    throw new Error("unsupported_document_tabs");
  }
  return { text: tabText(tab), revision: doc.revisionId, tabId };
}

export function driveSandboxActive(deps: AppDeps, wake: WakeEvent): boolean {
  const now = deps.now();
  const age = now - (wake.message.date ?? 0) * 1000;
  return age >= -60_000 && age < deps.config.replyTokenTtlSeconds * 1000 && Date.parse(wake.reply.expires_at) > now;
}

export async function answerDriveSandbox(deps: AppDeps, wake: WakeEvent, wasReset: () => Promise<boolean>): Promise<Exchange | null> {
  const { config, fetchImpl } = deps;
  const cfg = config.driveSandbox;
  const { addressee, body } = workspaceAddress(wake.message.text);
  if (!cfg || wake.command !== DRIVE_SANDBOX_COMMAND || wake.edited || wake.batch || wake.from?.is_bot ||
      wake.message.forward_origin || !driveSandboxActive(deps, wake) ||
      !driveSandboxAllowed(config, wake.chat.type, wake.chat.id, wake.from?.id, addressee)) return null;
  const command = parseCommand(body);
  if (!command) {
    return { reply: DRIVE_SANDBOX_HEADER + "\nСкажи «Наоми, прочитай исходник в Google Drive» или «Наоми, замени в копии в Google Drive \"старая фраза\" на \"новая фраза\"».",
      request: "Запрос к тестовой папке Google Drive.", summary: "Уточнила формат запроса к тестовой папке Google Drive." };
  }

  const request = command.op === "read" ? "Прочитать исходник в тестовой папке Google Drive."
    : "Точечно изменить тестовую копию в Google Drive.";
  const reply = (message: string, summary: string): Exchange => ({
    reply: DRIVE_SANDBOX_HEADER + "\n" + message, request, summary,
  });
  try {
    const headers = { authorization: "Bearer " + await accessToken(deps, cfg), "content-type": "application/json" };
    const [, source] = await Promise.all([
      checkFolder(fetchImpl, headers, cfg.folderId), metadata(fetchImpl, headers, cfg, false),
    ]);
    const original = await document(fetchImpl, headers, source.id, false);
    if (command.op === "read") {
      if ((await metadata(fetchImpl, headers, cfg, false)).version !== source.version || !driveSandboxActive(deps, wake)) return null;
      return reply(original.text.trimEnd() + "\n\n" + source.link, "Прочитала исходник из тестовой папки Google Drive.");
    }

    const copied = await metadata(fetchImpl, headers, cfg, true);
    const copy = await document(fetchImpl, headers, copied.id, true);
    const offset = original.text.indexOf(command.before);
    if (offset < 0 || original.text.indexOf(command.before, offset + 1) >= 0) {
      return reply("В исходнике должна быть ровно одна такая фраза.", "Проверила однозначность правки копии в Google Drive.");
    }
    const expected = original.text.slice(0, offset) + command.after + original.text.slice(offset + command.before.length);
    const success = () => reply("Копия проверена.\n" + copied.link, "Подтвердила точечную правку отдельной копии в Google Drive.");
    const alreadyEdited = copy.text === expected;
    if ((!alreadyEdited && copy.text !== original.text) || !copy.revision || expected.length > MAX_TEXT) {
      return reply("Для замены нужна тестовая копия, совпадающая с исходником.", "Копия в Google Drive не прошла проверку перед правкой.");
    }

    const [currentSource, currentCopy] = await Promise.all([
      metadata(fetchImpl, headers, cfg, false), metadata(fetchImpl, headers, cfg, true),
    ]);
    if (currentSource.version !== source.version || currentCopy.version !== copied.version ||
        await deps.store.isWakeClosed(wake.reply.wake_id, deps.now()) || await wasReset() || !driveSandboxActive(deps, wake)) {
      throw new Error("drive_state_changed");
    }
    if (alreadyEdited) return success();
    const update = await requestJson<{ replies?: Array<{ replaceAllText?: { occurrencesChanged?: number } }> }>(
      fetchImpl, DOCS_URL + copied.id + ":batchUpdate", {
        method: "POST", headers,
        body: JSON.stringify({
          writeControl: { requiredRevisionId: copy.revision },
          requests: [{ replaceAllText: {
            containsText: { text: command.before, matchCase: true },
            replaceText: command.after, tabsCriteria: { tabIds: [copy.tabId] },
          } }],
        }),
      });
    if (update.replies?.length !== 1 || update.replies[0]?.replaceAllText?.occurrencesChanged !== 1 ||
        (await document(fetchImpl, headers, copied.id, true)).text !== expected) throw new Error("drive_edit_unverified");
    return driveSandboxActive(deps, wake) ? success() : null;
  } catch {
    return reply("Не смогла подтвердить операцию. Проверь доступ и текущее состояние тестовых документов в Drive.",
      "Операция с тестовой папкой Google Drive не подтверждена.");
  }
}
