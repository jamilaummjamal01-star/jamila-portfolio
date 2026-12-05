// Проверка Telegram-бота энциклопедии без сети: Telegram подменён, хранилище — в памяти.
// Запуск: node --test tests/encyclopedia-bot.test.mjs
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  buildPaymentUrl,
  codeForOrder,
  handleBot,
  isBotCode,
  parsePhpForm,
  prodamusSign,
  webhookSecret,
} from "../worker/encyclopedia-bot.ts";

const SITE = "https://shakurova-content.ru";

function memoryKV() {
  const m = new Map();
  return {
    m,
    async get(k) {
      return m.has(k) ? m.get(k) : null;
    },
    async put(k, v) {
      m.set(k, String(v));
    },
    async list({ prefix }) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

function makeEnv() {
  return {
    ENC_KV: memoryKV(),
    BOT_TOKEN: "123:TEST",
    PRODAMUS_URL: "https://shakurova.payform.ru",
    PRODAMUS_KEY: "demo-secret-key",
    ADMIN_USERNAME: "@Jamila_Admin",
  };
}

/** Подменяет fetch: собирает всё, что бот отправил в Telegram. */
function captureTelegram() {
  const sent = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const method = String(url).split("/").pop();
    const body = JSON.parse(init.body);
    sent.push({ method, ...body });
    const result = method === "getMe" ? { username: "stili_multikov_bot" } : true;
    return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  };
  return { sent, restore: () => (globalThis.fetch = original) };
}

async function tgUpdate(env, update) {
  return handleBot(
    new Request(`${SITE}/encyclopedia/bot/telegram`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": await webhookSecret(env) },
      body: JSON.stringify(update),
    }),
    env,
  );
}

const msg = (id, text, username = "sister1") => ({
  message: { chat: { id, type: "private" }, from: { id, first_name: "Мариям", username }, text },
});

/** Тело уведомления Продамуса так, как его шлёт PHP, плюс подпись. */
async function prodamusRequest(env, fields) {
  const body = new URLSearchParams(fields).toString();
  const sign = await prodamusSign(parsePhpForm(body), env.PRODAMUS_KEY);
  return new Request(`${SITE}/encyclopedia/bot/prodamus`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", Sign: sign },
    body,
  });
}

test("подпись Продамуса совпадает с эталоном (слеши, кириллица, числа, null)", async () => {
  const payload = {
    order_num: "tenant-42",
    sum: 1490,
    customer_phone: "79001234567",
    customer_email: "owner@example.com",
    payment_status: "success",
    payment_init: "manual",
    demo_flag: null,
    link: "https://example.com/pay/success",
    products: [{ name: "Подписка на сервис", price: "1490", quantity: "1" }],
    subscription: { id: "111111", profile_id: "222222", type: "action", action_code: "first_payment" },
  };
  // Эталон из открытого набора проверок подписи Продамуса (imnadsa/prodamus-subscription-skill)
  assert.equal(await prodamusSign(payload, "demo-secret-key"), "903c7bc6e4d2d50b6bae95e5288246623c39ea3aa5b732af9ef954355719f358");
});

test("подпись считается так же, как в PHP: json_encode(ksort, JSON_UNESCAPED_UNICODE)", async () => {
  // Независимая реализация «как в PHP» для сверки
  const php = { a: "1", b: [{ name: "Энциклопедия", url: "https://x.ru/a" }] };
  const json = '{"a":"1","b":[{"name":"Энциклопедия","url":"https:\\/\\/x.ru\\/a"}]}';
  const expected = createHmac("sha256", "k").update(json).digest("hex");
  assert.equal(await prodamusSign(php, "k"), expected);
});

test("тело формы в PHP-нотации разбирается во вложенные объекты и массивы", () => {
  const data = parsePhpForm("order_num=enc-1-ab&products%5B0%5D%5Bname%5D=A&products%5B1%5D%5Bname%5D=B&x%5By%5D=1");
  assert.deepEqual(data, { order_num: "enc-1-ab", products: [{ name: "A" }, { name: "B" }], x: { y: "1" } });
});

test("ссылка на оплату содержит заказ, цену 990 и товар", () => {
  const url = new URL(buildPaymentUrl(makeEnv(), "enc-55-abcd1234", "stili_multikov_bot"));
  assert.equal(url.host, "shakurova.payform.ru");
  assert.equal(url.searchParams.get("order_id"), "enc-55-abcd1234");
  assert.equal(url.searchParams.get("products[0][price]"), "990");
  assert.equal(url.searchParams.get("products[0][name]"), "Энциклопедия стилей для мультиков");
  assert.equal(url.searchParams.get("do"), "pay");
  assert.equal(url.searchParams.get("urlSuccess"), "https://t.me/stili_multikov_bot");
  // Цену можно поменять настройкой PRICE
  assert.match(buildPaymentUrl({ ...makeEnv(), PRICE: "1490" }, "enc-1-abcd"), /1490/);
});

