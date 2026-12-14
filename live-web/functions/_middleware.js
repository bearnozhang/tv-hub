/* 整站登录保护 + 安全加固（Cloudflare Pages Functions middleware）。
 *
 * 账号：Pages 环境变量（Secret）LIVE_USER / LIVE_PASS —— 由站点主人在 Cloudflare 后台设置，
 *       仓库与部署脚本里都不出现。
 * 会话：Cookie __Host-lt_s = base64url(payload).base64url(HMAC-SHA256)，HttpOnly; Secure; SameSite=Lax。
 *       签名密钥 = SESSION_SECRET，签名内容还混入了 LIVE_USER/LIVE_PASS，
 *       所以改密码后旧会话全部自动失效。
 * 失败即关闭（fail closed）：LIVE_USER / LIVE_PASS / SESSION_SECRET 任一缺失，
 *       登录页显示「未配置账号」，任何人都登录不了，也拿不到任何页面/频道表。
 *
 * 加固（防自动化/AI 扫描器）：
 *   - 登录：常量时间比较；账号错/密码错/被限流 → 同一提示、同一状态码、统一的响应时长
 *     （失败一律补足到 ~1s + 随机抖动）；请求体上限 2KB；只收表单；校验 Origin。
 *   - 防爆破：按 IP（IPv6 按 /64）计失败次数，存 KV（绑定名 LOGIN_KV），
 *     15 分钟内失败 5 次锁 15 分钟，累计 20 次锁 24 小时；KV 不可用时退回进程内计数（弱）。
 *   - 白名单路由：未登录只能到 /login /logout /robots.txt；登录后也只放行已知的几个静态文件，
 *     其他路径一律纯文本 404（Pages 默认会把未知路径回落到 index.html，这里截住）。
 *   - 每个响应都带严格 CSP、HSTS、frame-ancestors 'none' 等安全头；去掉 Pages 默认的
 *     Access-Control-Allow-Origin: *；异常统一返回不带堆栈的纯文本。
 */
const COOKIE = "__Host-lt_s";
const OLD_COOKIE = "lt_s";
const MAX_AGE = 30 * 24 * 3600; // 30 天
const MAX_BODY = 2048; // 登录请求体上限（字节）
const FAIL_MIN_MS = 1000; // 失败响应最短耗时
const FAIL_JITTER_MS = 300;
const WINDOW_S = 15 * 60; // 计数窗口
const SOFT_LIMIT = 5; // 窗口内失败次数 → 锁 LOCK_S
const LOCK_S = 15 * 60;
const HARD_LIMIT = 20; // 累计失败次数 → 锁 HARD_LOCK_S
const HARD_LOCK_S = 24 * 3600;

// 登录后才能访问的已知静态资源（其余一律 404）
const APP_PATHS = new Set(["/", "/index.html", "/app.js", "/app.css", "/vendor/hls.min.js", "/channels.json"]);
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
  const m = cookieHeader.match(/(?:^|;\s*)__Host-lt_s=([^;]+)/);
  if (!m || m[1].length > 512) return false;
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

/* ---------------- 安全头 ---------------- */
const BASE_HEADERS = {
  "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Permissions-Policy":
    "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), " +
    "browsing-topics=(), interest-cohort=(), autoplay=(self), fullscreen=(self), picture-in-picture=(self)",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Permitted-Cross-Domain-Policies": "none",
  "Cache-Control": "no-store",
};
// 播放器页：脚本/样式只许同源；流来自第三方 https 主机（media/connect 放开 https:），
// hls.js 用 MSE（blob: 媒体地址）和 blob: worker。
const APP_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "media-src 'self' blob: https:",
  "frame-src 'none'",
  "connect-src 'self' https:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ");
const PLAIN_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// Pages/上游可能带上的、会泄露信息或放宽跨域的头
const STRIP = ["access-control-allow-origin", "access-control-allow-credentials", "x-powered-by", "server-timing", "etag", "last-modified"];

