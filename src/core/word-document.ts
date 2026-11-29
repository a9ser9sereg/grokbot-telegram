import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import type { Config } from "./config.js";
import type { AppDeps } from "./deps.js";
import { cleanText } from "./text.js";
import type { WakeEvent } from "./types.js";
import { workspaceAddress } from "./workspace-language.js";
import { workspaceChat, workspaceOwner } from "./workspace.js";

export const WORD_DOCUMENT_COMMAND = "naomi:document:word";
export const WORD_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const REQUEST = /^(?:пожалуйста,?\s+)?(?:создай|сделай|подготовь|собери|оформи)\s+(?:word[ -](?:документ|файл)|(?:документ|файл)\s+(?:word|docx)|docx)(?=$|[\s,:.?!])/iu;
const MAX_PARAGRAPHS = 20;

type WordDraft = { title: string; paragraphs: string[] };
type WordExchange = { reply: string; request: string; summary: string; file?: ArrayBuffer };
type DraftResponse = {
  status?: string;
  output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
};

export function wordDocumentRequest(config: Config, text: string, privateChat: boolean): boolean {
  if (!config.openaiModel || !config.openaiWordDocument) return false;
  const { addressee, body } = workspaceAddress(text);
  const addressed = addressee
    ? addressee === `@${config.telegramBotUsername.toLowerCase()}` || addressee === "наоми" || addressee === "naomi"
    : privateChat;
  return addressed && REQUEST.test(body);
}

function takeQuoted(input: string): { content: string; rest: string } | null {
  const open = input[0];
  if (open !== "«" && open !== '"') return null;
  const close = open === "«" ? "»" : open;
  let depth = 1;
  for (let i = 1; i < input.length; i += 1) {
    if (open !== close && input[i] === open) depth += 1;
    if (input[i] === close && --depth === 0) return { content: input.slice(1, i), rest: input.slice(i + 1).trim() };
  }
  return null;
}

function parseWordBrief(brief: string): { draft: WordDraft } | { topic: string } | null {
  const end = /^[.!?]?$/u;
  const topicPrefix = /^(?:на тему|по заданию)\s+/iu.exec(brief);
  if (topicPrefix) {
    const topic = takeQuoted(brief.slice(topicPrefix[0].length));
    return topic?.content.trim() && end.test(topic.rest) ? { topic: topic.content } : null;
  }
  const titlePrefix = /^(?:с\s+)?заголовком\s+/iu.exec(brief);
  const title = titlePrefix && takeQuoted(brief.slice(titlePrefix[0].length));
  if (titlePrefix && !title) return null;
  const afterTitle = title ? title.rest.replace(/^и\s+/iu, "") : brief;
  if (title && afterTitle === title.rest) return null;
  const bodyPrefix = /^(?:с\s+)?текстом\s+/iu.exec(afterTitle);
  const body = bodyPrefix && takeQuoted(afterTitle.slice(bodyPrefix[0].length));
  if (!body || !end.test(body.rest)) return null;
  return { draft: { title: title ? title.content : "Документ", paragraphs: body.content.split("\n") } };
}

function validDraft(value: unknown): value is WordDraft {
  if (!value || typeof value !== "object") return false;
  const draft = value as Partial<WordDraft>;
  return typeof draft.title === "string" && Boolean(draft.title.trim()) &&
    draft.title.length <= 120 && !draft.title.includes("\n") &&
    Array.isArray(draft.paragraphs) && draft.paragraphs.length > 0 && draft.paragraphs.length <= MAX_PARAGRAPHS &&
    draft.paragraphs.every(line => typeof line === "string" && line.length <= 2000) &&
    draft.paragraphs.some(line => line.trim()) &&
    draft.paragraphs.join("\n").length <= 9000;
}

