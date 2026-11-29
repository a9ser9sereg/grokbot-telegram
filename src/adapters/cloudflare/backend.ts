import type { BurstClaim, BurstOutcome } from "../../core/burst.js";
import type { ContextMessage } from "../../core/types.js";
import { chatIdFromRateKey, chatIdFromScope, normalizeSendRecord, type Store } from "../../core/store.js";
import { normalizeScope, type TypingController } from "../../core/typing.js";

export interface DoId {
  toString(): string;
}

export interface DoNamespace {
  idFromName(name: string): DoId;
  get(id: DoId): {
    fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
  };
}

async function call(namespace: DoNamespace, name: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const stub = namespace.get(namespace.idFromName(name));
  const response = await stub.fetch("https://session.internal/op", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`durable_object_${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

function chatObjectName(chatId: string): string {
  return `chat:${chatId}`;
}

export function createDurableBackend(namespace: DoNamespace): { store: Store; typing: TypingController } {
  const store: Store = {
    async claimUpdate(updateId, now, ttlMs) {
      const result = await call(namespace, "dedupe", { op: "claim", updateId, now, ttlMs });
      return result.status === "duplicate" ? "duplicate" : "new";
    },
    async releaseUpdate(updateId) {
      await call(namespace, "dedupe", { op: "release", updateId });
    },
    async claimMessage(chatId, messageId, now, ttlMs) {
      // The chat's object serializes claims for its messages, so concurrent deliveries get one "new".
      const result = await call(namespace, chatObjectName(chatId), { op: "msg.claim", messageId, now, ttlMs });
      return result.status === "new" ? "new" : "duplicate";
    },
    async hitRate(bucketKey, now, windowMs, max) {
      const chatId = chatIdFromRateKey(bucketKey);
      const result = await call(namespace, chatObjectName(chatId), {
        op: "rate",
        bucketKey,
        now,
        windowMs,
        max,
      });
      return {
        allowed: result.allowed === true,
        count: typeof result.count === "number" ? result.count : 0,
      };
    },
    async pushContext(scope, message, limit) {
      const result = await call(namespace, chatObjectName(chatIdFromScope(scope)), {
        op: "context",
        scopeKey: scope,
        message,
        limit,
      });
      return Array.isArray(result.prior) ? (result.prior as ContextMessage[]) : [];
    },
    async replaceContextVoice(scope, messageId, fileId, text) {
      await call(namespace, chatObjectName(chatIdFromScope(scope)), {
        op: "context.voice", scopeKey: scope, messageId, fileId, text,
      });
    },
    async readContext(scope) {
      const result = await call(namespace, chatObjectName(chatIdFromScope(scope)), {
        op: "context",
        scopeKey: scope,
        limit: 20,
      });
      return Array.isArray(result.prior) ? result.prior as ContextMessage[] : [];
    },
    async contextFloor(chatId) {
      const result = await call(namespace, chatObjectName(chatId), { op: "context.floor" });
      return typeof result.floor === "number" ? result.floor : 0;
    },
    async getTyping(scope) {
      const result = await call(namespace, chatObjectName(chatIdFromScope(scope)), {
        op: "typing.get",
        scopeKey: scope,
      });
      return normalizeScope(result.scope);
    },
    async setTyping(key, scope) {
      await call(namespace, chatObjectName(chatIdFromScope(key)), {
        op: "typing.set",
        scopeKey: key,
        scope,
      });
    },
    async closeWake(wakeId, now, ttlMs) {
      await call(namespace, "dedupe", { op: "wake.close", wakeId, now, ttlMs });
    },
    async isWakeClosed(wakeId, now) {
      const result = await call(namespace, "dedupe", { op: "wake.closed", wakeId, now });
      return result.closed === true;
    },
    async claimSend(key, now, ttlMs) {
      const result = await call(namespace, "dedupe", { op: "send.claim", sendKey: key, now, ttlMs });
      if (result.claimed === true) return null;
      return normalizeSendRecord(result.record) ?? { state: "pending", message_ids: [] };
    },
    async readSend(key, now) {
      const result = await call(namespace, "dedupe", { op: "send.read", sendKey: key, now });
      return normalizeSendRecord(result.record);
    },
    async finishSend(key, record, now, ttlMs) {
      await call(namespace, "dedupe", { op: "send.finish", sendKey: key, record, now, ttlMs });
    },
    async releaseSend(key) {
      await call(namespace, "dedupe", { op: "send.release", sendKey: key });
    },
    async burstAdd(scope, join, now, config, ids) {
      const result = await call(namespace, chatObjectName(chatIdFromScope(scope)), {
        op: "burst.add",
        scopeKey: scope,
        join,
        now,
        burstConfig: config,
        ids,
      });
      if (!result.outcome || typeof result.outcome !== "object") throw new Error("burst_add_failed");
      return result.outcome as BurstOutcome;
    },
    async burstClaim(scope, burstId, now) {
      const result = await call(namespace, chatObjectName(chatIdFromScope(scope)), {
        op: "burst.claim",
        scopeKey: scope,
        burstId,
        now,
      });
      const claim = result.claim as BurstClaim | undefined;
      return claim && typeof claim === "object" && "kind" in claim ? claim : { kind: "gone" };
    },
    async resetChat(chatId, messageId) {
      const result = await call(namespace, chatObjectName(chatId), { op: "chat.reset", chatId, messageId });
      return {
        cancelledWakeIds: Array.isArray(result.cancelledWakeIds)
          ? result.cancelledWakeIds.filter((id): id is string => typeof id === "string")
          : [],
      };
    },
  };

  // The chat's Durable Object owns typing state, the reaction, and the alarm, so they survive eviction.
  const typing: TypingController = {
    async start(input) {
      await call(namespace, chatObjectName(input.chatId), { op: "typing.start", start: input });
    },
    async stop(scope, wakeId) {
      const result = await call(namespace, chatObjectName(chatIdFromScope(scope)), {
        op: "typing.stop",
        scopeKey: scope,
        wakeId,
      });
      return { stopped: result.stopped === true, reason: result.stopped === true ? "stopped" : "none" };
    },
    async touch(scope, wakeId) {
      const result = await call(namespace, chatObjectName(chatIdFromScope(scope)), {
        op: "typing.touch",
        scopeKey: scope,
        wakeId,
      });
      return { active: result.active === true, extended: result.extended === true };
    },
  };

  return { store, typing };
}