test("полный путь: старт → купить → оплата → код → вход на сайт", async () => {
  const env = makeEnv();
  const t = captureTelegram();
  try {
    // Владелица запускает бота: бот запоминает её чат
    await tgUpdate(env, msg(900, "/start", "jamila_admin"));
    assert.equal(await env.ENC_KV.get("admin:chat"), "900");

    // Покупательница
    await tgUpdate(env, msg(555, "/start"));
    const hello = t.sent.find((s) => s.chat_id === 555);
    assert.match(hello.text, /Ассаляму алейкум/);
    assert.equal(hello.reply_markup.inline_keyboard[0][0].callback_data, "buy");

    await tgUpdate(env, { callback_query: { id: "q1", data: "buy", message: { chat: { id: 555, type: "private" } } } });
    const offer = t.sent.filter((s) => s.chat_id === 555).at(-1);
    const payUrl = new URL(offer.reply_markup.inline_keyboard[0][0].url);
    const order = payUrl.searchParams.get("order_id");
    assert.match(order, /^enc-555-[a-z0-9]{8}$/);

    // Продамус присылает уведомление
    t.sent.length = 0;
    const fields = {
      date: "2026-12-05T21:00:00+03:00",
      order_id: "12345678",
      order_num: order,
      sum: "990.00",
      customer_phone: "+79990000000",
      payment_status: "success",
      "products[0][name]": "Энциклопедия стилей для мультиков",
      "products[0][price]": "990.00",
      "products[0][quantity]": "1",
    };
    const res = await handleBot(await prodamusRequest(env, fields), env);
    assert.equal(res.status, 200);
    const toBuyer = t.sent.find((s) => s.chat_id === 555);
    const code = toBuyer.text.match(/<code>([A-Z0-9-]+)<\/code>/)[1];
    assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(code, await codeForOrder(env.PRODAMUS_KEY, order));
    assert.match(toBuyer.text, /shakurova-content\.ru\/encyclopedia\//);
    const toAdmin = t.sent.find((s) => s.chat_id === "900");
    assert.match(toAdmin.text, /Новая продажа: 990\.00 ₽/);
    assert.match(toAdmin.text, /Мариям @sister1/);

    // Сайт пускает по коду
    assert.equal(await isBotCode(code, env), true);
    assert.equal(await isBotCode("AAAA-BBBB-CCCC", env), false);

    // Повторное уведомление: второго кода и сообщений нет
    t.sent.length = 0;
    const again = await handleBot(await prodamusRequest(env, fields), env);
    assert.equal(await again.text(), "ok: duplicate");
    assert.equal(t.sent.length, 0);

    // /my присылает тот же код
    await tgUpdate(env, msg(555, "/my"));
    assert.ok(t.sent.at(-1).text.includes(code));

    // Владелица: /sales, /revoke, /check
    await tgUpdate(env, msg(900, "/sales", "jamila_admin"));
    assert.match(t.sent.at(-1).text, /Всего продаж: 1/);
    await tgUpdate(env, msg(900, `/revoke ${code.toLowerCase()}`, "jamila_admin"));
    assert.match(t.sent.at(-1).text, /доступ закрыт/);
    assert.equal(await isBotCode(code, env), false);
    await tgUpdate(env, msg(900, `/unrevoke ${code}`, "jamila_admin"));
    assert.equal(await isBotCode(code, env), true);

    // Ручной код
    await tgUpdate(env, msg(900, "/newcode подарок Аише", "jamila_admin"));
    const manual = t.sent.at(-1).text.match(/<code>([A-Z0-9-]+)<\/code>/)[1];
    assert.equal(await isBotCode(manual, env), true);

    // Покупательница не может пользоваться командами владелицы
    await tgUpdate(env, msg(555, "/newcode хочу"));
    assert.ok(!(await env.ENC_KV.list({ prefix: "code:" })).keys.some((k) => k.name.includes("хочу")));
    assert.equal((await env.ENC_KV.list({ prefix: "code:" })).keys.length, 2);
  } finally {
    t.restore();
  }
});

test("поддельное уведомление без верной подписи отклоняется", async () => {
  const env = makeEnv();
  const t = captureTelegram();
  try {
    const body = new URLSearchParams({ order_num: "enc-555-abcdabcd", sum: "990", payment_status: "success" }).toString();
    const bad = await handleBot(
      new Request(`${SITE}/encyclopedia/bot/prodamus`, { method: "POST", headers: { Sign: "0".repeat(64) }, body }),
      env,
    );
    assert.equal(bad.status, 401);
    const none = await handleBot(new Request(`${SITE}/encyclopedia/bot/prodamus`, { method: "POST", body }), env);
    assert.equal(none.status, 400);
    assert.equal((await env.ENC_KV.list({ prefix: "code:" })).keys.length, 0);
    assert.equal(t.sent.length, 0);
  } finally {
    t.restore();
  }
});

test("неуспешная оплата не выдаёт код; сообщение без секрета Telegram не принимается", async () => {
  const env = makeEnv();
  const t = captureTelegram();
  try {
    const res = await handleBot(await prodamusRequest(env, { order_num: "enc-555-abcdabcd", sum: "990", payment_status: "order_canceled" }), env);
    assert.equal(res.status, 200);
    assert.equal((await env.ENC_KV.list({ prefix: "code:" })).keys.length, 0);

    const forged = await handleBot(
      new Request(`${SITE}/encyclopedia/bot/telegram`, { method: "POST", body: JSON.stringify(msg(1, "/start")) }),
      env,
    );
    assert.equal(forged.status, 403);
  } finally {
    t.restore();
  }
});

test("страница подключения регистрирует вебхук и говорит, чего не хватает", async () => {
  const env = makeEnv();
  delete env.PRODAMUS_KEY;
  const t = captureTelegram();
  try {
    const res = await handleBot(new Request(`${SITE}/encyclopedia/bot/setup`), env);
    const html = await res.text();
    assert.match(html, /Не введено: <b>PRODAMUS_KEY/);
    assert.match(html, /stili_multikov_bot/);
    const hook = t.sent.find((s) => s.method === "setWebhook");
    assert.equal(hook.url, `${SITE}/encyclopedia/bot/telegram`);
    assert.equal(hook.secret_token, await webhookSecret(env));
    assert.ok(!html.includes("123:TEST"), "токен не показывается на странице");
  } finally {
    t.restore();
  }
});
