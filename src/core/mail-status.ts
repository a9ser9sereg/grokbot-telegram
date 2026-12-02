import type { AppDeps } from "./deps.js";
import { readLimitedBytes } from "./http.js";

export function mailStatusRequest(text: string): boolean {
  return /^(?:\/zos_status|статус рассылки зос)$/iu.test(text.trim());
}

interface Counts {
  accepted: number;
  attached: number;
  pending: number;
  failed: number;
  stopped: number;
}

function counts(value: unknown): Counts | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const { accepted, attached, pending, failed, stopped } = row;
  if (typeof accepted !== "number" || typeof attached !== "number" ||
      typeof pending !== "number" || typeof failed !== "number" || typeof stopped !== "number") return null;
  if ([accepted, attached, pending, failed, stopped].some(n => !Number.isSafeInteger(n) || n < 0 || n > 10000) ||
      attached > accepted) return null;
  return { accepted, attached, pending, failed, stopped };
}

export async function mailStatusText(deps: AppDeps): Promise<string> {
  const unavailable = "Не удалось получить статусы рассылки «ЗОС без РВ».";
  try {
    const url = new URL(deps.config.mailStatusUrl);
    if (url.protocol !== "https:" || url.host !== "storage.yandexcloud.net" ||
        url.username || url.password || url.hash ||
        !url.pathname.endsWith("/egis/node/zos/delivery-status.json") ||
        !url.searchParams.has("X-Amz-Signature")) return unavailable;
    const response = await deps.fetchImpl(url, {
      redirect: "error", headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(4500),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return unavailable;
    }
    const body = await readLimitedBytes(response, 2048);
    if (!body.ok) return unavailable;
    const snapshot = JSON.parse(new TextDecoder().decode(body.bytes)) as Record<string, unknown> | null;
    if (!snapshot || snapshot.v !== 1 || !Array.isArray(snapshot.groups) || snapshot.groups.length > 3) return unavailable;
    if (snapshot.groups.length === 0) return "По рассылке «ЗОС без РВ» пока нет сохранённых результатов отправки.";
    const sections = [];
    for (const group of snapshot.groups) {
      if (!group || typeof group.due !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(group.due)) return unavailable;
      const owner = counts(group.owner);
      const deputy = counts(group.deputy);
      if (!owner || !deputy || !Number.isSafeInteger(group.both) || group.both < 0 ||
          group.both > Math.min(owner.attached, deputy.attached)) return unavailable;
      const line = (who: string, value: Counts) =>
        `${who} — почтовый сервер принял: ${value.accepted}, ЗОС во вложении: ${value.attached}, без итогового статуса: ${value.pending}, ошибки: ${value.failed}, отменено: ${value.stopped}.`;
      sections.push([
        `Срок наступил ${group.due.split("-").reverse().join(".")}. Оба письма с ЗОС приняты по ${group.both} делам.`,
        line("Тебе", owner),
        line("Второму адресату", deputy),
      ].join("\n"));
    }
    return `«ЗОС без РВ»\n\n${sections.join("\n\n")}`;
  } catch {
    return unavailable;
  }
}