function secure(resp, csp) {
  const r = new Response(resp.body, resp);
  for (const h of STRIP) r.headers.delete(h);
  for (const [k, v] of Object.entries(BASE_HEADERS)) r.headers.set(k, v);
  r.headers.set("Content-Security-Policy", csp || PLAIN_CSP);
  return r;
}
function plain(text, status, extra) {
  return secure(new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...(extra || {}) } }));
}
function redirect(to, extra) {
  return secure(new Response(null, { status: 302, headers: { Location: to, ...(extra || {}) } }));
}

/* ---------------- 登录页 ---------------- */
function nonce() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return b64u(a);
}
function loginPage(env, msg, status, extra) {
  const ok = configured(env);
  const n = nonce();
  const body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>登录</title>
<style nonce="${n}">
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#111418;color:#e6e8eb;font:15px/1.4 system-ui,"PingFang SC","Microsoft YaHei",sans-serif}
form{width:min(92vw,340px);background:#181c21;border:1px solid #262b31;border-radius:12px;padding:22px}
h1{font-size:18px;margin:0 0 16px}input{width:100%;margin:6px 0 12px;padding:11px 12px;border-radius:8px;border:1px solid #333a42;background:#1b2026;color:inherit;font-size:16px}
button{width:100%;padding:11px;border:0;border-radius:8px;background:#2f6fed;color:#fff;font-size:16px;cursor:pointer}button:disabled{background:#3a414a;cursor:not-allowed}
.msg{color:#ff8a80;font-size:14px;margin:0 0 10px}
</style></head><body>
<form method="post" action="/login" autocomplete="on">
<h1>直播 · 登录</h1>
${!ok ? '<p class="msg">未配置账号</p>' : msg ? `<p class="msg">${msg}</p>` : ""}
<label>账号<input name="u" maxlength="128" autocomplete="username" required ${ok ? "autofocus" : "disabled"}></label>
<label>密码<input name="p" type="password" maxlength="256" autocomplete="current-password" required ${ok ? "" : "disabled"}></label>
<button type="submit" ${ok ? "" : "disabled"}>登录</button>
</form></body></html>`;
  const csp = `default-src 'none'; style-src 'nonce-${n}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`;
  return secure(
    new Response(body, { status: status || (ok ? 200 : 503), headers: { "Content-Type": "text/html; charset=utf-8", ...(extra || {}) } }),
    csp
  );
}

/* ---------------- 防爆破 ---------------- */
const memFails = new Map(); // 进程内兜底（同一 isolate 内有效，弱）
function clientKey(request) {
  let ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (ip.includes(":")) ip = ip.split(":").slice(0, 4).join(":") + "::/64";
  return "f:" + ip;
}
async function getRec(env, key) {
  const now = Math.floor(Date.now() / 1000);
  let rec = null;
  if (env.LOGIN_KV) {
    try {
      rec = await env.LOGIN_KV.get(key, "json");
    } catch (e) {}
  }
  const m = memFails.get(key);
  if (m && (!rec || (m.total || 0) > (rec.total || 0))) rec = m; // 取两者中更严的
  if (!rec) return { n: 0, total: 0, start: now, until: 0 };
  if (now - rec.start > WINDOW_S) rec = { ...rec, n: 0, start: now };
  return rec;
}
async function recordFail(env, key, rec) {
  const now = Math.floor(Date.now() / 1000);
  const r = { n: (rec.n || 0) + 1, total: (rec.total || 0) + 1, start: rec.start || now, until: rec.until || 0 };
  if (r.total >= HARD_LIMIT) r.until = now + HARD_LOCK_S;
  else if (r.n >= SOFT_LIMIT) r.until = Math.max(r.until, now + LOCK_S);
  memFails.set(key, r);
  if (memFails.size > 5000) memFails.delete(memFails.keys().next().value);
  if (env.LOGIN_KV) {
    try {
      await env.LOGIN_KV.put(key, JSON.stringify(r), { expirationTtl: Math.max(120, (r.until > now ? r.until - now : 0) + HARD_LOCK_S) });
    } catch (e) {}
  }
  return r;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
async function padFailure(t0) {
  const j = new Uint32Array(1);
  crypto.getRandomValues(j);
  const target = FAIL_MIN_MS + (j[0] % FAIL_JITTER_MS);
  const left = target - (Date.now() - t0);
  if (left > 0) await sleep(left);
}

async function readForm(request) {
  const len = Number(request.headers.get("Content-Length") || "0");
  if (len > MAX_BODY) return null;
  const ct = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!ct.startsWith("application/x-www-form-urlencoded")) return { u: "", p: "" };
  if (!request.body) return { u: "", p: "" };
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      try { await reader.cancel(); } catch (e) {}
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.byteLength; }
  const f = new URLSearchParams(new TextDecoder().decode(buf));
  return { u: String(f.get("u") || "").slice(0, 256), p: String(f.get("p") || "").slice(0, 512) };
}

const FAIL_MSG = "账号或密码错误，或尝试过于频繁，请稍后再试";

async function handleLoginPost(request, env) {
  const t0 = Date.now();
  if (!configured(env)) return loginPage(env, "", 503);
  const origin = request.headers.get("Origin");
  const self = new URL(request.url).origin;
  if (origin && origin !== "null" && origin !== self) {
    await padFailure(t0);
    return loginPage(env, FAIL_MSG, 401);
  }
  const form = await readForm(request);
  if (form === null) return plain("Payload Too Large", 413);

  const key = clientKey(request);
  const rec = await getRec(env, key);
  const now = Math.floor(Date.now() / 1000);
  // 锁定期间也照常做比较，保证耗时一致；结果一律视为失败
  const okU = await safeEqual(form.u, env.LIVE_USER, env.SESSION_SECRET);
  const okP = await safeEqual(form.p, env.LIVE_PASS, env.SESSION_SECRET);
  const locked = rec.until && rec.until > now;
  if (okU && okP && !locked) {
    memFails.delete(key);
    if (env.LOGIN_KV) {
      try { await env.LOGIN_KV.delete(key); } catch (e) {}
    }
    const tok = await makeSession(env);
    return redirect("/", { "Set-Cookie": `${COOKIE}=${tok}; Path=/; Max-Age=${MAX_AGE}; HttpOnly; Secure; SameSite=Lax` });
  }
  if (!locked) await recordFail(env, key, rec);
  await padFailure(t0);
  // 账号错 / 密码错 / 被锁：同一提示、同一状态码
  return loginPage(env, FAIL_MSG, 401);
}


/* ---------------- 流中转 /proxy ----------------
 * 根因：直播源无 CORS/校验 Referer/只有 http/裸IP非标端口。
 * Workers fetch 禁止直连裸 IP（官方 known-issues），故裸 IP http 走
 * cloudflare:sockets 原生 TCP 发 HTTP/1.1；域名走 fetch。
 * playlist 按内容嗅探改写（.php/无扩展名也改），分片透传。仅登录可用。 */
const PROXY_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
function isIpHost(h) { return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":"); }
function isPrivateHost(raw) {
  // URL 已规范化十六进制/八进制/整数 IPv4；这里补尾点、IPv6 括号、
  // IPv4-mapped IPv6（::ffff:7f00:1）、链路本地与 ULA，防绕过正则。
  const h = String(raw || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) return true;
  if (h === "::1" || h === "::" || /^fe[89ab]/.test(h) || /^f[cd]/.test(h)) return true;
  const mapped = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16);
    return isPrivateHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return false;
}
function isBlockedHost(h) {
  return /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|googlevideo\.com)$/i.test(String(h || "").replace(/\.$/, ""));
}
function isAllowedProxyTarget(t) {
  return (t.protocol === "http:" || t.protocol === "https:") && !isPrivateHost(t.hostname) && !isBlockedHost(t.hostname);
}

