import { describe, expect, it } from "vitest";
import { createFetchMock, createTestApp, defaultResponse, dmUpdate, postUpdate, testEnv } from "./helpers.js";

const url = "https://storage.yandexcloud.net/example/egis/node/zos/delivery-status.json?X-Amz-Signature=synthetic";
const env = testEnv({ WAKE_ON_ANY_FROM: "42", NAOMI_MAIL_STATUS_URL: url });
const group = { due: "2026-12-03", both: 0,
  owner: { accepted: 1, attached: 1, pending: 0, failed: 0, stopped: 0 },
  deputy: { accepted: 0, attached: 0, pending: 1, failed: 0, stopped: 0 } };
const fixture = { v: 1, groups: [group] };

describe("private mail status", () => {
  it("reads only the configured aggregate and sends it once without OpenAI", async () => {
    const mock = createFetchMock(call => call.url === url ? Response.json(fixture) : defaultResponse(call, 1));
    const { deps, tasks } = createTestApp({ env, fetchImpl: mock.fetchImpl });
    const update = dmUpdate("/zos_status");
    expect((await postUpdate(deps, tasks, update)).status).toBe(200);
    expect((await postUpdate(deps, tasks, update)).status).toBe(200);
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]).toMatchObject({ url, method: "GET", redirect: "error" });
    expect(mock.calls[1].body).toMatchObject({ chat_id: "42",
      text: expect.stringMatching(/Тебе — почтовый сервер принял: 1, ЗОС во вложении: 1/) });
  });

  it("does not fetch for other users, group chats or forwarded copies", async () => {
    const mock = createFetchMock();
    const { deps, tasks } = createTestApp({ env, fetchImpl: mock.fetchImpl });
    await postUpdate(deps, tasks, dmUpdate("/zos_status", 1, { from: { id: 8 }, chat: { id: 8, type: "private" } }));
    await postUpdate(deps, tasks, dmUpdate("/zos_status", 2, { chat: { id: -500, type: "supergroup" } }));
    await postUpdate(deps, tasks, dmUpdate("/zos_status", 3, { forward_date: 1, forward_from: { id: 7 } }));
    expect(mock.calls).toHaveLength(0);
  });

  it("does not present malformed data or signed URL details", async () => {
    const mock = createFetchMock(call => call.url === url
      ? Response.json({ ...fixture, groups: [{ ...group, both: 2 }] })
      : defaultResponse(call, 1));
    const { deps, tasks } = createTestApp({ env, fetchImpl: mock.fetchImpl });
    await postUpdate(deps, tasks, dmUpdate("статус рассылки ЗОС"));
    expect(mock.calls[1].body).toMatchObject({ text: "Не удалось получить статусы рассылки «ЗОС без РВ»." });
  });
});
