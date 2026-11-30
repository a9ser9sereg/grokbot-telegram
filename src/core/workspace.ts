import { extractFiles } from "./files.js";
import type { Config } from "./config.js";
import type { AppDeps } from "./deps.js";
import { documentRequestLabel, excelCellIntent, EXCEL_CELLS_HEADER, hasPowerPointEditSource, isExcelWorkbook } from "./document-request.js";
import { journalLine } from "./journal.js";
import { cleanText } from "./text.js";
import type { TelegramMessage, WakeEvent } from "./types.js";
import { DRIVE_SANDBOX_HEADER, driveSandboxIntent, naturalWorkspaceRequest, testWorkspaceIntent, workspaceAddress, type WorkspaceCommand } from "./workspace-language.js";

export const WORKSPACE_GITHUB_COMMAND = "naomi:workspace:github";
export const WORKSPACE_READ_HEADER = "GitHub · чтение файла";

const COMMAND = /^\/github(?:@([\w]+))?(?=\s|$)/i;
const OWNER = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const REPOSITORY = /^[a-z\d_.-]{1,100}$/i;
const SHA = /^[a-f0-9]{40}$/i;
const WAKE = /^[a-f0-9-]{36}$/i;
const MAX_FILE = 96 * 1024;
const USAGE = "Используй /github read репозиторий путь или /github edit репозиторий путь, затем с новой строки исходный фрагмент и ещё с новой строки его замену.";

export function reservedWorkspaceText(text: string): boolean {
  const clean = cleanText(text);
  return testWorkspaceIntent(clean) || driveSandboxIntent(clean) || COMMAND.test(clean) || Boolean(workspaceAddress(clean).addressee && naturalWorkspaceRequest(clean));
}

export function workspaceHistoryText(text: string): boolean {
  const message = text.startsWith("[forwarded] ") ? text.slice("[forwarded] ".length) : text;
  return Boolean(documentRequestLabel(message)) || reservedWorkspaceText(message) || naturalWorkspaceRequest(cleanText(message))?.command != null ||
    message.startsWith(DRIVE_SANDBOX_HEADER + "\n") || message.startsWith(WORKSPACE_READ_HEADER + "\n") || message.startsWith(EXCEL_CELLS_HEADER + "\n");
}

function privateExcelCellSource(parent: TelegramMessage): boolean {
  return excelCellIntent(parent.text ?? parent.caption ?? "") !== null &&
    extractFiles(parent, Number.MAX_SAFE_INTEGER).some(file => file.kind === "document" && isExcelWorkbook(file.file_name, file.mime_type));
}

export function workspaceReplyLabel(parent: TelegramMessage, allowUnaddressedPowerPoint = false, allowUnaddressedPowerPointEdit = false): string | null {
  const text = parent.text ?? parent.caption ?? "";
  if (testWorkspaceIntent(text)) return "Запрос на запуск тестов в рабочей среде";
  if (driveSandboxIntent(text)) return "Запрос к тестовой папке Google Drive";
  if (parent.from?.is_bot && text.startsWith(DRIVE_SANDBOX_HEADER + "\n")) return "Ответ по тестовой папке Google Drive";
  if (parent.from?.is_bot && text.startsWith(WORKSPACE_READ_HEADER + "\n")) return WORKSPACE_READ_HEADER;
  if (parent.from?.is_bot && text.startsWith(EXCEL_CELLS_HEADER + "\n")) return EXCEL_CELLS_HEADER;
  const document = documentRequestLabel(text, allowUnaddressedPowerPoint, {
    allowUnaddressed: allowUnaddressedPowerPointEdit, hasSource: hasPowerPointEditSource(parent),
  });
  if (document) return document;
  if (workspaceHistoryText(text) || (parent.chat?.type === "private" && naturalWorkspaceRequest(text))) return "Запрос к GitHub";
  return null;
}

export function sanitizeWorkspaceReply(message: TelegramMessage, keepExcelSource = false, allowUnaddressedPowerPoint = false, allowUnaddressedPowerPointEdit = false): TelegramMessage {
  const parent = message.reply_to_message;
  if (!parent) return message;
  const label = workspaceReplyLabel(parent, allowUnaddressedPowerPoint, allowUnaddressedPowerPointEdit);
  if (!label) return message;
  return {
    ...message,
    reply_to_message: { ...parent, text: label, caption: undefined,
      ...(!keepExcelSource && privateExcelCellSource(parent) ? { document: undefined } : {}) },
    quote: message.quote && { ...message.quote, text: label },
  };
}