// 裸 IP socket HTTP：返回 {status, headers:Map, body:ReadableStream, finalUrl}
async function socketHttp(t, range) {
  const { connect } = await import("cloudflare:sockets");
  const port = t.port ? Number(t.port) : 80;
  const socket = connect({ hostname: t.hostname, port }, { secureTransport: "off", allowHalfOpen: true });
  const writer = socket.writable.getWriter();
  const path = (t.pathname || "/") + t.search;
  const req = `GET ${path} HTTP/1.1\r\nHost: ${t.host}\r\nUser-Agent: ${PROXY_UA}\r\nReferer: ${t.origin}/\r\nAccept: */*\r\n${range ? `Range: ${range}\r\n` : ""}Connection: close\r\n\r\n`;
  await writer.write(enc.encode(req));
  writer.releaseLock(); // allowHalfOpen: 不关写端，避免整条socket被关
  const reader = socket.readable.getReader();
  let buf = new Uint8Array(0);
  const dec = new TextDecoder();
  let headEnd = -1;
  const headDeadline = Date.now() + 12000; // 裸IP源不回响应头时不许无限挂住
  while (headEnd < 0) {
    const remain = headDeadline - Date.now();
    if (remain <= 0) { try { await socket.close(); } catch (e) {} throw new Error("headers timeout"); }
    const { done, value } = await Promise.race([
      reader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("headers timeout")), remain)),
    ]).catch(async (e) => { try { await socket.close(); } catch (_) {} throw e; });
    if (done) break;
    const nb = new Uint8Array(buf.length + value.length); nb.set(buf); nb.set(value, buf.length); buf = nb;
    headEnd = dec.decode(buf).indexOf("\r\n\r\n");
    if (buf.length > 65536) throw new Error("headers too large");
  }
  if (headEnd < 0) throw new Error("no headers");
  const headText = dec.decode(buf.slice(0, headEnd));
  let rest = buf.slice(headEnd + 4);
  const lines = headText.split("\r\n");
  const status = Number((lines[0].match(/HTTP\/\d\.\d\s+(\d+)/) || [])[1] || 502);
  const headers = new Map();
  for (const l of lines.slice(1)) { const i = l.indexOf(":"); if (i > 0) headers.set(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()); }
  const chunked = /chunked/i.test(headers.get("transfer-encoding") || "");
  async function* gen() {
    let pending = rest;
    if (!chunked) {
      if (pending.length) yield pending;
      for (;;) { const { done, value } = await reader.read(); if (done) break; yield value; }
      return;
    }
    // chunked 解码
    let need = -1; // -1=读size行
    for (;;) {
      if (need === -1) {
        let idx = dec.decode(pending).indexOf("\r\n");
        while (idx < 0) {
          const { done, value } = await reader.read(); if (done) return;
          const nb = new Uint8Array(pending.length + value.length); nb.set(pending); nb.set(value, pending.length); pending = nb;
          idx = dec.decode(pending).indexOf("\r\n");
        }
        need = parseInt(dec.decode(pending.slice(0, idx)).split(";")[0], 16);
        pending = pending.slice(idx + 2);
        if (!need || isNaN(need)) return;
      }
      while (need > 0) {
        if (!pending.length) { const { done, value } = await reader.read(); if (done) return; pending = value; }
        const take = Math.min(need, pending.length);
        yield pending.slice(0, take); pending = pending.slice(take); need -= take;
      }
      // 吃掉 chunk 后 CRLF
      while (pending.length < 2) { const { done, value } = await reader.read(); if (done) return; const nb = new Uint8Array(pending.length + value.length); nb.set(pending); nb.set(value, pending.length); pending = nb; }
      pending = pending.slice(2); need = -1;
    }
  }
  const it = gen();
  const body = new ReadableStream({ async pull(c) { const { done, value } = await it.next(); if (done) c.close(); else c.enqueue(value); }, async cancel() { try { await socket.close(); } catch (e) {} } });
  return { status, headers, body, finalUrl: t.toString() };
}

