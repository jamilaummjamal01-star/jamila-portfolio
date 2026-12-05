/* eslint-disable @typescript-eslint/no-explicit-any -- ответы Telegram API приходят без типов */
/**
 * Telegram-бот, который продаёт доступ к энциклопедии (/encyclopedia/) через Продамус.
 *
 * Как это работает:
 *   1. Покупательница пишет боту, жмёт «Купить» и получает ссылку на оплату в Продамусе.
 *      В номер заказа зашит её номер в Telegram: enc-<id>-<случайные буквы>.
 *   2. Продамус после оплаты присылает уведомление на /encyclopedia/bot/prodamus (с подписью Sign).
 *   3. Бот создаёт личный код доступа, сохраняет его в хранилище ENC_KV и присылает покупательнице
 *      код и ссылку на энциклопедию. Владелице приходит сообщение о продаже.
 *   4. Сайт пускает по такому коду (см. isBotCode в encyclopedia-gate.ts).
 *
 * Адреса:
 *   GET  /encyclopedia/bot/setup     — один раз открыть в браузере после ввода ключей: подключает бота
 *   POST /encyclopedia/bot/telegram  — сюда Telegram присылает сообщения
 *   POST /encyclopedia/bot/prodamus  — сюда Продамус присылает уведомления об оплате
 *
 * Настройки (Cloudflare → Workers → jamila-portfolio → Settings → Variables and Secrets):
 *   BOT_TOKEN       — токен из @BotFather
 *   PRODAMUS_URL    — адрес платёжной страницы, например https://shakurova.payform.ru
 *   PRODAMUS_KEY    — секретный ключ Продамуса (Настройки → «Секретный ключ»)
 *   ADMIN_USERNAME  — ник владелицы в Telegram без @ (ей приходят продажи и команды владелицы)
 *   PRICE           — необязательно, цена в рублях (по умолчанию 990)
 *
 * Файл намеренно ни от чего не зависит, чтобы его можно было проверять тестами без сборки.
 */

