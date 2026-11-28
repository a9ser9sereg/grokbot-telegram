import type { AppDeps } from "./deps.js";
import { handleFileDownload, handleSendFile } from "./outbound.js";
import type { WakeEvent } from "./types.js";

const SOURCES = [
  { repo: "a9ser9sereg/work", folder: "Оперативка/" },
  { repo: "a9ser9sereg/it-vault", folder: "" },
];
const MIME = new Map([
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ["ppt", "application/vnd.ms-powerpoint"],
  ["pdf", "application/pdf"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
]);
type DocumentSource = { repo: string; sha: string } | { url: string };
export type Document = { path: string; mime: string; source: DocumentSource };

function githubFetch(deps: AppDeps, path: string, accept: string): Promise<Response> {
  const fetchImpl = deps.fetchImpl;
  return fetchImpl(`https://api.github.com/repos/${path}`, {
    headers: {
      authorization: `Bearer ${deps.config.githubDocumentToken}`,
      accept,
      "user-agent": "telegram-assistants",
      "x-github-api-version": "2022-11-28",
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
}

export function canFindDocuments(deps: AppDeps, wake: WakeEvent): boolean {
  return !!wake.from && !wake.from.is_bot
    && deps.config.allowlistChatIds.has(wake.chat.id)
    && deps.config.wakeOnAnyFrom.has(wake.from.id);
}

export async function findDocuments(deps: AppDeps, wake: WakeEvent, query: string): Promise<{
  documents: Document[];
  unavailable: string[];
}> {
  const available = (ext: string) => MIME.get(ext.toLowerCase());
  const files = [
    ...(wake.batch?.messages ?? [wake.message]).flatMap(message => message.files),
    ...(wake.message.reply_to?.files ?? []),
    ...(wake.recent_media?.messages ?? []).flatMap(message => message.files),
  ];
  const candidates: Document[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const { download_url: url, file_name: path } = file;
    const mime = available(path?.split(".").at(-1) ?? "");
    if (!path || !url || !mime || seen.has(url)) continue;
    seen.add(url);
    candidates.push({ path, mime, source: { url } });
  }

  const unavailable: string[] = [];
  if (deps.config.githubDocumentToken) {
    const results = await Promise.all(SOURCES.map(async ({ repo, folder }) => {
      try {
        const response = await githubFetch(deps, `${repo}/git/trees/HEAD?recursive=1`, "application/vnd.github+json");
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return { repo, incomplete: true, documents: [] };
        }
        const body = await response.json() as {
          tree?: Array<{ type: string; path: string; sha: string; size?: number }>;
          truncated?: boolean;
        };
        const documents: Document[] = [];
        for (const item of body.tree ?? []) {
          const mime = available(item.path.split(".").at(-1) ?? "");
          if (item.type !== "blob" || !item.path.startsWith(folder) || !mime
            || typeof item.size !== "number" || item.size > deps.config.maxFileBytes
            || !/^[0-9a-f]{40}$/.test(item.sha)) continue;
          documents.push({ path: `${repo}/${item.path}`, mime, source: { repo, sha: item.sha } });
        }
        return { repo, incomplete: body.truncated === true || !body.tree, documents };
      } catch {
        return { repo, incomplete: true, documents: [] };
      }
    }));
    for (const result of results) {
      if (result.incomplete) unavailable.push(result.repo);
      candidates.push(...result.documents);
    }
  } else {
    unavailable.push(...SOURCES.map(({ repo }) => repo));
  }

  const words = query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu)?.slice(0, 12) ?? [];
  const matches = candidates.map(document => {
    const path = document.path.toLowerCase();
    return { document, hits: words.filter(word => path.includes(word)).length };
  }).filter(item => item.hits > 0).sort((a, b) => b.hits - a.hits);
  return { documents: matches.slice(0, 15).map(item => item.document), unavailable };
}

export async function sendDocument(deps: AppDeps, wake: WakeEvent, document: Document): Promise<Response | null> {
  const { source } = document;
  let download: Response;
  try {
    download = "url" in source
      ? await handleFileDownload(new Request(source.url, {
          headers: { authorization: `Bearer ${wake.reply.token}` },
        }), deps)
      : await githubFetch(deps, `${source.repo}/git/blobs/${source.sha}`, "application/vnd.github.raw+json");
  } catch {
    return null;
  }
  if (!download.ok || !download.body) {
    await download.body?.cancel().catch(() => undefined);
    return null;
  }

  const url = new URL(wake.reply.send_file_url);
  url.searchParams.set("chat_id", wake.reply.chat_id);
  url.searchParams.set("reply_to_message_id", String(wake.message.message_id));
  url.searchParams.set("filename", document.path.split("/").at(-1) ?? "document");
  url.searchParams.set("final", "true");
  if (wake.reply.message_thread_id !== null) {
    url.searchParams.set("message_thread_id", String(wake.reply.message_thread_id));
  }
  const headers = new Headers({
    authorization: `Bearer ${wake.reply.token}`,
    "content-type": document.mime,
  });
  const length = download.headers.get("content-length");
  if (length) headers.set("content-length", length);
  try {
    return await handleSendFile(new Request(url, {
      method: "POST",
      headers,
      body: download.body,
      duplex: "half",
    }), deps);
  } finally {
    if (!download.body.locked) await download.body.cancel().catch(() => undefined);
  }
}
