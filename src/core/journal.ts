import type { AppDeps } from "./deps.js";
import { cleanLabel } from "./text.js";

export interface JournalEntry {
  wakeId: string;
  answeredAt: number;
  request: string;
  summary: string;
}

const REPO = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
const WAKE_ID = /^[a-f0-9-]{36}$/i;
const formatter = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function journalEnabled(deps: AppDeps): boolean {
  return Boolean(deps.config.vaultToken) && REPO.test(deps.config.vaultRepo);
}

function encode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function decode(content: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(
    Uint8Array.from(atob(content), character => character.charCodeAt(0)),
  );
}

export function journalLine(value: unknown, secrets: string[]): string {
  if (typeof value !== "string") return "";
  let text = value;
  for (const secret of secrets) {
    if (secret.length >= 8) text = text.replaceAll(secret, "[скрыто]");
  }
  return cleanLabel(text
    .replace(/\b(?:gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|sk-[\w-]{16,}|\d{6,}:[\w-]{24,})\b/gi, "[скрыто]")
    .replace(/\bBearer\s+[^\s]+/gi, "Bearer [скрыто]")
    .replace(/!\[/g, "［"), 480)
    ?.replace(/[<>&]/g, character => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[character] ?? "")
    ?? "";
}

export async function writeDeliveredJournal(
  deps: AppDeps,
  entry: JournalEntry,
): Promise<"saved" | "retry" | "rejected" | "no_delivery_receipt"> {
  const receipt = await deps.store.readSend(`${entry.wakeId}:final`, deps.now());
  if (receipt?.state !== "sent" || receipt.message_ids.length === 0) return "no_delivery_receipt";
  return writeJournal(deps, { ...entry, answeredAt: receipt.sent_at ?? entry.answeredAt });
}

function retryable(status: number): boolean {
  return status === 409 || status === 429 || status >= 500;
}

/** Append only one entry per completed wake to the Moscow diary in a private repo. */
export async function writeJournal(deps: AppDeps, entry: JournalEntry): Promise<"saved" | "retry" | "rejected"> {
  if (!journalEnabled(deps) || !WAKE_ID.test(entry.wakeId) || !Number.isFinite(entry.answeredAt) ||
      !entry.request || !entry.summary) return "rejected";
  const { vaultRepo, vaultToken } = deps.config;
  const timestamp = Object.fromEntries(formatter.formatToParts(entry.answeredAt).map(part => [part.type, part.value]));
  const day = `${timestamp.year}-${timestamp.month}-${timestamp.day}`;
  const time = `${timestamp.hour}:${timestamp.minute}`;
  const base = `https://api.github.com/repos/${vaultRepo}`;
  const path = `${base}/contents/claude-log-${day}.md`;
  const headers = {
    authorization: `Bearer ${vaultToken}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    "user-agent": "telegram-assistant-journal",
  };
  const fetchImpl = deps.fetchImpl;
  const request = (url: string, init?: RequestInit) => fetchImpl(url, {
    // Workers only support manual or follow. Reject redirects through the status checks below.
    headers, redirect: "manual", signal: AbortSignal.timeout(8_000), ...init,
  });
  const marker = `<!-- naomi-wake:${entry.wakeId} -->`;
  const block = `\n\n## ${time}\n\n**Алексей:** ${entry.request}\n\n**Наоми:** ${entry.summary}\n\n${marker}\n`;
  try {
    const repo = await request(base);
    if (!repo.ok) return retryable(repo.status) ? "retry" : "rejected";
    const repoInfo = await repo.json() as { private?: boolean; full_name?: string };
    if (repoInfo.private !== true || repoInfo.full_name?.toLowerCase() !== vaultRepo.toLowerCase()) return "rejected";

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await request(`${path}?ref=main`);
      let previous = `# Журнал диалогов · ${timestamp.day}.${timestamp.month}.${timestamp.year}\n`;
      let sha: string | undefined;
      if (current.ok) {
        const file = await current.json() as { encoding?: string; content?: string; sha?: string; type?: string };
        if (file.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string" || !file.sha) return "rejected";
        previous = decode(file.content);
        if (previous.includes(marker)) return "saved";
        sha = file.sha;
      } else if (current.status !== 404) {
        return retryable(current.status) ? "retry" : "rejected";
      }

      const written = await request(path, {
        method: "PUT",
        body: JSON.stringify({
          branch: "main", message: "Записать краткий обмен Наоми",
          content: encode(previous + block), ...(sha ? { sha } : {}),
        }),
      });
      if (written.ok) return "saved";
      if (written.status === 409 || written.status === 422) continue;
      return retryable(written.status) ? "retry" : "rejected";
    }
    return "retry";
  } catch {
    return "retry";
  }
}