export interface KVLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  list(options: { prefix: string; limit?: number; cursor?: string }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

export interface BotEnv {
  ENC_KV?: KVLike;
  BOT_TOKEN?: string;
  PRODAMUS_URL?: string;
  PRODAMUS_KEY?: string;
  ADMIN_USERNAME?: string;
  PRICE?: string;
}

export const BOT_PREFIX = "/encyclopedia/bot/";
const PRODUCT = "Энциклопедия стилей для мультиков";
const DEFAULT_PRICE = 990;
const enc = new TextEncoder();

// ───────────────────────── мелкие помощники ─────────────────────────

const price = (env: BotEnv) => {
  const n = Number(String(env.PRICE ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : DEFAULT_PRICE;
};

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const toHex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

async function sha256hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Буквы без похожих друг на друга (нет 0/O, 1/I/L)
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** Код вида XXXX-XXXX-XXXX из байтов (детерминированно). */
export function codeFromBytes(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < 12; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}`;
}

/** Один и тот же заказ всегда даёт один и тот же код: повторное уведомление не создаст второй. */
export async function codeForOrder(secret: string, orderNum: string): Promise<string> {
  const hex = await hmacHex(secret, "enc-code-v1:" + orderNum);
  const bytes = new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
  return codeFromBytes(bytes);
}

export function randomCode(): string {
  return codeFromBytes(crypto.getRandomValues(new Uint8Array(12)));
}

export const BOT_CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

// ───────────────────────── проверка кода сайтом ─────────────────────────

const cache = new Map<string, { ok: boolean; until: number }>();

/** Действует ли код, выданный ботом. Результат помнится несколько минут, чтобы не читать хранилище на каждую картинку. */
export async function isBotCode(code: string, env: BotEnv): Promise<boolean> {
  if (!env.ENC_KV || !BOT_CODE_RE.test(code)) return false;
  const now = Date.now();
  const hit = cache.get(code);
  if (hit && hit.until > now) return hit.ok;
  let ok = false;
  try {
    const raw = await env.ENC_KV.get("code:" + code);
    ok = !!raw && !JSON.parse(raw).revoked;
  } catch {
    ok = false;
  }
  if (cache.size > 5000) cache.clear();
  cache.set(code, { ok, until: now + (ok ? 10 : 1) * 60_000 });
  return ok;
}

// ───────────────────────── Продамус ─────────────────────────

type Tree = { [k: string]: Tree | Tree[] | string };

/** Разбирает тело form-urlencoded с ключами в PHP-нотации: products[0][name]=… → вложенные объекты. */
export function parsePhpForm(body: string): Tree {
  const root: Tree = {};
  for (const [rawKey, value] of new URLSearchParams(body)) {
    const m = rawKey.match(/^([^[]+)((?:\[[^\]]*\])*)$/);
    const parts = m ? [m[1], ...Array.from(m[2].matchAll(/\[([^\]]*)\]/g), (x) => x[1])] : [rawKey];
    let node: Tree = root;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (i === parts.length - 1) node[p] = value;
      else {
        if (typeof node[p] !== "object") node[p] = {};
        node = node[p] as Tree;
      }
    }
  }
  return arraysFromNumericKeys(root) as Tree;
}

function arraysFromNumericKeys(v: unknown): unknown {
  if (typeof v !== "object" || v === null) return v;
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  const mapped: Record<string, unknown> = {};
  for (const k of keys) mapped[k] = arraysFromNumericKeys(obj[k]);
  if (keys.length && keys.every((k) => /^\d+$/.test(k))) {
    // уплотняем: дырки в массиве ломают подпись
    return keys.sort((a, b) => Number(a) - Number(b)).map((k) => mapped[k]);
  }
  return mapped;
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) out[k] = canonical((v as Record<string, unknown>)[k]);
    return out;
  }
  if (v === null || v === undefined) return "";
  return String(v).replace(/[\r\n]+$/, "");
}

/** Подпись Продамуса: HMAC-SHA256 от JSON с отсортированными ключами, строками и экранированными "/" (как в PHP). */
export async function prodamusSign(data: unknown, secret: string): Promise<string> {
  const json = JSON.stringify(canonical(data)).replace(/\//g, "\\/");
  return hmacHex(secret, json);
}

const ORDER_RE = /enc-(\d{3,15})-([a-z0-9]{4,12})/i;

export function buildPaymentUrl(env: BotEnv, orderNum: string, botUsername?: string): string {
  const base = String(env.PRODAMUS_URL ?? "").trim().replace(/\/+$/, "");
  const url = new URL((/^https?:\/\//.test(base) ? base : `https://${base}`) + "/");
  const q = url.searchParams;
  q.set("order_id", orderNum);
  q.set("products[0][name]", PRODUCT);
  q.set("products[0][price]", String(price(env)));
  q.set("products[0][quantity]", "1");
  q.set("customer_extra", "Покупка через Telegram-бота. Код доступа придёт в чат с ботом.");
  if (botUsername) {
    q.set("urlSuccess", `https://t.me/${botUsername}`);
    q.set("urlReturn", `https://t.me/${botUsername}`);
  }
  q.set("do", "pay");
  return url.toString();
}

// ───────────────────────── Telegram ─────────────────────────

type Markup = { inline_keyboard: { text: string; url?: string; callback_data?: string }[][] };

async function tg(env: BotEnv, method: string, payload: Record<string, unknown>): Promise<any> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!data.ok) console.log(`telegram ${method} failed`, res.status, data.description);
    return data;
  } catch (e) {
    console.log(`telegram ${method} error`, String(e));
    return { ok: false };
  }
}

const send = (env: BotEnv, chatId: number | string, text: string, markup?: Markup) =>
  tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(markup ? { reply_markup: markup } : {}),
  });

export async function webhookSecret(env: BotEnv): Promise<string> {
  return (await sha256hex("enc-tg-webhook:" + (env.BOT_TOKEN ?? ""))).slice(0, 48);
}

const isAdmin = (env: BotEnv, user: any) =>
  !!env.ADMIN_USERNAME &&
  !!user?.username &&
  user.username.toLowerCase() === env.ADMIN_USERNAME.trim().replace(/^@/, "").toLowerCase();

// ───────────────────────── Тексты ─────────────────────────

