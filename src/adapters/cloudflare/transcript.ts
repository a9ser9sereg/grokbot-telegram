import type { DoNamespace } from "./backend.js";
import type { DoStorage } from "./do-storage.js";
import { chatIdFromScope } from "../../core/store.js";
import { applyTranscriptPush, normalizeTranscriptMessage, type Transcript, type TranscriptEntry } from "../../core/transcript.js";
import type { ContextMessage } from "../../core/types.js";

/**
 * One Durable Object class, shared by every bridge in the group.
 * The owner worker defines it. The others bind to that script with script_name.
 * Sharded by chat id so one chat's writes are atomic and other chats do not queue behind it.
 */
export class SharedTranscript {
  private readonly storage: DoStorage;

  constructor(state: { storage: DoStorage }, _env: Record<string, unknown>) {
    this.storage = state.storage;
  }

  fetch(request: Request): Promise<Response> {
    return handleTranscriptFetch(this.storage, request);
  }
}

export function transcriptObjectName(scopeKey: string): string {
  const chatId = chatIdFromScope(scopeKey);
  return `transcript:${chatId || "missing"}`;
}

export function createDurableTranscript(namespace: DoNamespace): Transcript {
  return {
    async push(scopeKey, message, limit) {
      const stub = namespace.get(namespace.idFromName(transcriptObjectName(scopeKey)));
      const response = await stub.fetch("https://transcript.internal/op", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "transcript.push", scopeKey, message, limit }),
      });
      if (!response.ok) throw new Error(`durable_object_${response.status}`);
      const result = (await response.json()) as { prior?: unknown; preceding?: unknown };
      return {
        prior: normalizeList(result.prior),
        preceding: normalizeList(result.preceding ?? result.prior),
      };
    },
  };
}

function normalizeList(value: unknown): TranscriptEntry[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => normalizeTranscriptMessage(item))
    .filter((item): item is TranscriptEntry => item !== null);
}

export async function handleTranscriptFetch(storage: DoStorage, request: Request): Promise<Response> {
  let body: { op?: string; scopeKey?: string; message?: ContextMessage; limit?: number };
  try {
    body = (await request.json()) as { op?: string; scopeKey?: string; message?: ContextMessage; limit?: number };
  } catch {
    return Response.json({ ok: false, error: "bad_json" }, { status: 400 });
  }
  if (body.op !== "transcript.push" || typeof body.scopeKey !== "string" || !body.message) {
    return Response.json({ ok: false, error: "unknown_op" }, { status: 400 });
  }
  const key = `t:${body.scopeKey}`;
  const previous = (await storage.get<ContextMessage[]>(key)) ?? [];
  const { prior, preceding, next } = applyTranscriptPush(previous, body.message, body.limit ?? 20);
  await storage.put(key, next);
  return Response.json({ ok: true, prior, preceding });
}
