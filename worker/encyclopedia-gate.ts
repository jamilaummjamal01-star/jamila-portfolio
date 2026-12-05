/**
 * Закрытый доступ к /encyclopedia/ по коду.
 *
 * Коды и секрет хранятся в настройках Worker в Cloudflare (не в репозитории):
 *   ENC_CODES  — список кодов через запятую или с новой строки, например "ALIA-7K2Q, SARA-9MXD"
 *   ENC_SECRET — любая длинная случайная строка для подписи cookie
 * Убрать код из ENC_CODES = закрыть доступ этому человеку (cookie перестанет действовать).
 */

export interface GateEnv {
  ASSETS: Fetcher;
  ENC_CODES?: string;
  ENC_SECRET?: string;
}

const PREFIX = "/encyclopedia";
const COOKIE = "enc_access";
const YEAR = 60 * 60 * 24 * 365;
const enc = new TextEncoder();

export function isEncyclopediaPath(pathname: string): boolean {
  return pathname === PREFIX || pathname.startsWith(PREFIX + "/");
}

const norm = (s: string) => s.trim().toUpperCase().replace(/\s+/g, "");

function codeList(env: GateEnv): Set<string> {
  return new Set((env.ENC_CODES ?? "").split(/[,\n;]/).map(norm).filter(Boolean));
}

async function sign(code: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(code)));
  return btoa(String.fromCharCode(...mac)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

async function hasAccess(request: Request, env: GateEnv): Promise<boolean> {
  if (!env.ENC_SECRET) return false;
  const value = readCookie(request, COOKIE);
  if (!value) return false;
  const dot = value.lastIndexOf(".");
  if (dot < 1) return false;
  const code = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  if (!codeList(env).has(code)) return false;
  return safeEqual(sig, await sign(code, env.ENC_SECRET));
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function loginPage(message = "", status = 200): Response {
  const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Вход · Энциклопедия стилей для мультиков</title>
<link href="https://fonts.googleapis.com/css2?family=Lora:wght@700&family=Manrope:wght@400;700;800&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#1E1A17;color:#FBF7EF;font:16px/1.55 Manrope,system-ui,sans-serif;padding:20px}
.c{width:min(100%,420px)}.k{color:#E3A04A;font-weight:800;font-size:13px;letter-spacing:.12em;text-transform:uppercase}
h1{font:700 clamp(32px,8vw,42px)/1.08 Lora,serif;margin:10px 0 12px}p{color:#D9D1C4;margin:0 0 22px}
input{width:100%;font:18px/1.2 Manrope,sans-serif;letter-spacing:.06em;text-transform:uppercase;padding:15px 16px;border-radius:14px;border:1px solid rgba(251,247,239,.3);background:#2A2522;color:#FBF7EF}
button{width:100%;margin-top:12px;min-height:54px;border:0;border-radius:14px;background:#E3A04A;color:#221E1B;font:800 17px Manrope,sans-serif;cursor:pointer}
input:focus-visible,button:focus-visible{outline:3px solid #E3A04A;outline-offset:2px}.e{color:#FF9C8A;margin:12px 0 0;font-weight:700}
</style></head><body><main class="c"><div class="k">Курс «Моушен и мультики»</div><h1>Энциклопедия стилей для мультиков</h1>
<p>Введите код доступа, который вы получили после покупки. Вводить его нужно один раз на каждом устройстве.</p>
<form method="post" action="${PREFIX}/login"><label for="code" style="position:absolute;left:-9999px">Код доступа</label>
<input id="code" name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="Код доступа" required>
<input type="hidden" name="hash" id="h"><button type="submit">Открыть энциклопедию</button>
${message ? `<p class="e" role="alert">${esc(message)}</p>` : ""}</form></main>
<script>document.getElementById('h').value=location.hash.slice(0,8)</script></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" },
  });
}

export async function handleEncyclopedia(request: Request, env: GateEnv): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === `${PREFIX}/login` && request.method === "POST") {
    const form = await request.formData();
    const code = norm(String(form.get("code") ?? ""));
    const hash = String(form.get("hash") ?? "");
    if (!env.ENC_SECRET || !code || !codeList(env).has(code)) {
      return loginPage("Код не подошёл. Проверьте его и попробуйте ещё раз.", 401);
    }
    const value = `${code}.${await sign(code, env.ENC_SECRET)}`;
    const target = `${PREFIX}/` + (/^#s\d{1,2}$/.test(hash) ? hash : "");
    return new Response(null, {
      status: 303,
      headers: {
        location: target,
        "set-cookie": `${COOKIE}=${encodeURIComponent(value)}; Path=${PREFIX}; Max-Age=${YEAR}; HttpOnly; Secure; SameSite=Lax`,
        "cache-control": "no-store",
      },
    });
  }

  if (url.pathname === `${PREFIX}/logout`) {
    return new Response(null, {
      status: 303,
      headers: { location: `${PREFIX}/`, "set-cookie": `${COOKIE}=; Path=${PREFIX}; Max-Age=0; HttpOnly; Secure; SameSite=Lax` },
    });
  }

  if (!(await hasAccess(request, env))) {
    const isPage = url.pathname === PREFIX || url.pathname === `${PREFIX}/` || url.pathname.endsWith(".html");
    return isPage ? loginPage() : new Response("Нужен код доступа", { status: 401, headers: { "cache-control": "no-store" } });
  }

  const res = await env.ASSETS.fetch(request);
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "private, no-store");
  out.headers.set("x-robots-tag", "noindex, nofollow");
  return out;
}
