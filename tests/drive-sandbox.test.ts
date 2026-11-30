import { generateKeyPairSync, verify } from "node:crypto";
import { expect, it } from "vitest";
import { handleHealth } from "../src/core/handler.js";
import { scopeKey } from "../src/core/store.js";
import { createFetchMock, createTestApp, defaultResponse, groupUpdate, NOW, postUpdate, testEnv } from "./helpers.js";

const folderId = "sandbox-folder";
const sourceId = "sandbox-source";
const copyId = "sandbox-copy";
const sourceText = "Маяк: янтарный.\nКонтрольная строка.\n";
const newText = sourceText.replace("янтарный", "лазурный");
const read = "Наоми, прочитай исходник в Google Drive.";
const edit = 'Наоми, замени в копии в Google Drive "янтарный" на "лазурный" и пришли ссылку.';
const link = (id: string) => "https://docs.google.com/document/d/" + id + "/edit";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  OPENAI_MODEL: "model",
  OPENAI_API_KEY: "model-key",
  WAKE_ON_ANY_FROM: "42",
  ALLOWLIST_CHAT_IDS: "-500,-501",
  BATCH_WINDOW_SECONDS: "4",
  NAOMI_DRIVE_ENABLED: "true",
  NAOMI_DRIVE_CHAT_ID: "-500",
  NAOMI_DRIVE_FOLDER_ID: folderId,
  NAOMI_DRIVE_SOURCE_ID: sourceId,
  NAOMI_DRIVE_COPY_ID: copyId,
  NAOMI_DRIVE_SERVICE_ACCOUNT: JSON.stringify({
    type: "service_account", client_email: "fixture@sample.iam.gserviceaccount.com",
    private_key: privateKey.export({ format: "pem", type: "pkcs8" }),
  }),
  VAULT_GITHUB_REPO: "example/vault",
  VAULT_GITHUB_TOKEN: "vault-token",
};

function sandbox(options: { copyParent?: string; sourceWritable?: boolean; conflict?: boolean; mutatedSource?: boolean;
  disable?: boolean; failDelivery?: boolean; noJournal?: boolean; folderWritable?: boolean; expireOnRead?: boolean; hasSuggestion?: boolean; hasHeaders?: boolean; invalidKey?: boolean; suggestedFormat?: boolean; suggestedTabStyle?: boolean; retryDelivery?: boolean } = {}) {
  let copyText = sourceText;
  let sourceChecks = 0;
  let journal = "";
  let attempts = 0;
  let now = NOW;
  const mock = createFetchMock(call => {
    if (call.url === "https://oauth2.googleapis.com/token") {
      const payload = call.body as URLSearchParams;
      const [header, claims, signature] = payload.get("assertion")!.split(".");
      expect(verify("RSA-SHA256", Buffer.from(header + "." + claims), publicKey, Buffer.from(signature!, "base64url"))).toBe(true);
      expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({
        aud: call.url, iss: "fixture@sample.iam.gserviceaccount.com",
        scope: "https://www.googleapis.com/auth/drive.metadata.readonly https://www.googleapis.com/auth/documents",
      });
      expect(call.redirect).toBe("manual");
      return Response.json({ access_token: "fixture-token" });
    }
    const url = new URL(call.url);
    const id = url.pathname.split("/").at(-1);
    if (url.host === "www.googleapis.com") {
      if (id === folderId) return Response.json({
        id, mimeType: "application/vnd.google-apps.folder", trashed: false,
        capabilities: { canEdit: Boolean(options.folderWritable) },
      });
      const isCopy = id === copyId;
      if (!isCopy) sourceChecks += 1;
      expect(call.headers.authorization).toBe("Bearer fixture-token");
      return Response.json({
        id, parents: [isCopy ? options.copyParent ?? folderId : folderId],
        mimeType: "application/vnd.google-apps.document", trashed: false, webViewLink: link(id!) + "?usp=drivesdk#unused",
        version: isCopy && copyText === newText || options.mutatedSource && !isCopy && sourceChecks > 1 ? "2" : "1",
        capabilities: { canEdit: isCopy || Boolean(options.sourceWritable) },
      });
    }
    if (url.host === "docs.googleapis.com") {
      if (id === copyId + ":batchUpdate") {
        expect(call.body).toEqual({
          writeControl: { requiredRevisionId: "copy-revision" },
          requests: [{ replaceAllText: {
            containsText: { text: "янтарный", matchCase: true }, replaceText: "лазурный", tabsCriteria: { tabIds: ["t.0"] },
          } }],
        });
        if (options.conflict) return new Response(null, { status: 400 });
        copyText = newText;
        return Response.json({ replies: [{ replaceAllText: { occurrencesChanged: 1 } }] });
      }
      if (options.expireOnRead) now += 2000;
      expect(url.searchParams.get("includeTabsContent")).toBe("true");
      expect(url.searchParams.get("fields")).toContain("suggestedDocumentStyleChanges,suggestedNamedStylesChanges");
      expect(url.searchParams.get("suggestionsViewMode")).toBe(id === copyId ? "SUGGESTIONS_INLINE" : "PREVIEW_WITHOUT_SUGGESTIONS");
      return Response.json({
        documentId: id, ...(id === copyId ? { revisionId: "copy-revision" } : {}),
        tabs: [{
          tabProperties: { tabId: "t.0" },
          documentTab: {
            ...(options.hasHeaders ? { headers: { header1: { content: [] } } } : {}),
            ...(options.suggestedTabStyle && id === copyId ? { suggestedDocumentStyleChanges: { suggestion: {} } } : {}),
            body: { content: [{ sectionBreak: {} }, {
              paragraph: { elements: [{ textRun: {
                content: id === copyId ? copyText : sourceText,
                ...(options.hasSuggestion && id === copyId ? { suggestedInsertionIds: ["suggestion"] } : {}),
                ...(options.suggestedFormat && id === copyId ? { suggestedTextStyleChanges: { suggestion: {} } } : {}),
              } }] },
            }] },
          },
        }],
      });
    }
    if (call.url === "https://api.github.com/repos/example/vault") {
      return Response.json({ private: true, full_name: "example/vault" });
    }
    if (url.host === "api.github.com" && url.pathname.includes("/contents/")) {
      if (call.method === "PUT") {
        journal = Buffer.from((call.body as { content: string }).content, "base64").toString();
        return Response.json({});
      }
      return journal
        ? Response.json({ type: "file", encoding: "base64", sha: "sha", content: Buffer.from(journal).toString("base64") })
        : new Response(null, { status: 404 });
    }
    if (options.retryDelivery && call.url.endsWith("/sendMessage") && ++attempts === 1) {
      return Response.json({ ok: false, parameters: { retry_after: 2 } }, { status: 429 });
    }
    if (options.failDelivery && call.url.endsWith("/sendMessage")) {
      return Response.json({ ok: false }, { status: 400 });
    }
    return defaultResponse(call, mock.calls.length);
  });
  const app = createTestApp({ env: testEnv({
    ...env, ...(options.disable ? { NAOMI_DRIVE_ENABLED: "false" } : {}),
    ...(options.noJournal ? { VAULT_GITHUB_TOKEN: "" } : {}),
    ...(options.invalidKey ? { NAOMI_DRIVE_SERVICE_ACCOUNT: "{}" } : {}),
  }), fetchImpl: mock.fetchImpl, now: () => now, sleep: async milliseconds => { now += milliseconds; } });
  return { ...app, calls: mock.calls, copy: () => copyText, journal: () => journal,
    advance: (milliseconds: number) => { now += milliseconds; } };
}

