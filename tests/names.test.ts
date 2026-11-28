import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { classifyAddress } from "../src/core/address.js";
import { loadConfig } from "../src/core/config.js";
import { parseWakeNames, textHasWakeName } from "../src/core/names.js";
import { SCHEMA_VERSION } from "../src/core/types.js";
import type { TelegramMessage } from "../src/core/types.js";
import { createTestApp, groupUpdate, postUpdate, testEnv } from "./helpers.js";

function names(raw: string) {
  const problems: string[] = [];
  return { names: parseWakeNames(raw, problems, "WAKE_NAMES"), problems };
}

function group(text: string, extra: Partial<TelegramMessage> = {}): TelegramMessage {
  return {
    message_id: 1,
    text,
    chat: { id: -500, type: "supergroup" },
    ...extra,
  };
}

describe("wake names", () => {
  const helen = loadConfig({
    ...testEnv(),
    WAKE_NAMES: "Хелен",
    WAKE_ALL_NAMES: "все,девочки,команда",
  });
  const ember = loadConfig({ ...testEnv(), WAKE_NAMES: "Эмбер" });
  const liana = loadConfig({ ...testEnv(), WAKE_NAMES: "Лиана" });

  it("matches a nominative and its case forms, and ignores a longer word", () => {
    for (const text of ["Хелен, ты тут?", "хелен", "ХЕЛЕН", "к Хелене", "Хелена!"]) {
      expect(classifyAddress(group(text), helen).how, text).toBe("name");
    }
    for (const text of ["Эмбер, ты тут?", "эмберу", "об Эмбере", "Эмбера"]) {
      expect(classifyAddress(group(text), ember).how, text).toBe("name");
    }
    for (const text of ["Лиана", "Лиане", "Лиану", "Лианой", "Лианою", "с Лианы"]) {
      expect(classifyAddress(group(text), liana).how, text).toBe("name");
    }
    expect(classifyAddress(group("Хеленский район"), helen).addressed).toBe(false);
    expect(classifyAddress(group("это Эмбертон"), ember).addressed).toBe(false);
    expect(classifyAddress(group("нехелен"), helen).addressed).toBe(false);
    expect(classifyAddress(group("Хелен2"), helen).addressed).toBe(false);
  });

  it("wakes only the named bot, and a listed group word wakes this one", () => {
    expect(classifyAddress(group("Лиана и Эмбер, посмотрите"), helen).addressed).toBe(false);
    expect(classifyAddress(group("Лиана и Эмбер, посмотрите"), ember).how).toBe("name");
    expect(classifyAddress(group("Лиана и Эмбер, посмотрите"), liana).how).toBe("name");
    for (const text of ["все, вы тут?", "Все", "девочки", "скажу команде"]) {
      expect(classifyAddress(group(text), helen).how, text).toBe("name");
    }
    expect(classifyAddress(group("всегда так"), helen).addressed).toBe(false);
    expect(classifyAddress(group("вовсе нет"), helen).addressed).toBe(false);
    expect(classifyAddress(group("всем привет"), helen).addressed).toBe(false);
  });

  it("folds ё, keeps exact and stem markers, and does not inflect a Latin name", () => {
    const alyona = names("Алёна");
    expect(textHasWakeName("Алену позови", alyona.names)).toBe(true);
    expect(textHasWakeName("алёна", alyona.names)).toBe(true);

    const exact = names("команда=");
    expect(textHasWakeName("команда", exact.names)).toBe(true);
    expect(textHasWakeName("команду", exact.names)).toBe(false);

    const stem = names("девочк*");
    expect(textHasWakeName("девочкам", stem.names)).toBe(true);
    expect(textHasWakeName("девочками", stem.names)).toBe(true);
    expect(textHasWakeName("девочек", stem.names)).toBe(false);
    expect(textHasWakeName("девочек", names("девочек").names)).toBe(true);

    const helenLatin = names("Helen");
    expect(textHasWakeName("Helen", helenLatin.names)).toBe(true);
    expect(textHasWakeName("Helena", helenLatin.names)).toBe(false);

    const yana = names("Яна");
    expect(textHasWakeName("Яна", yana.names)).toBe(true);
    expect(textHasWakeName("Яну", yana.names)).toBe(false);
  });

  it("reports a bad entry and still keeps the good ones", () => {
    const parsed = names("Хелен, !!!, аб*");
    expect(parsed.problems).toEqual(["WAKE_NAMES"]);
    expect(textHasWakeName("Хелена", parsed.names)).toBe(true);
    const alphabet = "абвгдежзиклмнопрстуфхцчшщыэюя";
    const tooMany = names(Array.from({ length: 33 }, (_, i) => {
      const a = alphabet[i % alphabet.length] ?? "а";
      const b = alphabet[Math.floor(i / alphabet.length)] ?? "а";
      return `Им${a}${b}я`;
    }).join(","));
    expect(tooMany.problems).toEqual(["WAKE_NAMES"]);
    expect(names("").problems).toEqual([]);
    expect(loadConfig(testEnv()).problems).not.toContain("WAKE_NAMES");
  });

  it("leaves private, command, mention, and reply ahead of a spoken name", () => {
    expect(classifyAddress(group("Хелен", { chat: { id: 42, type: "private" } }), helen).how).toBe("private");
    expect(classifyAddress(group("/ask Хелен", {
      entities: [{ type: "bot_command", offset: 0, length: 4 }],
    }), helen).how).toBe("command");
    expect(classifyAddress(group("@testbot Хелен", {
      entities: [{ type: "mention", offset: 0, length: 8 }],
    }), helen).how).toBe("mention");
    expect(classifyAddress(group("Хелен", {
      reply_to_message: {
        message_id: 8,
        text: "earlier",
        chat: { id: -500, type: "supergroup" },
        from: { id: 999, is_bot: true, username: "testbot" },
      },
    }), helen).how).toBe("reply");
  });

  it("forwards a group name wake and stays quiet for everyone else", async () => {
    const app = createTestApp({ env: testEnv({ WAKE_NAMES: "Хелен", WAKE_ALL_NAMES: "девочки" }) });
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "просто болтаем", updateId: 1 }));
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Эмбер, ты тут?", updateId: 2 }));
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "Хелен посмотри это", updateId: 3 }));
    await postUpdate(app.deps, app.tasks, groupUpdate({ text: "девочки", updateId: 4 }));
    const bodies = app.calls
      .filter((call) => call.url.startsWith("https://grok.example/hook"))
      .map((call) => call.body as { addressed_how: string; message: { text: string }; short_term: { text: string }[] });
    expect(bodies.map((body) => body.addressed_how)).toEqual(["name", "name"]);
    expect(bodies[0]?.message.text).toBe("Хелен посмотри это");
    expect(bodies[0]?.short_term.map((item) => item.text)).toEqual(["просто болтаем", "Эмбер, ты тут?"]);
    expect(bodies[1]?.message.text).toBe("девочки");
  });
});

describe("wake schema", () => {
  it("allows addressed_how name", () => {
    const schema = JSON.parse(readFileSync(new URL(`../schema/wake-event.v${SCHEMA_VERSION}.json`, import.meta.url), "utf8")) as {
      properties: { addressed_how: { enum: string[] } };
    };
    expect(schema.properties.addressed_how.enum).toContain("name");
  });
});
