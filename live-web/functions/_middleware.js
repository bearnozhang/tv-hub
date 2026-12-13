/* 整站登录保护（Cloudflare Pages Functions middleware）。
 *
 * 账号：Pages 环境变量（Secret）LIVE_USER / LIVE_PASS —— 由站点主人在 Cloudflare 后台设置，
 *       仓库与部署脚本里都不出现。
 * 会话：Cookie lt_s = base64url(payload).base64url(HMAC-SHA256)，HttpOnly; Secure; SameSite=Lax。
 *       签名密钥 = SESSION_SECRET，签名内容还混入了 LIVE_USER/LIVE_PASS，
 *       所以改密码后旧会话全部自动失效。
 * 失败即关闭（fail closed）：LIVE_USER / LIVE_PASS / SESSION_SECRET 任一缺失，
 *       登录页显示「未配置账号」，任何人都登录不了，也拿不到任何页面/频道表。
 */
const COOKIE = "lt_s";
const MAX_AGE = 30 * 24 * 3600; // 30 天
const PUBLIC_PATHS = new Set(["/login", "/logout", "/robots.txt", "/favicon.ico"]);
const enc = new TextEncoder();

function b64u(buf) {
  let s = "";
  const a = new Uint8Array(buf);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64uToStr(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
}
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
// 常量时间比较：先各自 HMAC 成定长再逐字节比，避免长度与时序泄露
async function safeEqual(a, b, secret) {
  const [x, y] = await Promise.all([hmac(secret, "cmp:" + a), hmac(secret, "cmp:" + b)]);
  let d = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
function configured(env) {
  return !!(env.LIVE_USER && env.LIVE_PASS && env.SESSION_SECRET);
}
function sigMaterial(env, payload) {
  return payload + "|" + env.LIVE_USER + "|" + env.LIVE_PASS;
}
async function makeSession(env) {
  const payload = b64u(enc.encode(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + MAX_AGE })));
  return payload + "." + (await hmac(env.SESSION_SECRET, sigMaterial(env, payload)));
}
async function validSession(env, cookieHeader) {
  if (!configured(env) || !cookieHeader) return false;
  const m = cookieHeader.match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([^;]+)"));
  if (!m) return false;
  const [payload, sig] = m[1].split(".");
  if (!payload || !sig) return false;
  const expect = await hmac(env.SESSION_SECRET, sigMaterial(env, payload));
  if (!(await safeEqual(sig, expect, env.SESSION_SECRET))) return false;
  try {
    const p = JSON.parse(b64uToStr(payload));
    return typeof p.exp === "number" && p.exp > Date.now() / 1000;
  } catch (e) {
    return false;
  }
}

const SEC_HEADERS = {
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};
function withHeaders(resp, extra) {
  const r = new Response(resp.body, resp);
  for (const [k, v] of Object.entries({ ...SEC_HEADERS, ...(extra || {}) })) r.headers.set(k, v);
  return r;
}

function loginPage(env, msg, status) {
  const ok = configured(env);
  const body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>登录</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#111418;color:#e6e8eb;font:15px/1.4 system-ui,"PingFang SC","Microsoft YaHei",sans-serif}
form{width:min(92vw,340px);background:#181c21;border:1px solid #262b31;border-radius:12px;padding:22px}
h1{font-size:18px;margin:0 0 16px}input{width:100%;margin:6px 0 12px;padding:11px 12px;border-radius:8px;border:1px solid #333a42;background:#1b2026;color:inherit;font-size:16px}
button{width:100%;padding:11px;border:0;border-radius:8px;background:#2f6fed;color:#fff;font-size:16px;cursor:pointer}button:disabled{background:#3a414a;cursor:not-allowed}
.msg{color:#ff8a80;font-size:14px;margin:0 0 10px}
</style></head><body>
<form method="post" action="/login" autocomplete="on">
<h1>直播 · 登录</h1>
${!ok ? '<p class="msg">未配置账号</p>' : msg ? `<p class="msg">${msg}</p>` : ""}
<label>账号<input name="u" autocomplete="username" required ${ok ? "autofocus" : "disabled"}></label>
<label>密码<input name="p" type="password" autocomplete="current-password" required ${ok ? "" : "disabled"}></label>
<button type="submit" ${ok ? "" : "disabled"}>登录</button>
</form></body></html>`;
  return new Response(body, {
    status: status || (ok ? 200 : 503),
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...SEC_HEADERS },
  });
}

function redirect(to, extra) {
  return new Response(null, { status: 302, headers: { Location: to, "Cache-Control": "no-store", ...SEC_HEADERS, ...(extra || {}) } });
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/robots.txt") {
    return new Response("User-agent: *\nDisallow: /\n", { headers: { "Content-Type": "text/plain", ...SEC_HEADERS } });
  }

  if (path === "/logout") {
    return redirect("/login", { "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
  }

  if (path === "/login") {
    if (request.method === "POST") {
      if (!configured(env)) return loginPage(env, "", 503);
      let u = "", p = "";
      try {
        const f = await request.formData();
        u = String(f.get("u") || "");
        p = String(f.get("p") || "");
      } catch (e) {}
      const okU = await safeEqual(u, env.LIVE_USER, env.SESSION_SECRET);
      const okP = await safeEqual(p, env.LIVE_PASS, env.SESSION_SECRET);
      if (okU && okP) {
        const tok = await makeSession(env);
        return redirect("/", { "Set-Cookie": `${COOKIE}=${tok}; Path=/; Max-Age=${MAX_AGE}; HttpOnly; Secure; SameSite=Lax` });
      }
      await new Promise((r) => setTimeout(r, 800)); // 减缓暴力尝试
      return loginPage(env, "账号或密码错误", 401);
    }
    if (await validSession(env, request.headers.get("Cookie"))) return redirect("/");
    return loginPage(env);
  }

  if (PUBLIC_PATHS.has(path)) return withHeaders(await next());

  if (!(await validSession(env, request.headers.get("Cookie")))) {
    if (request.method === "GET" || request.method === "HEAD") return redirect("/login");
    return new Response("unauthorized", { status: 401, headers: SEC_HEADERS });
  }
  return withHeaders(await next(), { "Cache-Control": "private, no-cache" });
}
