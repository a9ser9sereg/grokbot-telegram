export type WorkspaceTarget = { repo: string; path: string; owner?: string; ref?: string; readme?: boolean };
export type WorkspaceCommand = WorkspaceTarget & (
  { op: "read" } | { op: "edit"; old: string; replacement: string }
);

const ADDRESS = /^(@[a-z0-9_]+|наоми|naomi)(?:[ \t]*[,:!—][ \t]*|[ \t]+)/iu;
const POLITE = /^(?:пожалуйста[ ,]+|можешь[ ,]+|могла бы[ ,]+|можно[ ,]+)+/iu;
const READ = /(?<![\p{L}\p{N}_])(?:прочитай|прочитать|прочти|открой|открыть|покажи|показать|посмотри|посмотреть|глянь)(?![\p{L}\p{N}_])/giu;
const EDIT = /(?<![\p{L}\p{N}_])(?:замени|заменить|поменяй|поменять|поправь|поправить|исправь|исправить|измени|изменить|обнови|обновить)(?![\p{L}\p{N}_])/giu;
const REPO_NAME = /репозитори(?:и|я|й|е|ем)\s+(?:на\s+github\s+)?(?:`([a-z\d_.-]+(?:\/[a-z\d_.-]+)?)`|«([a-z\d_.-]+(?:\/[a-z\d_.-]+)?)»|"([a-z\d_.-]+(?:\/[a-z\d_.-]+)?)"|([a-z\d_.-]+(?:\/[a-z\d_.-]+)?)(?![a-z\d_./-]))/giu;
const QUOTED = /«([^»\n]*)»|"([^"\n]*)"|`([^`\n]*)`/gu;
const GITHUB_URL = /https:\/\/github\.com\/[^\s<>"»`]+/gi;
const FILE = /(?<![\p{L}\p{N}_./-])(?:readme(?![\p{L}\p{N}_./-])|[\p{L}\p{N}_./-]+\.[a-z\d]{1,12})(?![\p{L}\p{N}_/-])/giu;
const TARGET_WORDS = new Set(["в", "из", "на", "файл", "файле", "файла", "документ", "документе", "документа", "github", "пожалуйста"]);
const mask = (value: string) => " ".repeat(value.length);

function quotedValue(match: RegExpMatchArray): string {
  return match[1] ?? match[2] ?? match[3] ?? "";
}

export function workspaceAddress(text: string): { addressee: string | null; body: string } {
  const match = ADDRESS.exec(text);
  return { addressee: match?.[1]?.toLowerCase() ?? null, body: text.slice(match?.[0].length ?? 0) };
}

function targetFromUrl(raw: string): WorkspaceTarget | null {
  // Slash-containing branch names are ambiguous in a blob URL. Resolve only
  // an explicit default branch or a commit SHA, and verify it against the API.
  if (/%2f|%5c|\\|(?:\/|^)(?:\.|%2e){1,2}(?=\/|$)/i.test(raw)) return null;
  try {
    const url = new URL(raw.replace(/[.,;!?]+$/u, ""));
    if (url.origin !== "https://github.com" || url.username || url.password || url.search || url.hash) return null;
    const [, owner, repo, type, ref, ...rest] = url.pathname.split("/");
    if (!owner || !repo || type !== "blob" || !ref || !/^(?:main|master|[a-f0-9]{40})$/i.test(ref) || !rest.length) return null;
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
    return [...other.matchAll(REPO_NAME)].length === 0 && [...other.matchAll(FILE)].length === 0 ? link : null;
  }

  const repos = [...scope.matchAll(REPO_NAME)];
  if (repos.length !== 1) return null;
  const repoMatch = repos[0]!;
  const identifier = repoMatch[1] ?? repoMatch[2] ?? repoMatch[3] ?? repoMatch[4]!.replace(/\.+$/, "");
  const [first, second] = identifier.split("/");
  if (!first) return null;

  const fileScope = scope.replace(repoMatch[0], " ");
  const quoted = [...fileScope.matchAll(QUOTED)];
  const candidates = quoted.map(quotedValue).filter(value => /^readme$|\.[a-z\d]{1,12}$/iu.test(value));
  candidates.push(...[...fileScope.replace(QUOTED, " ").matchAll(FILE)].map(match => match[0]));
  if (candidates.length !== 1) return null;
  const path = candidates[0]!;
  return { repo: second ?? first, ...(second ? { owner: first } : {}), path, readme: /^readme$/i.test(path) };
}

export function naturalWorkspaceRequest(text: string): { command: WorkspaceCommand | null } | null {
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
    if ((scaffold.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).some(word => !TARGET_WORDS.has(word))) return null;
  }
  if (actions.length !== 1 || /(?:^|\s)(?:не|если|когда|сначала|после|или|либо)(?=\s|$)/iu.test(unquoted) ||
      /[\r\n]/u.test(phrase) || text.length > 2600) return { command: null };

  const op = [...first[0].matchAll(EDIT)].length ? "edit" : "read";
  if (op === "read") {
    const target = naturalTarget(phrase);
    return { command: target && { ...target, op } };
  }

  const fragments = [...phrase.matchAll(QUOTED)];
  const replacement = fragments.at(-1);
  const old = fragments.at(-2);
  if (!old || !replacement || old.index < first.index ||
      !/^\s+на\s+$/iu.test(phrase.slice(old.index + old[0].length, replacement.index)) ||
      !/^\s*[.!?]?\s*$/u.test(phrase.slice(replacement.index + replacement[0].length))) return { command: null };
  const target = naturalTarget(phrase.slice(0, old.index));
  return { command: target && { ...target, op, old: quotedValue(old), replacement: quotedValue(replacement) } };
}