export function workspaceCommand(config: Config, text: string, privateChat: boolean): boolean {
  if (!config.openaiModel || !OWNER.test(config.workspaceGitHubOwner)) return false;
  const match = COMMAND.exec(text);
  const username = config.telegramBotUsername.toLowerCase();
  if (match) return match[1] ? match[1].toLowerCase() === username : privateChat;
  const { addressee } = workspaceAddress(text);
  const addressed = addressee ? addressee === `@${username}` || addressee === "наоми" || addressee === "naomi" : privateChat;
  return addressed && naturalWorkspaceRequest(text) !== null;
}

export function workspaceQuoted(message: TelegramMessage): boolean {
  const text = message.text ?? "";
  const slash = COMMAND.exec(text);
  const natural = slash ? null : naturalWorkspaceRequest(text);
  const action = slash ? { start: 0, end: slash[0].length } : natural?.action;
  return (message.entities ?? []).some(entity => {
    if (entity.type === "blockquote" || entity.type === "expandable_blockquote" || entity.type === "pre") return true;
    if (!slash && entity.type === "text_link") return true;
    if (entity.type !== "code") return false;
    if (action && entity.offset < action.end && entity.offset + entity.length > action.start) return true;
    if (slash || !natural?.command) return false;
    const target = natural.command;
    const formatted = text.slice(entity.offset, entity.offset + entity.length);
    if (formatted === target.path) return Boolean(target.readme);
    return formatted !== target.repo &&
      (target.op !== "edit" || (formatted !== target.old && formatted !== target.replacement));
  });
}

export function workspaceOwner(config: Config, userId: string | null | undefined): boolean {
  return Boolean(userId && config.wakeOnAnyFrom.size === 1 && config.wakeOnAnyFrom.has(userId));
}

export function workspaceChat(config: Config, type: string, chatId: string, userId: string | null | undefined): boolean {
  if (type === "private") return chatId === userId;
  return (type === "group" || type === "supergroup") && config.allowlistChatIds.has(chatId);
}

type Exchange = { reply: string; request: string; summary: string };
type File = { sha: string; text: string; bom: boolean };