const texts = {
  description: (env: BotEnv) =>
    `Энциклопедия стилей для мультиков: 77 стилей для нейросетей с описаниями, палитрами и готовыми промптами. ` +
    `Открывается на сайте, удобно с телефона. Цена ${price(env)} ₽.`,
  short: "77 стилей мультиков для нейросетей: описания, палитры и готовые промпты.",
  hello: (env: BotEnv) =>
    `Ассаляму алейкум! 🌿\n\n` +
    `Здесь можно купить <b>«Энциклопедию стилей для мультиков»</b>: 77 стилей, для каждого описание, палитра и готовый промпт, который копируется одним нажатием.\n\n` +
    `Энциклопедия открывается на сайте по личному коду, удобно с телефона.\n\n` +
    `Цена: <b>${price(env)} ₽</b>.`,
  terms: (env: BotEnv) =>
    `<b>Перед оплатой, пожалуйста, прочитайте условия:</b>\n\n` +
    `Вы получаете личный код доступа к энциклопедии для собственной работы.\n` +
    `Можно: пользоваться промптами в своих мультиках и проектах, в том числе коммерческих.\n` +
    `Нельзя: передавать код другим, публиковать, продавать или раздавать материалы энциклопедии.\n` +
    `Каждый код личный, при распространении доступ по нему закрывается.\n\n` +
    `Нажмите «Оплатить ${price(env)} ₽». После оплаты вернитесь в этот чат: код придёт сюда сам в течение минуты, ин шаа Аллах.`,
  paid: (code: string, link: string) =>
    `Джазакиллаху хайран за покупку! 🤍\n\n` +
    `Ваш личный код доступа:\n<code>${esc(code)}</code>\n(нажмите на код, чтобы скопировать)\n\n` +
    `Откройте энциклопедию: ${esc(link)}\n` +
    `Введите код один раз на каждом устройстве. Пожалуйста, не передавайте его другим.\n\n` +
    `Если код потеряется, нажмите /my, и бот пришлёт его снова.`,
  help: `Если что-то не получилось с оплатой или кодом, напишите сюда, в этот чат, своими словами. Владелица энциклопедии увидит сообщение и ответит, ин шаа Аллах.\n\nКоманды:\n/buy — купить энциклопедию\n/my — мой код доступа`,
  adminHelp:
    `<b>Команды владелицы</b>\n` +
    `/sales — последние продажи и итог\n` +
    `/newcode заметка — создать код вручную (подарок, оплата переводом)\n` +
    `/check КОД — чей это код\n` +
    `/revoke КОД — закрыть доступ по коду\n` +
    `/unrevoke КОД — вернуть доступ\n` +
    `/reply id текст — ответить покупательнице по её номеру`,
};

const buyButton = (env: BotEnv): Markup => ({ inline_keyboard: [[{ text: `Купить за ${price(env)} ₽`, callback_data: "buy" }]] });
const openButton = (link: string): Markup => ({ inline_keyboard: [[{ text: "Открыть энциклопедию", url: link }]] });

// ───────────────────────── Хранилище ─────────────────────────

interface CodeRecord {
  by: "sale" | "manual";
  at: string;
  tg?: number;
  name?: string;
  username?: string;
  order?: string;
  sum?: string;
  note?: string;
  revoked?: boolean;
}

