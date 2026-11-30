import { buildPowerPoint, type Slide } from "./powerpoint-file.js";
import type { Config } from "./config.js";
import type { AppDeps } from "./deps.js";
import { POWERPOINT_REQUEST, validDocumentXmlText } from "./document-request.js";
import { cleanText } from "./text.js";
import type { WakeEvent } from "./types.js";
import { workspaceAddress } from "./workspace-language.js";
import { workspaceChat, workspaceOwner } from "./workspace.js";

export const POWERPOINT_DOCUMENT_COMMAND = "naomi:document:powerpoint";
export const POWERPOINT_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const MAX_SLIDES = 8;
const MAX_POINTS = 4;

type PowerPointExchange = { reply: string; request: string; summary: string; file?: ArrayBuffer };
type DraftResponse = {
  status?: string;
  output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
};

export function powerpointDocumentRequest(config: Config, text: string, privateChat: boolean): boolean {
  if (!config.openaiModel || !config.openaiPowerPointDocument) return false;
  const { addressee, body } = workspaceAddress(text);
  const addressed = addressee
    ? addressee === `@${config.telegramBotUsername.toLowerCase()}` || addressee === "наоми" || addressee === "naomi"
    : privateChat;
  return addressed && POWERPOINT_REQUEST.test(body);
}

export function freshPowerPointRequest(config: Config, date: number | null | undefined, now: number): boolean {
  if (date == null || !Number.isSafeInteger(date)) return false;
  const age = now - date * 1000;
  return age >= -60_000 && age < config.replyTokenTtlSeconds * 1000;
}

function slideText(value: unknown, max: number): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= max &&
    !/[\r\n\t]/u.test(value) && value === cleanText(value) && validDocumentXmlText(value);
}

function validSlide(value: unknown): value is Slide {
  if (!value || typeof value !== "object") return false;
  const { title, points } = value as Partial<Slide>;
  return slideText(title, 72) && Array.isArray(points) &&
    points.length <= MAX_POINTS && points.every(point => slideText(point, 140));
}

async function draftSlides(deps: AppDeps, brief: string): Promise<unknown> {
  const fetchImpl = deps.fetchImpl;
  const response = await fetchImpl("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { authorization: `Bearer ${deps.config.openaiApiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: deps.config.openaiModel,
      instructions: `Подготовь содержимое презентации PowerPoint по текущей просьбе. От 1 до ${MAX_SLIDES} слайдов. ` +
        `В каждом слайде заголовок до 72 символов и до ${MAX_POINTS} коротких пунктов до 140 символов, без переносов и Markdown. ` +
        "Сохрани указанное число, порядок, заголовки и дословные фразы. Включи титульный слайд только если он запрошен или число слайдов свободное. " +
        "Не добавляй неподтверждённые факты. Если тема отсутствует, требуется недоступный источник, просьба условная, " +
        "откладывает или запрещает создание или отправку, либо превышает лимиты, верни пустой список слайдов.",
      input: brief,
      text: { format: { type: "json_schema", name: "powerpoint_document", strict: true, schema: {
        type: "object", additionalProperties: false, required: ["slides"],
        properties: { slides: { type: "array", items: {
          type: "object", additionalProperties: false, required: ["title", "points"],
          properties: { title: { type: "string" }, points: { type: "array", items: { type: "string" } } },
        } } },
      } } },
      max_output_tokens: 3600,
      store: false,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("PowerPoint draft request failed");
  }
  const result = await response.json() as DraftResponse;
  if (result.status !== "completed") return null;
  const text = (result.output ?? []).filter(item => item.type === "message")
    .flatMap(item => item.content ?? []).find(part => part.type === "output_text")?.text;
  return text ? (JSON.parse(text) as { slides?: unknown } | null)?.slides : null;
}

export async function answerPowerPointDocument(deps: AppDeps, wake: WakeEvent): Promise<PowerPointExchange> {
  const { config } = deps;
  const text = wake.message.text;
  if (!powerpointDocumentRequest(config, text, wake.chat.type === "private") ||
      !workspaceOwner(config, wake.from?.id) || !workspaceChat(config, wake.chat.type, wake.chat.id, wake.from?.id) ||
      wake.from?.is_bot || wake.edited || wake.batch || wake.message.forward_origin ||
      wake.message.files.length || !(Date.parse(wake.reply.expires_at) > deps.now())) {
    return { reply: "Презентацию могу подготовить по отдельной текстовой просьбе владельца.", request: "", summary: "" };
  }
  const request = "Подготовить презентацию PowerPoint.";
  const ask = { reply: "Укажи тему презентации или содержание слайдов. Можно сделать до 8 слайдов.",
    request, summary: "Попросила уточнить содержание презентации." };
  const rest = workspaceAddress(text).body.replace(POWERPOINT_REQUEST, "");
  const brief = rest.replace(/^\s*[:,]?\s*/u, "").trim();
  if (!brief || brief.length > 2400 || /^[.!?]/u.test(brief)) return ask;
  const count = /^(?:на|из)\s+(\d+)\s+слайд(?:а|ов)?(?=$|[\s,.;!?])/iu.exec(brief);
  const requestedCount = count ? Number(count[1]) : null;
  if (requestedCount !== null && (requestedCount < 1 || requestedCount > MAX_SLIDES)) return ask;
  try {
    const slides = await draftSlides(deps, brief);
    if (!Array.isArray(slides) || slides.length < 1 || slides.length > MAX_SLIDES ||
        (requestedCount !== null && slides.length !== requestedCount) || !slides.every(validSlide)) return ask;
    const file = buildPowerPoint(slides);
    return { reply: "Подготовила презентацию PowerPoint.", request, summary: "Подготовила и отправила презентацию PowerPoint.", file };
  } catch {
    deps.log({ event: "naomi_powerpoint_document_failed" });
    return { reply: "Не удалось собрать презентацию PowerPoint. Попробуй позже.", request, summary: "Сборка презентации завершилась ошибкой." };
  }
}
