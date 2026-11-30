import type { AppDeps } from "./deps.js";
import { readLimitedBytes } from "./http.js";
import { journalEnabled } from "./journal.js";
import { TEST_NAMES, TEST_SUITE } from "./test-workspace-protocol.js";
import { workspaceAddress, longTestWorkspaceIntent, testWorkspaceIntent } from "./workspace-language.js";
import { workspaceChat, workspaceOwner } from "./workspace.js";
import type { WakeEvent } from "./types.js";

export const TEST_WORKSPACE_COMMAND = "naomi:test:workspace";
export const LONG_TEST_WORKSPACE_COMMAND = "naomi:test:workspace:long";
export const TEST_REPORT_NAME = "naomi-test-report.txt";

export function testWorkspaceAllowed(
  deps: AppDeps, type: string, chatId: string, userId: string | null, text: string, long: boolean,
): boolean {
  const { config } = deps;
  const { addressee } = workspaceAddress(text);
  const enabled = long ? deps.runLongTestWorkspace && journalEnabled(deps) : deps.runTestWorkspace;
  return Boolean(enabled && config.openaiModel && config.testWorkspaceChatId === chatId &&
    (type === "group" || type === "supergroup") && workspaceChat(config, type, chatId, userId) &&
    workspaceOwner(config, userId) && addressee &&
    ["наоми", "naomi", "@" + config.telegramBotUsername.toLowerCase()].includes(addressee) &&
    (long ? longTestWorkspaceIntent(text) : testWorkspaceIntent(text)));
}

export function testWorkspaceWakeAllowed(deps: AppDeps, wake: WakeEvent, long: boolean): boolean {
  return !wake.batch && !wake.message.forward_origin && Date.parse(wake.reply.expires_at) > deps.now() &&
    testWorkspaceAllowed(deps, wake.chat.type, wake.chat.id, wake.from?.id ?? null, wake.message.text, long);
}

export async function answerTestWorkspace(deps: AppDeps, long: boolean) {
  const run = long ? deps.runLongTestWorkspace : deps.runTestWorkspace;
  if (!run) return null;
  const request = long ? "Запустить длительную проверку в отдельной рабочей среде Наоми."
    : "Запустить тесты в отдельной рабочей среде Наоми.";
  const unavailable = { request, summary: "Не получила отчёт из отдельной рабочей среды.",
    reply: "Не получила отчёт из тестовой среды. Попробуй запустить тесты ещё раз.", file: undefined };
  try {
    const response = await run();
    if (!response.ok) {
      await response.body?.cancel();
      return unavailable;
    }
    const body = await readLimitedBytes(response, 1024);
    if (!body.ok) return unavailable;
    const report = JSON.parse(new TextDecoder().decode(body.bytes)) as { suite?: unknown; run?: unknown; results?: unknown } | null;
    if (report?.suite !== TEST_SUITE || typeof report.run !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(report.run) ||
        !Array.isArray(report.results) || report.results.length !== TEST_NAMES.length ||
        !report.results.every((value: unknown) => typeof value === "boolean")) return unavailable;
    const results = report.results;
    const passed = results.filter((value: boolean) => value).length;
    const summary = `В отдельной рабочей среде прошли ${passed} из ${TEST_NAMES.length} тестов. Отправила отчёт. Прогон ${report.run}.`;
    const reportText = [`Набор: ${TEST_SUITE}`, `Прогон: ${report.run}`,
      ...TEST_NAMES.map((name, i) => `${results[i] ? "PASS" : "FAIL"} — ${name}`), summary, ""].join("\n");
    return { request, summary, reply: "Тестовая среда Наоми\n" + summary,
      file: new TextEncoder().encode(reportText).buffer };
  } catch {
    return unavailable;
  }
}