async function getJson<T>(kv: KVLike, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Ключ для списка продаж: новые идут первыми. */
const saleKey = (ts: number, order: string) => `sale:${String(9_999_999_999_999 - ts).padStart(13, "0")}:${order}`;

async function addUserCode(kv: KVLike, tgId: number, code: string) {
  const list = (await getJson<string[]>(kv, `user:${tgId}`)) ?? [];
  if (!list.includes(code)) list.push(code);
  await kv.put(`user:${tgId}`, JSON.stringify(list));
}

async function notifyAdmin(env: BotEnv, text: string) {
  const chat = await env.ENC_KV?.get("admin:chat");
  if (chat) await send(env, chat, text);
}

// ───────────────────────── Обработка оплаты ─────────────────────────

const plain = (text: string, status = 200) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function handleProdamus(request: Request, env: BotEnv, siteOrigin: string): Promise<Response> {
  if (!env.PRODAMUS_KEY || !env.ENC_KV) return plain("not configured", 503);
  const body = await request.text();
  const sign = (request.headers.get("sign") ?? "").trim().toLowerCase();
  if (!sign) return plain("no sign", 400);
  const data = parsePhpForm(body);
  const expected = await prodamusSign(data, env.PRODAMUS_KEY);
  if (!safeEqual(expected, sign)) {
    console.log("prodamus: bad signature");
    return plain("bad sign", 401);
  }

  const str = (k: string) => (typeof data[k] === "string" ? (data[k] as string) : "");
  const status = str("payment_status");
  if (status && status !== "success") return plain("ignored: " + status);

  const kv = env.ENC_KV;
  const orderField = [str("order_num"), str("order_id"), str("customer_extra")].find((s) => ORDER_RE.test(s)) ?? "";
  const m = orderField.match(ORDER_RE);
  if (!m) {
    // Оплата пришла не из бота (например, по общей ссылке) — сообщаем владелице, чтобы выдала код вручную.
    await notifyAdmin(
      env,
      `Пришла оплата без номера заказа из бота, код не выдан автоматически.\n` +
        `Сумма: ${esc(str("sum"))} ₽\nТелефон: ${esc(str("customer_phone"))}\nПочта: ${esc(str("customer_email"))}\n` +
        `Заказ Продамуса: ${esc(str("order_id"))}\n\nМожно выдать код командой /newcode`,
    );
    return plain("ok: no bot order");
  }
  const orderNum = m[0].toLowerCase();
  const tgId = Number(m[1]);

  // Повторное уведомление по тому же заказу: ничего не делаем второй раз.
  if (await kv.get(`order:${orderNum}`)) return plain("ok: duplicate");

  const code = await codeForOrder(env.PRODAMUS_KEY, orderNum);
  const who = (await getJson<{ name?: string; username?: string }>(kv, `chat:${tgId}`)) ?? {};
  const now = Date.now();
  const record: CodeRecord = {
    by: "sale",
    at: new Date(now).toISOString(),
    tg: tgId,
    name: who.name,
    username: who.username,
    order: orderNum,
    sum: str("sum"),
  };
  // Сначала записываем код (если хранилище сбоит — отвечаем 500, Продамус повторит уведомление).
  await kv.put(`code:${code}`, JSON.stringify(record));
  await addUserCode(kv, tgId, code);
  await kv.put(saleKey(now, orderNum), JSON.stringify({ code, tg: tgId, name: who.name, username: who.username, sum: str("sum"), at: record.at }));

  const link = `${siteOrigin}/encyclopedia/`;
  await send(env, tgId, texts.paid(code, link), openButton(link));
  await notifyAdmin(
    env,
    `🤍 Новая продажа: ${esc(str("sum") || price(env))} ₽\n` +
      `Кто: ${esc(who.name ?? "—")}${who.username ? " @" + esc(who.username) : ""} (id ${tgId})\n` +
      `Код: <code>${code}</code>\nЗаказ: ${esc(orderNum)}`,
  );
  await kv.put(`order:${orderNum}`, code);
  return plain("ok");
}

// ───────────────────────── Обработка сообщений ─────────────────────────

async function offer(env: BotEnv, chatId: number) {
  const kv = env.ENC_KV!;
  const order = `enc-${chatId}-${randomCode().replace(/-/g, "").slice(0, 8).toLowerCase()}`;
  const botUsername = (await kv.get("bot:username")) ?? undefined;
  const url = buildPaymentUrl(env, order, botUsername);
  await send(env, chatId, texts.terms(env), { inline_keyboard: [[{ text: `Оплатить ${price(env)} ₽`, url }]] });
}

async function myCodes(env: BotEnv, chatId: number, siteOrigin: string) {
  const list = (await getJson<string[]>(env.ENC_KV!, `user:${chatId}`)) ?? [];
  const link = `${siteOrigin}/encyclopedia/`;
  if (!list.length) {
    await send(env, chatId, "У вас пока нет кода доступа. Чтобы купить энциклопедию, нажмите кнопку ниже.", buyButton(env));
    return;
  }
  const lines = list.map((c) => `<code>${esc(c)}</code>`).join("\n");
  await send(env, chatId, `Ваш код доступа:\n${lines}\n\nЭнциклопедия: ${esc(link)}`, openButton(link));
}

async function sales(env: BotEnv, chatId: number) {
  const kv = env.ENC_KV!;
  let cursor: string | undefined;
  const keys: string[] = [];
  do {
    const page = await kv.list({ prefix: "sale:", cursor });
    keys.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && keys.length < 5000);
  if (!keys.length) {
    await send(env, chatId, "Продаж пока нет.");
    return;
  }
  const latest = await Promise.all(keys.slice(0, 15).map((k) => getJson<any>(kv, k)));
  const lines = latest
    .filter(Boolean)
    .map((s) => `${s.at.slice(0, 10)} · ${esc(s.sum)} ₽ · ${esc(s.name ?? "")}${s.username ? " @" + esc(s.username) : ""} · <code>${esc(s.code)}</code>`);
  await send(env, chatId, `<b>Всего продаж: ${keys.length}</b>\n\nПоследние:\n${lines.join("\n")}`);
}

async function adminCommand(env: BotEnv, chatId: number, cmd: string, arg: string): Promise<boolean> {
  const kv = env.ENC_KV!;
  const codeArg = arg.trim().toUpperCase().replace(/\s+/g, "");
  switch (cmd) {
    case "/admin":
      await send(env, chatId, texts.adminHelp);
      return true;
    case "/sales":
      await sales(env, chatId);
      return true;
    case "/newcode": {
      const code = randomCode();
      const rec: CodeRecord = { by: "manual", at: new Date().toISOString(), note: arg.trim() || undefined };
      await kv.put(`code:${code}`, JSON.stringify(rec));
      await send(env, chatId, `Новый код: <code>${code}</code>${rec.note ? `\nЗаметка: ${esc(rec.note)}` : ""}\n\nЕго можно переслать покупательнице вместе со ссылкой на энциклопедию.`);
      return true;
    }
    case "/check":
    case "/revoke":
    case "/unrevoke": {
      if (!BOT_CODE_RE.test(codeArg)) {
        await send(env, chatId, `Напишите код после команды, например: <code>${cmd} ABCD-EFGH-JKMN</code>\n(коды из файла kody-dostupa.txt закрываются отдельно, через сайт)`);
        return true;
      }
      const rec = await getJson<CodeRecord>(kv, `code:${codeArg}`);
      if (!rec) {
        await send(env, chatId, "Такого кода бот не выдавал.");
        return true;
      }
      if (cmd !== "/check") {
        rec.revoked = cmd === "/revoke";
        await kv.put(`code:${codeArg}`, JSON.stringify(rec));
        cache.delete(codeArg);
      }
      const who = rec.by === "sale" ? `${esc(rec.name ?? "")}${rec.username ? " @" + esc(rec.username) : ""} (id ${rec.tg}), заказ ${esc(rec.order)}` : `создан вручную${rec.note ? ": " + esc(rec.note) : ""}`;
      const state = rec.revoked ? "доступ закрыт" : "действует";
      const note = cmd === "/check" ? "" : "\nСайт применит изменение в течение 10 минут.";
      await send(env, chatId, `<code>${codeArg}</code>: ${state}\n${rec.at.slice(0, 10)}, ${who}${note}`);
      return true;
    }
    case "/reply": {
      const m = arg.match(/^\s*(\d+)\s+([\s\S]+)$/);
      if (!m) {
        await send(env, chatId, "Напишите так: <code>/reply 123456789 текст ответа</code>");
        return true;
      }
      const r = await send(env, m[1], esc(m[2]));
      await send(env, chatId, r.ok ? "Отправлено." : "Не получилось отправить: возможно, она не запускала бота.");
      return true;
    }
  }
  return false;
}

export async function handleTelegram(request: Request, env: BotEnv, siteOrigin: string): Promise<Response> {
  if (!env.BOT_TOKEN || !env.ENC_KV) return plain("not configured", 503);
  const secret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!safeEqual(secret, await webhookSecret(env))) return plain("forbidden", 403);
  const update: any = await request.json().catch(() => null);
  try {
    await handleUpdate(update, env, siteOrigin);
  } catch (e) {
    console.log("telegram update error", String(e));
  }
  // Всегда 200, иначе Telegram будет бесконечно присылать то же сообщение.
  return plain("ok");
}