async function fetchUpstream(t, range, referer) {
  // 裸 IP http：socket；其余 fetch（403 时换 Referer/UA 重试一档）
  if (t.protocol === "http:" && isIpHost(t.hostname)) {
    let r = await socketHttp(t, range);
    let hops = 0;
    while ([301,302,303,307,308].includes(r.status) && r.headers.get("location") && hops++ < 3) {
      const nt = new URL(r.headers.get("location"), t);
      if (!isAllowedProxyTarget(nt)) { try { await r.body.cancel(); } catch (e) {} throw new Error("redirect blocked"); }
      try { await r.body.cancel(); } catch (e) {}
      t = nt;
      r = (t.protocol === "http:" && isIpHost(t.hostname)) ? await socketHttp(t, range) : await fetchDomain(t, range, referer);
      if (r.finalUrl) { /* domain path already final */ }
    }
    return r;
  }
  return fetchDomain(t, range, referer);
}
async function fetchDomain(t, range, referer) {
  const attempts = [
    { "User-Agent": PROXY_UA, "Referer": referer || (t.origin + "/") },
    { "User-Agent": "okhttp/4.12.0" },
  ];
  let last, finalUrl = t.toString();
  for (let i = 0; i < attempts.length; i++) {
    // 手动跟随重定向：每一跳复检私网/YouTube，防公开源 302 跳进内网
    let cur = t, resp;
    for (let hop = 0; hop <= 3; hop++) {
      resp = await fetch(cur.toString(), {
        headers: { ...attempts[i], ...(range ? { Range: range } : {}) },
        redirect: "manual",
        signal: AbortSignal.timeout(12000),
      });
      finalUrl = cur.toString();
      if (![301, 302, 303, 307, 308].includes(resp.status) || !resp.headers.get("location")) break;
      if (hop === 3) break;
      const nt = new URL(resp.headers.get("location"), cur);
      try { await resp.body.cancel(); } catch (e) {}
      if (!isAllowedProxyTarget(nt)) throw new Error("redirect blocked");
      cur = nt;
    }
    last = resp;
    if (![401, 403].includes(resp.status) || i === attempts.length - 1) break;
    try { await resp.body.cancel(); } catch (e) {}
  }
  const headers = new Map();
  last.headers.forEach((v, k) => headers.set(k.toLowerCase(), v));
  return { status: last.status, headers, body: last.body, finalUrl, resp: last };
}