export async function buildWordDocument(draft: WordDraft): Promise<ArrayBuffer> {
  const document = new Document({
    title: draft.title,
    creator: "Naomi",
    styles: { default: { document: { run: { font: "Arial", size: 22 }, paragraph: { spacing: { after: 160, line: 288 } } } } },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 } } },
      children: [
        new Paragraph({
          heading: HeadingLevel.TITLE,
          spacing: { before: 0, after: 260 },
          children: [new TextRun({ text: draft.title, size: 36, color: "000000", bold: true, font: "Arial" })],
        }),
        ...draft.paragraphs.map(body => new Paragraph({ children: [new TextRun(cleanText(body, 2000))] })),
      ],
    }],
  });
  return await Packer.toArrayBuffer(document);
}

async function draftWithModel(deps: AppDeps, brief: string): Promise<unknown> {
  const fetchImpl = deps.fetchImpl;
  const response = await fetchImpl("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { authorization: `Bearer ${deps.config.openaiApiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: deps.config.openaiModel,
      instructions: "Подготовь содержимое Word-документа по просьбе пользователя. Верни заголовок и короткие абзацы обычным текстом. " +
        "Пиши только нужное для документа. Не добавляй выдуманные факты и источники. Если просьба условная, просит подождать, запрещает создание или отправку либо требует уточнения, верни пустой список абзацев.",
      input: brief,
      text: { format: { type: "json_schema", name: "word_document", strict: true, schema: {
        type: "object", additionalProperties: false, required: ["title", "paragraphs"],
        properties: { title: { type: "string" }, paragraphs: { type: "array", items: { type: "string" } } },
      } } },
      max_output_tokens: 2400,
      store: false,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(35_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    deps.log({ event: "naomi_word_draft_failed", status: response.status });
    return null;
  }
  const result = await response.json() as DraftResponse;
  if (result.status !== "completed") return null;
  const text = (result.output ?? []).filter(item => item.type === "message")
    .flatMap(item => item.content ?? []).find(part => part.type === "output_text")?.text;
  return text ? JSON.parse(text) as unknown : null;
}

export async function answerWordDocument(deps: AppDeps, wake: WakeEvent): Promise<WordExchange> {
  const { config } = deps;
  const text = wake.message.text;
  if (!wordDocumentRequest(config, text, wake.chat.type === "private") ||
      !workspaceOwner(config, wake.from?.id) || !workspaceChat(config, wake.chat.type, wake.chat.id, wake.from?.id) ||
      wake.from?.is_bot || wake.edited || wake.batch || wake.message.forward_origin ||
      wake.message.files.length || !(Date.parse(wake.reply.expires_at) > deps.now())) {
    return { reply: "Word-документ могу подготовить по отдельной текстовой просьбе владельца.", request: "", summary: "" };
  }
  const request = "Подготовить документ Word.";
  const ask = { reply: "Напиши «подготовь документ Word на тему «…»» или пришли заголовок и готовый текст в кавычках «…».", request, summary: "Попросила уточнить содержание." };
  const rest = workspaceAddress(text).body.replace(REQUEST, "");
  // A punctuation-only example and a later sentence do not form a request.
  if (/^\s*[.!?]/u.test(rest)) return ask;
  const brief = rest.replace(/^\s*[:,]?\s*/u, "").trim();
  if (!brief || brief.length > 2400) return ask;
  const parsed = parseWordBrief(brief);
  if (!parsed) return ask;
  try {
    const draft = "draft" in parsed ? parsed.draft : await draftWithModel(deps, parsed.topic);
    if (!validDraft(draft)) return ask;
    const safeDraft = { title: cleanText(draft.title, 120), paragraphs: draft.paragraphs.map(line => cleanText(line, 2000)) };
    if (!validDraft(safeDraft)) return ask;
    const file = await buildWordDocument(safeDraft);
    return { reply: "Подготовила документ Word.", request, summary: "Подготовила и отправила документ Word.", file };
  } catch {
    deps.log({ event: "naomi_word_document_failed" });
    return { reply: "Не удалось собрать документ Word. Попробуй позже.", request, summary: "Сборка документа завершилась ошибкой." };
  }
}