function validPath(path: string): boolean {
  return path.length <= 320 && cleanText(path) === path && !/[\n\\%?#]/.test(path) &&
    path.split("/").every(segment => segment && segment !== "." && segment !== "..");
}

function parse(text: string, owner: string): WorkspaceCommand | null {
  if (text.length > 2600) return null;
  let command = naturalWorkspaceRequest(text)?.command ?? null;
  if (COMMAND.test(text)) {
    const [first = "", ...lines] = text.split("\n");
    const match = /^\/github(?:@[\w]+)?[ \t]+(read|edit)[ \t]+(\S+)[ \t]+(.+)$/i.exec(first);
    if (!match) return null;
    const [, op, repo, filePath] = match;
    const path = filePath!.trim();
    if (op!.toLowerCase() === "read" && lines.length === 0) command = { op: "read", repo: repo!, path };
    if (op!.toLowerCase() === "edit" && lines.length === 2) {
      command = { op: "edit", repo: repo!, path, old: lines[0]!, replacement: lines[1]! };
    }
  }
  if (!command || !REPOSITORY.test(command.repo) || command.repo === "." || command.repo === ".." ||
      (command.owner && command.owner.toLowerCase() !== owner) || !validPath(command.path)) return null;
  if (command.op === "edit" && (!command.old.trim() || command.old === command.replacement ||
      command.path.split("/").some(segment => segment.toLowerCase() === ".github"))) return null;
  return command;
}

function decodeFile(file: unknown, path: string): File | null {
  if (typeof file !== "object" || file === null) return null;
  const value = file as { type?: string; path?: string; sha?: string; content?: string; encoding?: string; size?: number; target?: string; submodule_git_url?: string };
  if (value.type !== "file" || value.target !== undefined || value.submodule_git_url !== undefined ||
      value.path !== path || !value.sha || !SHA.test(value.sha) || value.encoding !== "base64" ||
      typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size > MAX_FILE ||
      typeof value.content !== "string" || value.content.length > MAX_FILE * 2) return null;
  const bytes = Uint8Array.from(atob(value.content), character => character.charCodeAt(0));
  if (bytes.length !== value.size || bytes.includes(0)) return null;
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return { sha: value.sha, text: text.startsWith("\uFEFF") ? text.slice(1) : text, bom: text.startsWith("\uFEFF") };
}

function encodeFile(text: string, bom: boolean): string {
  const bytes = new TextEncoder().encode(bom ? "\uFEFF" + text : text);
  let content = "";
  for (let i = 0; i < bytes.length; i += 8192) content += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(content);
}

class GitHubFailure extends Error {
  constructor(readonly status: number) {
    super("GitHub request failed");
  }
}

export async function answerWorkspace(deps: AppDeps, wake: WakeEvent): Promise<Exchange | null> {
  const { config } = deps;
  const text = wake.message.text;
  if (!workspaceCommand(config, text, wake.chat.type === "private")) return null;
  if (!workspaceOwner(config, wake.from?.id) || !workspaceChat(config, wake.chat.type, wake.chat.id, wake.from?.id) ||
      wake.from?.is_bot || wake.edited ||
      wake.message.forward_origin || wake.batch || wake.message.files.length) {
    return { reply: "Команды GitHub доступны владельцу в новом текстовом сообщении.", request: "", summary: "" };
  }
  const command = parse(text, config.workspaceGitHubOwner);
  if (!command) {
    const slashUsage = wake.chat.type === "private" ? USAGE : USAGE.replaceAll("/github", `/github@${config.telegramBotUsername}`);
    const usage = COMMAND.test(text) ? slashUsage :
      "Укажи один файл и репозиторий. Для правки напиши, какой фрагмент на какой заменить, например «старый текст» на «новый текст».";
    return { reply: usage, request: "Уточнить команду GitHub.", summary: "Показала формат команды." };
  }
  const { op, repo } = command;
  let { path } = command;
  const owner = config.workspaceGitHubOwner;
  const target = `${owner}/${repo}`;
  const secrets = [config.workspaceGitHubToken, config.vaultToken, config.openaiApiKey,
    config.telegramBotToken, config.telegramWebhookSecret, config.replyTokenSecret,
    config.grokWebhookSenderKey, config.outboundApiKey ?? ""];
  const request = journalLine(`${op === "read" ? "Прочитать" : "Исправить"} файл ${path} в ${target}.`, secrets);
  const result = (reply: string, summary = reply): Exchange => ({ reply, request, summary });
  if (!config.workspaceGitHubToken) return result("Доступ Наоми к GitHub пока не подключён.");

  const fetchImpl = deps.fetchImpl;
  const api = `https://api.github.com/repos/${target}`;
  const fileEndpoint = () => path.split("/").map(encodeURIComponent).join("/");
  const web = `https://github.com/${target}`;
  async function json<T>(endpoint: string, method = "GET", body?: object): Promise<T> {
    const response = await fetchImpl(api + endpoint, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${config.workspaceGitHubToken}`,
        "user-agent": "naomi-telegram-workspace",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GitHubFailure(response.status);
    }
    return await response.json() as T;
  }
  async function readFile(ref: string): Promise<File | null> {
    return decodeFile(await json(`/contents/${fileEndpoint()}?ref=${ref}`), path);
  }

  const active = async () => !(await deps.store.isWakeClosed(wake.reply.wake_id, deps.now())) &&
    wake.message.message_id > await deps.store.contextFloor(wake.chat.id) &&
    Date.parse(wake.reply.expires_at) > deps.now();
  let writeStarted = false;
  const branch = `naomi/telegram-${wake.reply.wake_id}`;
  try {
    const metadata = await json<{ full_name?: string; default_branch?: string; archived?: boolean }>("");
    if (metadata.full_name?.toLowerCase() !== target.toLowerCase() || !metadata.default_branch) {
      return result("Не удалось подтвердить репозиторий.");
    }
    const base = await json<{ sha?: string }>(`/commits/${encodeURIComponent(metadata.default_branch)}`);
    if (!base.sha || !SHA.test(base.sha)) return result("Не удалось подтвердить версию файла.");
    if (command.ref && command.ref !== metadata.default_branch && command.ref.toLowerCase() !== base.sha.toLowerCase()) {
      return result("Ссылка ведёт на другую версию. Пришли ссылку на файл в основной ветке.");
    }
    let file: File | null;
    if (command.readme) {
      const readme = await json<{ path?: string }>(`/readme?ref=${base.sha}`);
      if (typeof readme.path !== "string" || !validPath(readme.path) ||
          (op === "edit" && readme.path.split("/").some(segment => segment.toLowerCase() === ".github"))) {
        return result("Открой README по точному пути, чтобы я могла проверить файл.");
      }
      path = readme.path;
      file = decodeFile(readme, path);
    } else {
      file = await readFile(base.sha);
    }
    if (!file) return result("Могу открыть обычный файл UTF-8 размером до 96 КБ.");
    if (op === "read") {
      const preview = cleanText(file.text, 5000).split("\n").slice(0, 12)
        .map(line => journalLine(line, secrets)).join("\n").slice(0, 1000);
      return result(`${WORKSPACE_READ_HEADER}\nПрочитала ${path}. Первые строки:\n${preview || "(пусто)"}\n${web}/blob/${base.sha}/${fileEndpoint()}`,
        `Прочитала файл в коммите ${base.sha.slice(0, 7)}.`);
    }

    if (metadata.archived || !WAKE.test(wake.reply.wake_id)) return result("Этот репозиторий сейчас недоступен для правки.");
    const old = command.old;
    const replacement = command.replacement;
    const index = file.text.indexOf(old);
    if (index < 0 || file.text.indexOf(old, index + 1) >= 0) {
      return result("Остановилась: исходный фрагмент должен встречаться ровно один раз.");
    }
    const updated = file.text.slice(0, index) + replacement + file.text.slice(index + old.length);
    if (new TextEncoder().encode(updated).length + (file.bom ? 3 : 0) > MAX_FILE) return result("После замены файл превысит 96 КБ.");
    const refPath = `/git/ref/heads/${branch}`;
    const branchRef = () => json<{ object?: { sha?: string } }>(refPath);
    if (!await active()) return result("Остановила правку: запрос отменён или истёк.");
    writeStarted = true;
    let head: string | undefined;
    try {
      head = (await json<{ object?: { sha?: string } }>("/git/refs", "POST", { ref: `refs/heads/${branch}`, sha: base.sha })).object?.sha;
    } catch (error) {
      if (!(error instanceof GitHubFailure) || (error.status !== 409 && error.status !== 422)) throw error;
      head = (await branchRef()).object?.sha;
    }
    if (!head || !SHA.test(head)) throw new Error("invalid branch");
    let commit = head;
    if (head === base.sha) {
      if (!await active()) return result("Остановила правку: запрос отменён или истёк.");
      const written = await json<{ commit?: { sha?: string } }>(`/contents/${fileEndpoint()}`, "PUT", {
        branch, sha: file.sha, message: `Update ${path} from Telegram`, content: encodeFile(updated, file.bom),
      });
      if (!written.commit?.sha || !SHA.test(written.commit.sha)) throw new Error("invalid commit");
      commit = written.commit.sha;
    }
    const saved = await readFile(commit);
    if (!saved || saved.text !== updated || saved.bom !== file.bom) throw new Error("verification failed");
    return result(`Внесла одну замену и сверила файл в коммите ${commit.slice(0, 7)}.\n${web}/commit/${commit}`,
      `Внесла и сверила замену в ветке ${branch}, коммит ${commit.slice(0, 7)}.`);
  } catch (error) {
    const status = error instanceof GitHubFailure ? error.status : null;
    deps.log({ event: "workspace_github_failed", op, status });
    if (writeStarted) return result(`Итог правки пока не подтверждён. Проверь ветку ${web}/tree/${branch}.`);
    if (status === 401 || status === 403 || status === 404) return result("GitHub не дал доступ к репозиторию или файлу по этому пути.");
    return result("GitHub не вернул проверяемый результат. Попробуй ещё раз.");
  }
}