async function handleProxy(request, url) {
  const target = url.searchParams.get("u") || "";
  let t;
  try { t = new URL(target); } catch (e) { return plain("Bad Request", 400); }
  if (t.protocol !== "http:" && t.protocol !== "https:") return plain("Bad Request", 400);
  if (isPrivateHost(t.hostname)) return plain("Bad Request", 400);
  if (isBlockedHost(t.hostname)) return plain("Bad Gateway", 502);
  let referer = null;
  const rParam = url.searchParams.get("r");
  if (rParam) { try { const ru = new URL(rParam); if (/^https?:$/.test(ru.protocol)) referer = ru.origin + "/"; } catch (e) {} }
  const segLike = /\.(ts|mp4|m4s|aac|mp3|key|jpg|png)(\?|$)/i.test(t.pathname + t.search);
  let up;
  try { up = await fetchUpstream(t, segLike ? request.headers.get("Range") : null, referer); }
  catch (e) { return plain("Bad Gateway", 502); }
  const headers = new Headers();
  headers.set("Cache-Control", "no-store");
  headers.set("X-Upstream-Status", String(up.status));
  if (!segLike && up.status >= 200 && up.status < 300) {
    // 疑似 playlist：先窥首块字节嗅探。翡翠台等源分片无扩展名（/api/fct/123）
    // 或 init.txt，旧逻辑整段 text() 解码会把二进制分片损坏→必挂。
    // 非 #EXTM3U 开头一律原样二进制透传（首块+剩余流拼接，不缓冲整段）。
    let first, reader;
    try {
      reader = up.body.getReader();
      const r0 = await reader.read();
      first = r0.done ? new Uint8Array(0) : r0.value;
    } catch (e) { return plain("Bad Gateway", 502); }
    const head = new TextDecoder().decode(first.slice(0, 64)).trimStart();
    if (!head.startsWith("#EXTM3U")) {
      const body = new ReadableStream({
        async start(c) { if (first.length) c.enqueue(first); },
        async pull(c) { const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value); },
        async cancel() { try { await reader.cancel(); } catch (e) {} },
      });
      headers.set("Content-Type", up.headers.get("content-type") || "video/mp2t");
      return new Response(body, { status: up.status, headers });
    }
    let text;
    try {
      const chunks = [first]; let size = first.length;
      for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); size += value.length; if (size > 2 * 1024 * 1024) return plain("Bad Gateway", 502); }
      const buf = new Uint8Array(size); let o = 0;
      for (const c of chunks) { buf.set(c, o); o += c.length; }
      text = new TextDecoder().decode(buf);
    } catch (e) { return plain("Bad Gateway", 502); }
    if (text.trimStart().startsWith("#EXTM3U")) {
      const firstSeg = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#")) || "";
      if (/youtube\.com\/(watch|live\/)|youtu\.be\//i.test(firstSeg)) return plain("Bad Gateway", 502);
      const base = up.finalUrl || t.toString();
      const wrap = (ref) => {
        if (/^(data|blob):/i.test(ref) || ref.startsWith("/proxy?")) return ref;
        try { return "/proxy?u=" + encodeURIComponent(new URL(ref, base).toString()) + "&r=" + encodeURIComponent(base); }
        catch (e) { return ref; }
      };
      const out = text.split(/\r?\n/).map((line) => {
        const tr = line.trim();
        if (!tr) return line;
        if (tr.startsWith("#")) return line.replace(/URI=(?:"([^"]+)"|'([^']+)'|([^,\s]+))/g, (m, a, b, c) => 'URI="' + wrap(a || b || c) + '"');
        return wrap(tr);
      }).join("\n");
      headers.set("Content-Type", "application/vnd.apple.mpegurl");
      return new Response(out, { status: 200, headers });
    }
  }
  for (const h of ["content-type", "content-range", "accept-ranges"]) {
    const v = up.headers.get(h); if (v) headers.set(h, v);
  }
  if (!headers.get("content-type")) headers.set("Content-Type", "video/mp2t");
  return new Response(up.body, { status: up.status, headers });
}

