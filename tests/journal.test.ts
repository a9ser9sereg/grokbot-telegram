import { expect, it } from "vitest";
import { writeDeliveredJournal, writeJournal, type JournalEntry } from "../src/core/journal.js";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, NOW, postUpdate, testEnv } from "./helpers.js";

const url = "https://api.github.com/repos/example/private-vault";
const path = `${url}/contents/claude-log-2026-11-29.md`;
const entry: JournalEntry = {
  wakeId: "bcf25029-e272-4da7-a72a-b41f2760c989",
  answeredAt: Date.parse("2026-11-28T22:14:00Z"),
  request: "Проверить сроки",
  summary: "Уточнила исходную дату",
};
const vault = { VAULT_GITHUB_REPO: "example/private-vault", VAULT_GITHUB_TOKEN: "test-vault-token" };
const repo = { private: true, full_name: "example/private-vault" };

function githubFile(text: string, sha: string): Response {
  return Response.json({ type: "file", encoding: "base64", sha, content: Buffer.from(text).toString("base64") });
}

it("appends once to the Moscow diary, preserving parallel changes and the exact prior contents", async () => {
  let current = "Ручная запись  \n";
  let sha = "old";
  let puts = 0;
  const mock = createFetchMock(call => {
    if (call.url === url) return Response.json(repo);
    if (call.url === `${path}?ref=main`) return githubFile(current, sha);
    expect(call.url).toBe(path);
    expect(call.method).toBe("PUT");
    puts++;
    if (puts === 1) {
      current += "Параллельная запись\n";
      sha = "parallel";
      return new Response(null, { status: 409 });
    }
    const body = call.body as { branch: string; sha: string; content: string };
    expect(body).toMatchObject({ branch: "main", sha: "parallel" });
    current = Buffer.from(body.content, "base64").toString();
    sha = "written";
    return Response.json({});
  });
  const { deps } = createTestApp({ env: testEnv(vault), fetchImpl: mock.fetchImpl });
  expect(await writeJournal(deps, entry)).toBe("saved");
  expect(await writeJournal(deps, entry)).toBe("saved");
  expect(puts).toBe(2);
  expect(current).toMatch(/^Ручная запись {2}\nПараллельная запись\n/);
  expect(current).toContain("## 01:14");
  expect(current.match(/\*\*Наоми:\*\*/g)).toHaveLength(1);
});

it.each([["repository", 1], ["read", 2], ["write", 3]] as const)("rejects a GitHub redirect during %s", async (stage, count) => {
  const redirect = Response.redirect("https://example.net/redirected", 307);
  const mock = createFetchMock(call => {
    expect(call.redirect).toBe("manual");
    if (call.url === url) return stage === "repository" ? redirect : Response.json(repo);
    if (call.method === "GET") return stage === "read" ? redirect : githubFile("Previous entry", "sha");
    return redirect;
  });
  const { deps } = createTestApp({ env: testEnv(vault), fetchImpl: mock.fetchImpl });
  expect(await writeJournal(deps, entry)).toBe("rejected");
  const expected = [["GET", url], ["GET", `${path}?ref=main`], ["PUT", path]];
  expect(mock.calls.map(call => [call.method, call.url]))
    .toEqual(expected.slice(0, count));
});

it("does not send diary content to a public repository", async () => {
  const mock = createFetchMock(() => Response.json({ ...repo, private: false }));
  const { deps } = createTestApp({ env: testEnv(vault), fetchImpl: mock.fetchImpl });
  expect(await writeJournal(deps, entry)).toBe("rejected");
  expect(mock.calls.map(call => [call.method, call.url])).toEqual([["GET", url]]);
});