it("reads and edits through the webhook, returns Drive links, and journals only delivered summaries", async () => {
  const app = sandbox();
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: read }));
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: edit, updateId: 2 }));
  await postUpdate(app.deps, app.tasks, groupUpdate({ text: edit, updateId: 3 }));
  expect(app.calls.filter(call => call.url.endsWith("/sendMessage")).map(call => call.body)).toMatchObject([
    { text: expect.stringContaining(sourceText.trimEnd() + "\n\n" + link(sourceId)) },
    { text: expect.stringContaining(link(copyId)) },
    { text: expect.stringContaining(link(copyId)) },
  ]);
  expect(JSON.stringify(app.calls.filter(call => call.url.endsWith("/sendMessage")))).not.toMatch(/drivesdk|#unused/);
  expect(app.copy()).toBe(newText);
  expect(app.calls.filter(call => call.url.includes(":batchUpdate"))).toHaveLength(1);
  expect(app.calls.some(call => call.url.includes("api.openai.com"))).toBe(false);
  expect(app.journal()).toContain("Подтвердила точечную правку отдельной копии");
  expect(app.journal()).toContain("Прочитала исходник");
  const context = await app.deps.store.readContext(scopeKey("-500", null));
  for (const value of [app.journal(), JSON.stringify(context)]) {
    expect(value).not.toMatch(/янтарный|лазурный|sandbox-source|sandbox-copy/);
  }
});

const stale = groupUpdate({ text: edit });
stale.message!.date = 1_699_996_000;

it.each([
  groupUpdate({ text: edit, userId: 43 }),
  groupUpdate({ text: edit, chatId: -501 }),
  groupUpdate({ text: edit, edited: true }),
  stale,
  groupUpdate({ text: edit, entities: [{ type: "blockquote", offset: 0, length: edit.length }] }),
  groupUpdate({ text: edit.replace("Наоми, ", "") }),
])("rejects unauthorized, stale or indirect requests", async message => {
  const app = sandbox();
  await postUpdate(app.deps, app.tasks, message);
  expect(app.calls.some(call => call.url.includes("googleapis.com"))).toBe(false);
});

