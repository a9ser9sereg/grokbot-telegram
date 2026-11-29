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
    async reset(scopeKey, floorMessageId) {
      const stub = namespace.get(namespace.idFromName(transcriptObjectName(scopeKey)));
      const response = await stub.fetch("https://transcript.internal/op", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "transcript.reset", scopeKey, floor: floorMessageId }),
      });
      if (!response.ok) throw new Error(`durable_object_${response.status}`);
      const result = (await response.json()) as { applied?: unknown };
      return { applied: result.applied === true };
    },
  };
}

function normalizeList(value: unknown): TranscriptEntry[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => normalizeTranscriptMessage(item))
    .filter((item): item is TranscriptEntry => item !== null);
}

const FLOOR_KEY = "floor";

export async function handleTranscriptFetch(storage: DoStorage, request: Request): Promise<Response> {
  type Body = { op?: string; scopeKey?: string; message?: ContextMessage; limit?: number; floor?: number };
  let body: Body;
  try {
    body = (await request.json()) as Body;
  } catch {
    return Response.json({ ok: false, error: "bad_json" }, { status: 400 });
  }
  if (typeof body.scopeKey !== "string") return Response.json({ ok: false, error: "unknown_op" }, { status: 400 });
  if (body.op === "transcript.reset") return resetTranscript(storage, body.scopeKey, body.floor);
  if (body.op !== "transcript.push" || !body.message) {
    return Response.json({ ok: false, error: "unknown_op" }, { status: 400 });
  }
  const floor = (await storage.get<number>(FLOOR_KEY)) ?? 0;
  if (!afterFloor(body.message, floor)) {
    // A late delivery of something older than the owner's reset.
    return Response.json({ ok: true, prior: [], preceding: [] });
  }
  const key = `t:${body.scopeKey}`;
  const previous = ((await storage.get<ContextMessage[]>(key)) ?? [])
    .filter(item => afterFloor(item, floor));
  const { prior, preceding, next } = applyTranscriptPush(previous, body.message, body.limit ?? 20);
  await storage.put(key, next);
  return Response.json({ ok: true, prior, preceding });
}

/** One shard is one chat, so the floor is per chat and every topic's lines go. */
async function resetTranscript(storage: DoStorage, scopeKey: string, floor: number | undefined): Promise<Response> {
  if (typeof floor !== "number" || !Number.isSafeInteger(floor)) {
    return Response.json({ ok: false, error: "bad_floor" }, { status: 400 });
  }
  const current = (await storage.get<number>(FLOOR_KEY)) ?? 0;
  if (current >= floor) return Response.json({ ok: true, applied: false });
  await storage.put(FLOOR_KEY, floor);
  const chatId = chatIdFromScope(scopeKey);
  const lines = await storage.list<ContextMessage[]>({ prefix: `t:chat:${chatId}:thread:`, limit: 1000 });
  for (const [key, before] of lines) {
    const after = before.filter(item => afterFloor(item, floor));
    if (after.length === before.length) continue;
    if (after.length) await storage.put(key, after);
    else await storage.delete(key);
  }
  return Response.json({ ok: true, applied: true });
}

function afterFloor(message: ContextMessage, floor: number): boolean {
  return (message.in_reply_to_message_id ?? message.message_id) > floor;
}