it.each([[42, true], [42, false], [43, true]] as const)(
  "saves only a delivered owner answer (sender=%s delivered=%s)", async (userId, delivered) => {
    const mock = createFetchMock(call => {
      if (call.url.endsWith("/responses")) {
        const result = userId === 42
          ? JSON.stringify({ reply: "Ответ.", request: "Проверить сроки", summary: "Сверила сроки. test-vault-token" })
          : "Ответ.";
        return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: result }] }] });
      }
      if (call.url.endsWith("/sendMessage") && !delivered) {
        return Response.json({ ok: false, description: "Bad Request" }, { status: 400 });
      }
      return defaultResponse(call, 1);
    });
    const app = createTestApp({ env: testEnv({ ...vault, OPENAI_MODEL: "model", OPENAI_API_KEY: "key",
      WAKE_NAMES: "Наоми", WAKE_ON_ANY_FROM: "42" }), fetchImpl: mock.fetchImpl });
    const journal: JournalEntry[] = [];
    app.deps.enqueueJournal = async item => { journal.push(item); };
    const update = groupUpdate({ text: "Наоми, проверь сроки.", userId });
    await postUpdate(app.deps, app.tasks, update);
    await postUpdate(app.deps, app.tasks, update);
    if (userId === 42) {
      expect(journal).toHaveLength(1);
      expect(journal[0]).toMatchObject({ request: "Проверить сроки", summary: "Сверила сроки. [скрыто]" });
      const result = await writeDeliveredJournal(app.deps, journal[0]!);
      expect(result).toBe(delivered ? "retry" : "no_delivery_receipt");
      expect(mock.calls.filter(call => call.url === url)).toHaveLength(delivered ? 1 : 0);
    } else {
      expect(journal).toEqual([]);
    }
  },
);

it("requeues a delivered summary when enqueue and its first GitHub fallback both fail", async () => {
  let delivered = false;
  let queued = 0;
  const entries: JournalEntry[] = [];
  const mock = createFetchMock(call => {
    if (call.url.endsWith("/responses")) return Response.json({
      output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({
        reply: "Ответ.", request: "Сверить сроки", summary: "Сроки сверены.",
      }) }] }],
    });
    if (call.url === url) return new Response(null, { status: 503 });
    if (call.url.endsWith("/sendMessage")) delivered = true;
    return defaultResponse(call, 1);
  });
  const app = createTestApp({ env: testEnv({
    ...vault, OPENAI_MODEL: "model", OPENAI_API_KEY: "key", WAKE_NAMES: "Наоми", WAKE_ON_ANY_FROM: "42",
  }), fetchImpl: mock.fetchImpl });
  app.deps.enqueueJournal = async item => {
    if (++queued === 1) throw new Error("temporary queue failure");
    expect(delivered).toBe(true);
    entries.push(item);
  };
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Наоми, сверь сроки." }));
  expect(entries).toHaveLength(1);
  expect(await app.deps.store.readSend(`${entries[0]!.wakeId}:final`, NOW)).toMatchObject({ state: "sent" });
});

it("deduplicates all delivery paths on the Moscow day of the Telegram receipt", async () => {
  const queuedBeforeMidnight = { ...entry, answeredAt: Date.parse("2026-11-28T20:59:59Z") };
  let text = "";
  let writes = 0;
  const mock = createFetchMock(call => {
    if (call.url === url) return Response.json(repo);
    if (call.method === "GET") {
      expect(call.url).toBe(`${path}?ref=main`);
      return writes ? githubFile(text, "sha") : new Response(null, { status: 404 });
    }
    expect(call.url).toBe(path);
    text = Buffer.from((call.body as { content: string }).content, "base64").toString();
    writes++;
    return Response.json({});
  });
  const { deps } = createTestApp({ env: testEnv(vault), fetchImpl: mock.fetchImpl });
  await deps.store.finishSend(`${entry.wakeId}:final`, {
    state: "sent", message_ids: [12], sent_at: Date.parse("2026-11-28T21:00:00Z"),
  }, NOW, 500);
  expect(await writeDeliveredJournal(deps, queuedBeforeMidnight)).toBe("saved");
  expect(await writeDeliveredJournal(deps, entry)).toBe("saved");
  expect(writes).toBe(1);
  expect(text).toContain("## 00:00");
});
