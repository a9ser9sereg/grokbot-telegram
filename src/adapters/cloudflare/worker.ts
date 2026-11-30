import { buildDeps, type AppDeps } from "../../core/deps.js";
import { handleHealth, handleRequest } from "../../core/handler.js";
import { finishForward } from "../../core/inbound.js";
import { writeDeliveredJournal, type JournalEntry } from "../../core/journal.js";
import { answerWithOpenAI } from "../../core/openai.js";
import { LONG_TEST_WORKSPACE_COMMAND } from "../../core/test-workspace.js";
import type { WakeEvent } from "../../core/types.js";
import { json } from "../../core/http.js";
import { createDurableBackend, type DoNamespace } from "./backend.js";
import { ChatSession } from "./session.js";
import { createDurableTranscript, SharedTranscript } from "./transcript.js";

export { ChatSession, SharedTranscript };

type QueueWork = WakeEvent | { journal: JournalEntry };

export interface CfEnv extends Record<string, unknown> {
  CHAT_SESSION?: DoNamespace;
  /** Shared transcript. Not the SHARED_TRANSCRIPT env flag. See wrangler.toml. */
  TRANSCRIPT?: DoNamespace;
  TEST_WORKSPACE?: { fetch(request: Request): Promise<Response> };
  LONG_TASK_QUEUE?: { send(work: WakeEvent): Promise<void> };
  OPENAI_QUEUE?: { send(work: QueueWork): Promise<void> };
}

export interface CfContext {
  waitUntil(promise: Promise<unknown>): void;
}

function stringEnv(env: CfEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

export async function handleCloudflare(request: Request, env: CfEnv, ctx: CfContext): Promise<Response> {
  const record = stringEnv(env);
  const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
  if (!env.CHAT_SESSION) {
    const deps = buildDeps({ env: record, typingMode: "once", waitUntil });
    noteMissingTranscript(deps, env);
    const url = new URL(request.url);
    if ((request.method === "GET" || request.method === "HEAD") && (url.pathname === "/healthz" || url.pathname.endsWith("/healthz"))) {
      return handleHealth(deps);
    }
    return json(503, { ok: false, error: "durable_object_not_configured" });
  }
  return handleRequest(request, cloudflareDeps(env, waitUntil, env.CHAT_SESSION));
}

function cloudflareDeps(env: CfEnv, waitUntil: CfContext["waitUntil"], session: DoNamespace): AppDeps {
  const backend = createDurableBackend(session);
  const queue = env.OPENAI_QUEUE;
  const runner = env.TEST_WORKSPACE;
  const longTasks = env.LONG_TASK_QUEUE;
  const deps = buildDeps({
    env: stringEnv(env),
    store: backend.store,
    typing: backend.typing,
    transcript: env.TRANSCRIPT ? createDurableTranscript(env.TRANSCRIPT) : null,
    waitUntil,
    runTestWorkspace: runner ? () => runner.fetch(new Request("https://test-workspace.internal/run", { method: "POST" })) : undefined,
    runLongTestWorkspace: runner && longTasks
      ? () => runner.fetch(new Request("https://test-workspace.internal/run-long", { method: "POST" }))
      : undefined,
    enqueueOpenAI: queue ? wake => wake.command === LONG_TEST_WORKSPACE_COMMAND && longTasks
      ? longTasks.send(wake)
      : queue.send(wake) : undefined,
    enqueueJournal: queue ? journal => queue.send({ journal }) : undefined,
  });
  noteMissingTranscript(deps, env);
  if (deps.config.testWorkspaceChatId && !runner) deps.config.problems.push("TEST_WORKSPACE");
  if (deps.config.openaiModel && !queue) deps.config.problems.push("OPENAI_QUEUE");
  return deps;
}

/** The flag is on, but this Worker has no TRANSCRIPT binding to share. */
function noteMissingTranscript(deps: AppDeps, env: CfEnv): void {
  if (deps.config.sharedTranscript && !env.TRANSCRIPT) deps.config.problems.push("SHARED_TRANSCRIPT");
}

const worker = {
  async queue(batch: { messages: readonly { body: QueueWork; retry(options: { delaySeconds: number }): void }[] }, env: CfEnv, ctx: CfContext): Promise<void> {
    if (!env.CHAT_SESSION) throw new Error("durable_object_not_configured");
    const deps = cloudflareDeps(env, promise => ctx.waitUntil(promise), env.CHAT_SESSION);
    for (const message of batch.messages) {
      if ("journal" in message.body) {
        const status = await writeDeliveredJournal(deps, message.body.journal);
        if (status === "retry") message.retry({ delaySeconds: 30 });
        deps.log({ event: "journal", status });
        continue;
      }
      const wake = message.body;
      const now = deps.now();
      const ttl = Date.parse(wake.reply.expires_at) - now;
      if (ttl <= 0 || await deps.store.isWakeClosed(wake.reply.wake_id, now)) continue;
      // Queues deliver at least once. Claim this wake before calling OpenAI.
      const previous = await deps.store.claimSend(`openai:${wake.reply.wake_id}`, now, ttl);
      if (previous) continue;
      await finishForward(deps, wake, await answerWithOpenAI(deps, wake));
    }
  },
  fetch(request: Request, env: CfEnv, ctx: CfContext): Promise<Response> {
    return handleCloudflare(request, env, ctx);
  },
};

export default worker;