async function handleUpdate(update: any, env: BotEnv, siteOrigin: string) {
  const kv = env.ENC_KV!;
  if (update?.callback_query) {
    const q = update.callback_query;
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id });
    if (q.data === "buy" && q.message?.chat?.type === "private") await offer(env, q.message.chat.id);
    return;
  }
  const msg = update?.message;
  if (!msg || msg.chat?.type !== "private" || !msg.from) return;
  const chatId: number = msg.chat.id;
  const from = msg.from;
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ");
  await kv.put(`chat:${chatId}`, JSON.stringify({ name, username: from.username }));
  const admin = isAdmin(env, from);
  if (admin && (await kv.get("admin:chat")) !== String(chatId)) await kv.put("admin:chat", String(chatId));

  const text: string = (msg.text ?? "").trim();
  const rawCmd = text.split(/\s+/)[0] ?? "";
  const cmd = rawCmd.startsWith("/") ? rawCmd.split("@")[0].toLowerCase() : "";
  const arg = text.slice(rawCmd.length);

  if (admin && cmd && (await adminCommand(env, chatId, cmd, arg))) return;

  switch (cmd) {
    case "/start":
      await send(env, chatId, texts.hello(env), buyButton(env));
      if (admin) await send(env, chatId, "Вы вошли как владелица: сюда будут приходить продажи.\n\n" + texts.adminHelp);
      return;
    case "/buy":
      await offer(env, chatId);
      return;
    case "/my":
      await myCodes(env, chatId, siteOrigin);
      return;
    case "/help":
      await send(env, chatId, texts.help);
      return;
  }
  if (admin) {
    await send(env, chatId, texts.adminHelp);
    return;
  }
  // Любое другое сообщение пересылаем владелице как вопрос.
  const adminChat = await kv.get("admin:chat");
  if (adminChat && text) {
    await send(
      env,
      adminChat,
      `💬 Сообщение от ${esc(name)}${from.username ? " @" + esc(from.username) : ""} (id ${chatId}):\n${esc(text)}\n\nОтветить: <code>/reply ${chatId} </code>текст`,
    );
    await send(env, chatId, "Спасибо, сообщение передано. Ответ придёт сюда, ин шаа Аллах.");
  } else {
    await send(env, chatId, texts.help, buyButton(env));
  }
}

