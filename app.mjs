import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { classify as mockClassify } from "./mock-ai.mjs";

export const TOPICS = new Set(["delivery", "pricing", "other"]);
export const MODEL_TIMEOUT_MS = 300;

const INVALID_INPUT = { status: "invalid_input" };
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

const html = await readFile(new URL("./index.html", import.meta.url));

export class ModelTimeoutError extends Error {}

/** Тело запроса → текст заявки или null, если ввод некорректный. */
export function parseTriageRequest(rawBody) {
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const text = body?.text;
  if (typeof text !== "string" || text.trim() === "") return null;
  return text.trim();
}

/**
 * Ответ модели → { topic, draft } или null, если ответ нельзя показывать менеджеру.
 * Модели не доверяем: нужен JSON-объект с темой из списка и непустым черновиком.
 */
export function parseModelReply(raw) {
  if (typeof raw !== "string") return null;
  let reply;
  try {
    reply = JSON.parse(raw);
  } catch {
    return null;
  }
  const topic = reply?.topic;
  const draft = reply?.draft;
  if (!TOPICS.has(topic)) return null;
  if (typeof draft !== "string" || draft.trim() === "") return null;
  return { topic, draft: draft.trim() };
}

/**
 * Ждёт модель не дольше timeoutMs. По таймауту отменяет вызов через AbortSignal
 * и не ждёт модель, даже если она сигнал игнорирует.
 */
export async function classifyWithTimeout(classify, text, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new ModelTimeoutError(`Model did not answer in ${timeoutMs} ms`));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([classify(text, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export function createApp({
  classify = mockClassify,
  timeoutMs = MODEL_TIMEOUT_MS,
  logger = console,
} = {}) {
  async function handleTriage(request, response) {
    const text = parseTriageRequest(await readBody(request));
    if (text === null) return sendJson(response, 400, INVALID_INPUT);

    let raw;
    try {
      raw = await classifyWithTimeout(classify, text, timeoutMs);
    } catch (error) {
      const reason = error instanceof ModelTimeoutError ? "model timeout" : "model error";
      logger.warn(`triage: manual_review (${reason})`);
      return sendJson(response, 200, MANUAL_REVIEW);
    }

    const reply = parseModelReply(raw);
    if (reply === null) {
      logger.warn("triage: manual_review (unusable model reply)");
      return sendJson(response, 200, MANUAL_REVIEW);
    }
    return sendJson(response, 200, { status: "ready", topic: reply.topic, draft: reply.draft });
  }

  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return sendJson(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response);
    } catch (error) {
      logger.error("triage: server error", error);
      if (!response.headersSent) sendJson(response, 500, { status: "server_error" });
    }
  });
}
