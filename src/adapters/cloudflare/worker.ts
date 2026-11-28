import { buildDeps, type AppDeps } from "../../core/deps.js";
import { handleHealth, handleRequest } from "../../core/handler.js";
import { json } from "../../core/http.js";
import { createDurableBackend, type DoNamespace } from "./backend.js";
import { ChatSession } from "./session.js";
import { createDurableTranscript, SharedTranscript } from "./transcript.js";

export { ChatSession, SharedTranscript };

export interface CfEnv extends Record<string, unknown> {
  CHAT_SESSION?: DoNamespace;
  /** Shared transcript. Not the SHARED_TRANSCRIPT env flag. See wrangler.toml. */
  TRANSCRIPT?: DoNamespace;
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
  const backend = createDurableBackend(env.CHAT_SESSION);
  const deps = buildDeps({
    env: record,
    store: backend.store,
    typing: backend.typing,
    transcript: env.TRANSCRIPT ? createDurableTranscript(env.TRANSCRIPT) : null,
    waitUntil,
  });
  noteMissingTranscript(deps, env);
  return handleRequest(request, deps);
}

/** The flag is on, but this Worker has no TRANSCRIPT binding to share. */
function noteMissingTranscript(deps: AppDeps, env: CfEnv): void {
  if (deps.config.sharedTranscript && !env.TRANSCRIPT) deps.config.problems.push("SHARED_TRANSCRIPT");
}

const worker = {
  fetch(request: Request, env: CfEnv, ctx: CfContext): Promise<Response> {
    return handleCloudflare(request, env, ctx);
  },
};

export default worker;
