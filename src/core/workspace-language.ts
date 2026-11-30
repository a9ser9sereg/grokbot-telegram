export type WorkspaceTarget = { repo: string; path: string; owner?: string; ref?: string; readme?: boolean };
export type WorkspaceCommand = WorkspaceTarget & (
  { op: "read" } | { op: "edit"; old: string; replacement: string }
);

const ADDRESS = /^(@[a-z0-9_]+|наоми|naomi)(?:[ \t]*[,:!—][ \t]*|[ \t]+)/iu;
const POLITE = /^(?:пожалуйста[ ,]+|можешь[ ,]+|могла бы[ ,]+)+/iu;
const READ = /(?<![\p{L}\p{N}_])(?:прочитай|прочитать|прочти|открой|открыть|покажи|показать|посмотри|посмотреть|глянь)(?![\p{L}\p{N}_])/giu;
const EDIT = /(?<![\p{L}\p{N}_])(?:замени|заменить|поменяй|поменять|поправь|поправить|исправь|исправить|измени|изменить|обнови|обновить)(?![\p{L}\p{N}_])/giu;
const REPO_NAME = /(?<!\S)репозитори(?:и|я|й|е|ем)\s+(?:на\s+github\s+)?(?:`([a-z\d_.-]+(?:\/[a-z\d_.-]+)?)`|«([a-z\d_.-]+(?:\/[a-z\d_.-]+)?)»|"([a-z\d_.-]+(?:\/[a-z\d_.-]+)?)"|([a-z\d_.-]+(?:\/[a-z\d_.-]+)?))(?=$|[\s,.!?])/giu;
const QUOTED = /«([^»\n]*)»|"([^"\n]*)"|`([^`\n]*)`/gu;
const GITHUB_URL = /https:\/\/github\.com\/[^\s<>"»`]+/gi;
const FILE = /(?<![\p{L}\p{N}_./-])(?:readme|[\p{L}\p{N}_./-]+\.[a-z\d]+)(?![\p{L}\p{N}_/-]|\.[\p{L}\p{N}_./-])/giu;
const TARGET_WORDS = new Set([
  "в", "из", "на", "по", "файл", "файле", "файла", "документ", "документе", "документа", "ссылке",
  "github", "пожалуйста", "мне", "текст", "тексте", "фрагмент", "фразу", "строку", "строчку", "заголовок",
  "содержимое", "начало", "первые", "строки", "что", "там",
]);
const mask = (value: string) => " ".repeat(value.length);

function onlyTargetWords(text: string): boolean {
  return (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).every(word => TARGET_WORDS.has(word));
}

function quotedValue(match: RegExpMatchArray): string {
  return match[1] ?? match[2] ?? match[3] ?? "";
}

export function workspaceAddress(text: string): { addressee: string | null; body: string } {
  const match = ADDRESS.exec(text);
  return { addressee: match?.[1]?.toLowerCase() ?? null, body: text.slice(match?.[0].length ?? 0) };
}

export function testWorkspaceIntent(text: string): boolean {
  return /^запусти тесты в отдельной рабочей среде(?: и пришли отч[её]т)?[.!]?$/iu.test(workspaceAddress(text).body);
}

export function longTestWorkspaceIntent(text: string): boolean {
  return /^запусти длительную проверку в отдельной рабочей среде(?: и пришли отч[её]т)?[.!]?$/iu.test(workspaceAddress(text).body);
}

export const DRIVE_SANDBOX_HEADER = "Google Drive · тестовая папка";

export function driveSandboxIntent(text: string): boolean {
  const { body } = workspaceAddress(text);
  return /^(?:прочитай\s+исходник|замени\s+в\s+копии)\s+в\s+google\s+drive(?=$|[\s.,!?])/iu.test(body);
}

function targetFromUrl(raw: string): WorkspaceTarget | null {
  // Slash-containing branch names are ambiguous in a blob URL. Resolve only
  // an explicit default branch or a commit SHA, and verify it against the API.
  if (/%2f|%5c|\\|(?:\/|^)(?:\.|%2e){1,2}(?=\/|$)/i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.origin !== "https://github.com" || url.username || url.password || /[?#]/.test(raw)) return null;
    const [, owner, repo, type, ref, ...rest] = url.pathname.split("/");
    if (!owner || !repo || type !== "blob" || !ref || !/^[a-z\d_.-]+$/i.test(ref) || !rest.length) return null;
    return { owner, repo, ref, path: rest.map(decodeURIComponent).join("/") };
  } catch {
    return null;
  }
}

function naturalTarget(scope: string): WorkspaceTarget | null {
  const urls = [...scope.matchAll(GITHUB_URL)];
  if (urls.length > 0) {
    if (urls.length !== 1) return null;
    const link = targetFromUrl(urls[0]![0]);
    if (!link) return null;
    const other = scope.replace(GITHUB_URL, "");
    return onlyTargetWords(other) ? link : null;
  }

  const quotedScope = [...scope.matchAll(QUOTED)];
  const repos = [...scope.matchAll(REPO_NAME)].filter(repo =>
    !quotedScope.some(quote => repo.index >= quote.index && repo.index < quote.index + quote[0].length));
  if (repos.length !== 1) return null;
  const repoMatch = repos[0]!;
  const identifier = repoMatch[1] ?? repoMatch[2] ?? repoMatch[3] ?? repoMatch[4]!.replace(/\.+$/, "");
  const [first, second] = identifier.split("/");
  if (!first) return null;

  const fileScope = scope.replace(repoMatch[0], " ");
  const quoted = [...fileScope.matchAll(QUOTED)];
  const candidates = quoted.filter(value => quotedValue(value).trim().length > 0);
  const bare = [...fileScope.replace(QUOTED, mask).matchAll(FILE)];
  if (candidates.length + bare.length !== 1) return null;
  const candidate = candidates[0] ?? bare[0]!;
  const path = candidates.length ? quotedValue(candidate) : candidate[0];
  if (!candidates.length) {
    const before = fileScope[candidate.index - 1] ?? " ";
    const after = fileScope[candidate.index + candidate[0].length] ?? " ";
    if (!/\s/u.test(before) || !/\s/u.test(after)) return null;
  }
  const outsidePath = fileScope.slice(0, candidate.index) + " " + fileScope.slice(candidate.index + candidate[0].length);
  if (!onlyTargetWords(outsidePath)) return null;
  return { repo: second ?? first, ...(second ? { owner: first } : {}), path, readme: candidates.length === 0 && /^readme$/i.test(path) };
}

type NaturalRequest = { command: WorkspaceCommand | null; action: { start: number; end: number } };

export function naturalWorkspaceRequest(text: string): NaturalRequest | null {
  const { body } = workspaceAddress(text);
  const phrase = body.replace(POLITE, "");
  const unquoted = phrase.replace(QUOTED, mask).replace(GITHUB_URL, mask);
  // GitHub or an explicit repo is required. Ordinary document questions keep
  // their usual conversational route.
  if (!/(?:\bgithub\b|репозитори[ийяе])/iu.test(phrase)) return null;
  const actions = [...unquoted.matchAll(READ), ...unquoted.matchAll(EDIT)];
  const first = actions[0];
  if (!first) return null;
  const before = unquoted.slice(0, first.index).trim();
  if (before) {
    if (!/^(?:в|на|из)(?:\s|$)/iu.test(before)) return null;
    const scaffold = phrase.slice(0, first.index).replace(GITHUB_URL, " ").replace(REPO_NAME, " ")
      .replace(QUOTED, " ").replace(FILE, " ");
    if (!onlyTargetWords(scaffold)) return null;
  }
  const action = { start: text.length - phrase.length + first.index, end: text.length - phrase.length + first.index + first[0].length };
  const unclear = { command: null, action };
  if (actions.length !== 1 || /(?:^|\s)(?:не|если|когда|сначала|после|или|либо)(?=\s|$)/iu.test(unquoted) ||
      /[\r\n]/u.test(phrase) || text.length > 2600) return unclear;

  const op = [...first[0].matchAll(EDIT)].length ? "edit" : "read";
  const targetPhrase = phrase.slice(0, first.index) + mask(first[0]) + phrase.slice(first.index + first[0].length);
  if (op === "read") {
    const target = naturalTarget(targetPhrase);
    return { command: target && { ...target, op }, action };
  }

  const fragments = [...phrase.matchAll(QUOTED)];
  const replacement = fragments.at(-1);
  const old = fragments.at(-2);
  if (!old || !replacement || old.index < first.index ||
      !/^\s+на\s+$/iu.test(phrase.slice(old.index + old[0].length, replacement.index)) ||
      !/^\s*[.!?]?\s*$/u.test(phrase.slice(replacement.index + replacement[0].length))) return unclear;
  const target = naturalTarget(targetPhrase.slice(0, old.index));
  return { command: target && { ...target, op, old: quotedValue(old), replacement: quotedValue(replacement) }, action };
}
