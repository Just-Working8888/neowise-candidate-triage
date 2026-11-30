import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createApp, parseModelReply } from "../app.mjs";

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const INVALID_INPUT = { status: "invalid_input" };
const silentLogger = { warn() {}, error() {} };
// Лимит ожидания модели по ТЗ — 300 мс; запас 500 мс на медленную машину.
// Число задано здесь, а не импортом из app.mjs, чтобы тест ловил смену лимита.
const MAX_RESPONSE_MS = 300 + 500;

async function startServer(options = {}) {
  const server = createApp({ logger: silentLogger, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    async post(body) {
      const response = await fetch(`${baseUrl}/api/triage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
    close() {
      return new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}

describe("POST /api/triage с выданным имитатором", () => {
  let app;
  before(async () => { app = await startServer(); });
  after(() => app.close());

  for (const [text, topic] of [
    ["Когда будет доставка заказа?", "delivery"],
    ["Какая стоимость подписки?", "pricing"],
    ["Здравствуйте, у меня вопрос", "other"],
  ]) {
    test(`успех: «${text}» → ready, тема ${topic}`, async () => {
      const { status, body } = await app.post({ text });
      assert.equal(status, 200);
      assert.deepEqual(Object.keys(body), ["status", "topic", "draft"]);
      assert.equal(body.status, "ready");
      assert.equal(body.topic, topic);
      assert.ok(body.draft.trim().length > 0);
    });
  }

  test("сбой [timeout]: manual_review, не ждём модель дольше лимита", async () => {
    const startedAt = performance.now();
    const { status, body } = await app.post({ text: "Где доставка? [timeout]" });
    const elapsed = performance.now() - startedAt;
    assert.equal(status, 200);
    assert.deepEqual(body, MANUAL_REVIEW);
    // Имитатор отвечает через 1200 мс, ответ API должен прийти около 300 мс.
    assert.ok(elapsed < MAX_RESPONSE_MS, `ответ пришёл через ${Math.round(elapsed)} мс`);
  });

  for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    test(`сбой ${marker}: manual_review без темы и черновика`, async () => {
      const { status, body } = await app.post({ text: `Вопрос по доставке ${marker}` });
      assert.equal(status, 200);
      assert.deepEqual(body, MANUAL_REVIEW);
    });
  }

  for (const [name, body] of [
    ["пустое тело", ""],
    ["битый JSON", '{"text": "Где заказ?"'],
    ["нет поля text", {}],
    ["пустая строка", { text: "" }],
    ["только пробелы", { text: "  \n\t " }],
    ["text — число", { text: 42 }],
    ["text — null", { text: null }],
    ["text — массив", { text: ["Где заказ?"] }],
    ["тело — null", "null"],
    ["тело — строка", '"Где заказ?"'],
    ["тело — массив", "[]"],
  ]) {
    test(`некорректный ввод (${name}) → 400 invalid_input`, async () => {
      const response = await app.post(body);
      assert.equal(response.status, 400);
      assert.deepEqual(response.body, INVALID_INPUT);
    });
  }
});

describe("POST /api/triage с подменённой моделью", () => {
  test("модель зависла и игнорирует отмену: manual_review через ~300 мс, вызов отменён", async () => {
    let signal;
    const app = await startServer({
      classify: (_text, options) => {
        signal = options.signal;
        return new Promise(() => {});
      },
    });
    try {
      const startedAt = performance.now();
      const { status, body } = await app.post({ text: "Где доставка?" });
      const elapsed = performance.now() - startedAt;
      assert.equal(status, 200);
      assert.deepEqual(body, MANUAL_REVIEW);
      assert.ok(elapsed < MAX_RESPONSE_MS, `ответ пришёл через ${Math.round(elapsed)} мс`);
      assert.equal(signal.aborted, true);
    } finally {
      await app.close();
    }
  });

  test("лишние поля из ответа модели не попадают в ответ API", async () => {
    const app = await startServer({
      classify: async () => JSON.stringify({ topic: "other", draft: " Ответ ", internal: "секрет" }),
    });
    try {
      const { status, body } = await app.post({ text: "Вопрос" });
      assert.equal(status, 200);
      assert.deepEqual(body, { status: "ready", topic: "other", draft: "Ответ" });
    } finally {
      await app.close();
    }
  });
});

describe("parseModelReply: проверка ответа модели", () => {
  for (const raw of [
    undefined,
    { topic: "other", draft: "Ответ" },
    "",
    "null",
    "[]",
    '"other"',
    '{"topic":"delivery"}',
    '{"topic":"delivery","draft":123}',
    '{"topic":"delivery","draft":""}',
    '{"topic":"Delivery","draft":"Ответ"}',
    '{"topic":"toString","draft":"Ответ"}',
  ]) {
    test(`отклоняет ${JSON.stringify(raw)}`, () => {
      assert.equal(parseModelReply(raw), null);
    });
  }

  test("принимает допустимую тему и обрезает пробелы в черновике", () => {
    assert.deepEqual(
      parseModelReply('{"topic":"pricing","draft":"  Цена — 100 ₽.  "}'),
      { topic: "pricing", draft: "Цена — 100 ₽." },
    );
  });
});
