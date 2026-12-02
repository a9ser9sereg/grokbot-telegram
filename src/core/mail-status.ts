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
}

function counts(value: unknown): Counts | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const { accepted, attached, pending, failed } = row;
  if (typeof accepted !== "number" || typeof attached !== "number" ||
      typeof pending !== "number" || typeof failed !== "number") return null;
  if ([accepted, attached, pending, failed].some(n => !Number.isSafeInteger(n) || n < 0 || n > 10000) ||
      attached > accepted) return null;
  return { accepted, attached, pending, failed };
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
    const body = await readLimitedBytes(response, 1024);
    if (!body.ok) return unavailable;
    const snapshot = JSON.parse(new TextDecoder().decode(body.bytes)) as Record<string, unknown> | null;
    if (!snapshot || snapshot.v !== 1) return unavailable;
    const owner = counts(snapshot.owner);
    const deputy = counts(snapshot.deputy);
    if (!owner || !deputy) return unavailable;
    if (snapshot.due === null) return "По рассылке «ЗОС без РВ» пока нет сохранённых результатов отправки.";
    if (typeof snapshot.due !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(snapshot.due)) return unavailable;

    const line = (who: string, value: Counts) =>
      `${who} — почтовый сервер принял: ${value.accepted}, ЗОС во вложении: ${value.attached}, ждут отправки: ${value.pending}, ошибки: ${value.failed}.`;
    return [
      `«ЗОС без РВ» · срок наступил ${snapshot.due.split("-").reverse().join(".")}`,
      line("Тебе", owner),
      line("Захару Андреевичу Ястребкову", deputy),
    ].join("\n");
  } catch {
    return unavailable;
  }
}