/* ---------------- 路由 ---------------- */
async function route(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/robots.txt") return plain("User-agent: *\nDisallow: /\n", 200);

  if (path === "/logout") {
    const h = new Headers();
    h.append("Set-Cookie", `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    h.append("Set-Cookie", `${OLD_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    h.set("Location", "/login");
    return secure(new Response(null, { status: 302, headers: h }));
  }

  if (path === "/login") {
    if (method === "POST") return handleLoginPost(request, env);
    if (method !== "GET" && method !== "HEAD") return plain("Method Not Allowed", 405, { Allow: "GET, HEAD, POST" });
    if (await validSession(env, request.headers.get("Cookie"))) return redirect("/");
    return loginPage(env);
  }

  if (!(await validSession(env, request.headers.get("Cookie")))) {
    // 未登录：不区分路径是否存在，GET/HEAD 一律跳登录页，其他方法 401
    if (method === "GET" || method === "HEAD") return redirect("/login");
    return plain("Unauthorized", 401);
  }

  if (path === "/proxy") {
    if (method !== "GET" && method !== "HEAD") return plain("Method Not Allowed", 405, { Allow: "GET, HEAD" });
    return handleProxy(request, url);
  }
  if (!APP_PATHS.has(path)) return plain("Not Found", 404);
  if (method !== "GET" && method !== "HEAD") return plain("Method Not Allowed", 405, { Allow: "GET, HEAD" });

  const resp = await next();
  if (resp.status >= 400) return plain(resp.status === 404 ? "Not Found" : "Error", resp.status === 404 ? 404 : 502);
  return secure(resp, APP_CSP);
}

export async function onRequest(context) {
  try {
    return await route(context);
  } catch (e) {
    return plain("Error", 500); // 不回显异常/堆栈
  }
}