// ───────────────────────── Подключение ─────────────────────────

function page(title: string, rows: string[]): Response {
  const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><style>body{font:17px/1.55 system-ui,sans-serif;background:#1E1A17;color:#FBF7EF;padding:24px;max-width:560px;margin:auto}li{margin:8px 0}b{color:#E3A04A}</style></head>
<body><h1>${esc(title)}</h1><ul>${rows.map((r) => `<li>${r}</li>`).join("")}</ul></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export async function handleSetup(env: BotEnv, siteOrigin: string): Promise<Response> {
  const rows: string[] = [];
  const missing = (
    [
      ["BOT_TOKEN", "токен бота из @BotFather"],
      ["PRODAMUS_URL", "адрес вашей платёжной страницы Продамуса"],
      ["PRODAMUS_KEY", "секретный ключ Продамуса"],
      ["ADMIN_USERNAME", "ваш ник в Telegram без @"],
    ] as const
  ).filter(([k]) => !env[k]);
  for (const [k, what] of missing) rows.push(`❌ Не введено: <b>${k}</b> (${what})`);
  if (!env.ENC_KV) rows.push("❌ Нет хранилища ENC_KV: сайт ещё не обновился, попробуйте через 10 минут");
  if (!env.BOT_TOKEN || !env.ENC_KV) return page("Бот пока не подключён", rows);

  const me = await tg(env, "getMe", {});
  if (!me.ok) return page("Бот пока не подключён", [...rows, "❌ Telegram не принял токен. Проверьте BOT_TOKEN: его нужно скопировать из @BotFather целиком."]);
  await env.ENC_KV.put("bot:username", me.result.username);

  const hook = await tg(env, "setWebhook", {
    url: `${siteOrigin}${BOT_PREFIX}telegram`,
    secret_token: await webhookSecret(env),
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: false,
  });
  rows.unshift(hook.ok ? `✅ Бот @${esc(me.result.username)} подключён к сайту` : `❌ Не удалось подключить бота: ${esc(hook.description)}`);
  await tg(env, "setMyCommands", {
    commands: [
      { command: "start", description: "Начать" },
      { command: "buy", description: "Купить энциклопедию" },
      { command: "my", description: "Мой код доступа" },
      { command: "help", description: "Помощь" },
    ],
  });
  await tg(env, "setMyDescription", { description: texts.description(env) });
  await tg(env, "setMyShortDescription", { short_description: texts.short });
  rows.push(`Цена в боте: <b>${price(env)} ₽</b>`);
  rows.push(`Адрес для уведомлений в Продамусе: <b>${esc(siteOrigin + BOT_PREFIX + "prodamus")}</b>`);
  rows.push(`Откройте бота: <a style="color:#E3A04A" href="https://t.me/${esc(me.result.username)}">t.me/${esc(me.result.username)}</a> и нажмите «Старт», чтобы он узнал вас как владелицу.`);
  return page(missing.length ? "Бот подключён, но не всё введено" : "Готово", rows);
}

export async function handleBot(request: Request, env: BotEnv): Promise<Response> {
  const url = new URL(request.url);
  const siteOrigin = url.origin;
  const path = url.pathname.slice(BOT_PREFIX.length);
  if (path === "setup" && request.method === "GET") return handleSetup(env, siteOrigin);
  if (path === "telegram" && request.method === "POST") return handleTelegram(request, env, siteOrigin);
  if (path === "prodamus" && request.method === "POST") return handleProdamus(request, env, siteOrigin);
  if (path === "prodamus") return plain("ok"); // Продамус может проверить адрес обычным запросом
  return plain("not found", 404);
}