it.each([
  { copyParent: "other-parent" }, { sourceWritable: true }, { mutatedSource: true },
  { disable: true }, { noJournal: true }, { folderWritable: true }, { hasSuggestion: true }, { hasHeaders: true }, { invalidKey: true }, { suggestedFormat: true }, { suggestedTabStyle: true },
])(
  "fails closed when configuration, rights or file state do not match the sandbox", async options => {
    const app = sandbox(options);
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: edit }));
    expect(app.calls.some(call => call.url.includes(":batchUpdate"))).toBe(false);
    expect(app.copy()).toBe(sourceText);
  },
);

it("does not report success on a stale copy revision and does not journal failed delivery", async () => {
  const failedWrite = sandbox({ conflict: true });
  await postUpdate(failedWrite.deps, failedWrite.tasks, groupUpdate({ text: edit }));
  expect(failedWrite.copy()).toBe(sourceText);
  expect(failedWrite.journal()).toContain("не подтверждена");
  const failedDelivery = sandbox({ failDelivery: true });
  await postUpdate(failedDelivery.deps, failedDelivery.tasks, groupUpdate({ text: read }));
  expect(failedDelivery.journal()).toBe("");
});

it("keeps the source body out of a reply if the request expires during the Drive read", async () => {
  const app = sandbox({ expireOnRead: true });
  const message = groupUpdate({ text: read });
  message.message!.date = NOW / 1000 - 1799;
  await postUpdate(app.deps, app.tasks, message);
  expect(app.calls.some(call => call.url.startsWith("https://docs.googleapis.com/"))).toBe(true);
  expect(JSON.stringify(app.calls.filter(call => call.url.endsWith("/sendMessage")))).not.toContain("янтарный");
  expect(app.journal()).toBe("");
});

it.each([read, edit])("rechecks expiry after the last durable-store wait", async text => {
  const app = sandbox();
  const message = groupUpdate({ text });
  message.message!.date = NOW / 1000 - 1799;
  const isWakeClosed = app.deps.store.isWakeClosed.bind(app.deps.store);
  let checks = 0;
  app.deps.store.isWakeClosed = async (...args) => {
    if (++checks === 2) app.advance(2000);
    return isWakeClosed(...args);
  };
  await postUpdate(app.deps, app.tasks, message);
  expect(app.calls.some(call => call.url.startsWith("https://docs.googleapis.com/"))).toBe(true);
  expect(app.calls.some(call => call.url.includes(":batchUpdate"))).toBe(false);
  expect(JSON.stringify(app.calls.filter(call => call.url.endsWith("/sendMessage")))).not.toContain("янтарный");
  expect(app.journal()).toBe("");
});

it("does not send Drive content if the final delivery claim crosses the deadline", async () => {
  const app = sandbox();
  const message = groupUpdate({ text: read });
  message.message!.date = NOW / 1000 - 1799;
  const claimSend = app.deps.store.claimSend.bind(app.deps.store);
  app.deps.store.claimSend = async (...args) => {
    if (args[0].endsWith(":final")) app.advance(2000);
    return claimSend(...args);
  };
  await postUpdate(app.deps, app.tasks, message);
  expect(app.calls.some(call => call.url.startsWith("https://docs.googleapis.com/"))).toBe(true);
  expect(JSON.stringify(app.calls.filter(call => call.url.endsWith("/sendMessage")))).not.toContain("янтарный");
  expect(app.journal()).toBe("");
});

it("reports an invalid RSA key as an unhealthy Drive configuration", async () => {
  const account = JSON.parse(env.NAOMI_DRIVE_SERVICE_ACCOUNT) as { private_key: string };
  account.private_key = "-----BEGIN PRIVATE KEY-----\n" + "A".repeat(1600) + "\n-----END PRIVATE KEY-----";
  const { deps } = createTestApp({ env: testEnv({ ...env, NAOMI_DRIVE_SERVICE_ACCOUNT: JSON.stringify(account) }) });
  const health = await handleHealth(deps);
  expect(await health.json()).toMatchObject({ ready: false, problems: ["NAOMI_DRIVE_SERVICE_ACCOUNT"] });
});

it("does not retry Drive text after Telegram's rate-limit wait crosses the deadline", async () => {
  const app = sandbox({ retryDelivery: true });
  const message = groupUpdate({ text: read });
  message.message!.date = NOW / 1000 - 1799;
  await postUpdate(app.deps, app.tasks, message);
  expect(app.calls.filter(call => call.url.endsWith("/sendMessage") &&
    JSON.stringify(call.body).includes("янтарный"))).toHaveLength(1);
  expect(app.journal()).toBe("");
});
