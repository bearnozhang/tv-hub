// live-web/functions/_middleware.js 行为测试（node --test）。
// 由 tests/test_live_web.py 调用；也可单独跑：node --test tests/live_web_middleware.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
let src = readFileSync(path.join(here, "..", "live-web", "functions", "_middleware.js"), "utf8");
// 测试里把失败补时缩短，避免测试慢（只改本测试加载的副本）
src = src.replace("const FAIL_MIN_MS = 1000;", "const FAIL_MIN_MS = 60;").replace("const FAIL_JITTER_MS = 300;", "const FAIL_JITTER_MS = 5;");
const loadMw = () => import("data:text/javascript;base64," + Buffer.from(src + "\n//" + Math.random()).toString("base64"));

const ENV = { LIVE_USER: "alice", LIVE_PASS: "s3cret-pass", SESSION_SECRET: "x".repeat(32) };
const BASE = "https://live-tv-3fp.pages.dev";

function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === "json" ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function nextStatic(p) {
  return async () => new Response(p === "/channels.json" ? "{}" : "<html>app</html>", {
    status: 200, headers: { "Content-Type": "text/html", "Access-Control-Allow-Origin": "*", ETag: '"abc"' } });
}
async function call(mw, p, { method = "GET", headers = {}, body, env = ENV, ip = "203.0.113.7" } = {}) {
  const h = new Headers(headers);
  h.set("CF-Connecting-IP", ip);
  const request = new Request(BASE + p, { method, headers: h, body, redirect: "manual" });
  return mw.onRequest({ request, env, next: nextStatic(p) });
}
const form = (u, p) => ({ method: "POST", body: new URLSearchParams({ u, p }).toString(),
  headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: BASE } });

function assertSecHeaders(r) {
  const h = r.headers;
  assert.match(h.get("content-security-policy") || "", /frame-ancestors 'none'/);
  assert.equal(h.get("x-content-type-options"), "nosniff");
  assert.equal(h.get("referrer-policy"), "no-referrer");
  assert.match(h.get("strict-transport-security") || "", /max-age=\d{7,}/);
  assert.ok(h.get("permissions-policy"));
  assert.match(h.get("x-robots-tag") || "", /noindex/);
  assert.equal(h.get("cache-control"), "no-store");
  assert.equal(h.get("access-control-allow-origin"), null);
}
async function login(mw, env = ENV) {
  const r = await call(mw, "/login", { ...form(env.LIVE_USER, env.LIVE_PASS), env });
  assert.equal(r.status, 302);
  const c = r.headers.get("set-cookie");
  assert.match(c, /^__Host-lt_s=[^;]+; Path=\/; .*HttpOnly; Secure; SameSite=Lax/);
  return c.split(";")[0];
}

test("unauth: only /login, /logout, /robots.txt reachable; everything else redirects", async () => {
  const mw = await loadMw();
  for (const p of ["/", "/index.html", "/channels.json", "/app.js", "/vendor/hls.min.js", "/.git/config",
    "/build.py", "/functions/_middleware.js", "/hls.min.js.map", "/favicon.ico", "/wp-login.php", "/dist/"]) {
    const r = await call(mw, p);
    assert.equal(r.status, 302, p);
    assert.equal(r.headers.get("location"), "/login", p);
    assertSecHeaders(r);
  }
  const post = await call(mw, "/channels.json", { method: "POST", body: "x" });
  assert.equal(post.status, 401);
  const rb = await call(mw, "/robots.txt");
  assert.equal(await rb.text(), "User-agent: *\nDisallow: /\n");
  const lp = await call(mw, "/login");
  assert.equal(lp.status, 200);
  assertSecHeaders(lp);
  assert.match(lp.headers.get("content-security-policy"), /style-src 'nonce-[A-Za-z0-9_-]+'/);
  assert.doesNotMatch(lp.headers.get("content-security-policy"), /unsafe-inline/);
});

test("fails closed when credentials not configured", async () => {
  const mw = await loadMw();
  const env = { SESSION_SECRET: ENV.SESSION_SECRET };
  const r = await call(mw, "/login", { env });
  assert.equal(r.status, 503);
  assert.match(await r.text(), /未配置账号/);
  const p = await call(mw, "/login", { ...form("", ""), env });
  assert.equal(p.status, 503);
});

test("wrong user and wrong password look identical", async () => {
  const mw = await loadMw();
  const env = { ...ENV, LOGIN_KV: kv() };
  const a = await call(mw, "/login", { ...form("bob", ENV.LIVE_PASS), env, ip: "198.51.100.1" });
  const b = await call(mw, "/login", { ...form(ENV.LIVE_USER, "nope"), env, ip: "198.51.100.2" });
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  const strip = (s) => s.replace(/nonce-?[="]*[A-Za-z0-9_-]+/g, "");
  assert.equal(strip(await a.text()), strip(await b.text()));
  assert.equal(a.headers.get("set-cookie"), null);
});

test("failure responses are padded (uniform timing)", async () => {
  const mw = await loadMw();
  const t0 = Date.now();
  await call(mw, "/login", { ...form("x", "y"), ip: "198.51.100.9" });
  assert.ok(Date.now() - t0 >= 55);
});

test("brute force: locked after 5 failures, even correct creds rejected; KV records it", async () => {
  const mw = await loadMw();
  const store = kv();
  const env = { ...ENV, LOGIN_KV: store };
  for (let i = 0; i < 5; i++) {
    const r = await call(mw, "/login", { ...form("alice", "wrong" + i), env, ip: "192.0.2.50" });
    assert.equal(r.status, 401);
  }
  const rec = JSON.parse(store.m.get("f:192.0.2.50"));
  assert.ok(rec.until > Date.now() / 1000);
  const ok = await call(mw, "/login", { ...form(ENV.LIVE_USER, ENV.LIVE_PASS), env, ip: "192.0.2.50" });
  assert.equal(ok.status, 401);
  assert.equal(ok.headers.get("set-cookie"), null);
  // 其他 IP 不受影响
  const other = await call(mw, "/login", { ...form(ENV.LIVE_USER, ENV.LIVE_PASS), env, ip: "192.0.2.51" });
  assert.equal(other.status, 302);
});

test("IPv6 is throttled per /64", async () => {
  const mw = await loadMw();
  const store = kv();
  const env = { ...ENV, LOGIN_KV: store };
  for (let i = 0; i < 5; i++) await call(mw, "/login", { ...form("a", "b"), env, ip: `2001:db8:1:2::${i + 1}` });
  const ok = await call(mw, "/login", { ...form(ENV.LIVE_USER, ENV.LIVE_PASS), env, ip: "2001:db8:1:2::99" });
  assert.equal(ok.status, 401);
});

test("in-isolate fallback throttles when no KV bound", async () => {
  const mw = await loadMw();
  for (let i = 0; i < 5; i++) await call(mw, "/login", { ...form("a", "b"), ip: "192.0.2.77" });
  const ok = await call(mw, "/login", { ...form(ENV.LIVE_USER, ENV.LIVE_PASS), ip: "192.0.2.77" });
  assert.equal(ok.status, 401);
});

test("body size cap and cross-origin login rejected", async () => {
  const mw = await loadMw();
  const big = await call(mw, "/login", { method: "POST", body: "u=a&p=" + "x".repeat(5000),
    headers: { "Content-Type": "application/x-www-form-urlencoded" }, ip: "192.0.2.90" });
  assert.equal(big.status, 413);
  const xo = await call(mw, "/login", { ...form(ENV.LIVE_USER, ENV.LIVE_PASS),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" }, ip: "192.0.2.91" });
  assert.equal(xo.status, 401);
  assert.equal(xo.headers.get("set-cookie"), null);
});

test("authed: known assets served with strict CSP; unknown paths plain 404; tampered cookie rejected", async () => {
  const mw = await loadMw();
  const cookie = await login(mw);
  for (const p of ["/", "/app.js", "/channels.json", "/vendor/hls.min.js"]) {
    const r = await call(mw, p, { headers: { Cookie: cookie } });
    assert.equal(r.status, 200, p);
    assertSecHeaders(r);
    const csp = r.headers.get("content-security-policy");
    for (const d of ["default-src 'none'", "script-src 'self'", "media-src 'self' blob: https:", "connect-src 'self' https:", "worker-src 'self' blob:"])
      assert.ok(csp.includes(d), d);
    assert.doesNotMatch(csp, /unsafe-(inline|eval)/);
    assert.equal(r.headers.get("etag"), null);
  }
  for (const p of ["/.git/config", "/build.py", "/vendor/hls.min.js.map", "/dist/", "/x"]) {
    const r = await call(mw, p, { headers: { Cookie: cookie } });
    assert.equal(r.status, 404, p);
    assert.equal(await r.text(), "Not Found");
    assertSecHeaders(r);
  }
  const put = await call(mw, "/", { method: "PUT", body: "x", headers: { Cookie: cookie } });
  assert.equal(put.status, 405);
  const bad = cookie.slice(0, -2) + (cookie.endsWith("AA") ? "BB" : "AA");
  const r = await call(mw, "/", { headers: { Cookie: bad } });
  assert.equal(r.status, 302);
  // 旧的非 __Host- cookie 名不再被接受
  const old = await call(mw, "/", { headers: { Cookie: cookie.replace("__Host-lt_s", "lt_s") } });
  assert.equal(old.status, 302);
});

test("password change invalidates sessions", async () => {
  const mw = await loadMw();
  const cookie = await login(mw);
  const r = await call(mw, "/", { headers: { Cookie: cookie }, env: { ...ENV, LIVE_PASS: "new" } });
  assert.equal(r.status, 302);
});

test("errors never leak stack traces", async () => {
  const mw = await loadMw();
  const cookie = await login(mw);
  const h = new Headers({ Cookie: cookie, "CF-Connecting-IP": "1.2.3.4" });
  const request = new Request(BASE + "/app.js", { headers: h });
  const r = await mw.onRequest({ request, env: ENV, next: async () => { throw new Error("boom at /secret/path.js:12"); } });
  assert.equal(r.status, 500);
  assert.equal(await r.text(), "Error");
  assertSecHeaders(r);
});

test("proxy: no-extension binary segment passes through uncorrupted (翡翠台)", async () => {
  const mw = await loadMw();
  const cookie = await login(mw);
  const seg = new Uint8Array([0x47,0x40,0x11,0x1d,0xff,0xfe,0x00,0x80,0x47,0x40,0x00,0x1f]);
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response(seg, { status: 200, headers: { "Content-Type": "image/jpeg" } });
  try {
    const r = await call(mw, "/proxy?u=" + encodeURIComponent("https://cdn6.cc.cd/api/fct/300355"), { headers: { Cookie: cookie } });
    assert.equal(r.status, 200);
    assert.deepEqual(new Uint8Array(await r.arrayBuffer()), seg);
  } finally { globalThis.fetch = orig; }
});

test("proxy: private-host bypass forms rejected before upstream fetch", async () => {
  const mw = await loadMw();
  const cookie = await login(mw);
  const orig = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; return new Response("x"); };
  try {
    for (const u of ["http://[::ffff:127.0.0.1]/x.ts", "http://[fe80::1]/x.ts",
      "http://[fd00::1]/x.ts", "http://localhost./x.ts", "http://0x7f000001/x.ts"]) {
      const r = await call(mw, "/proxy?u=" + encodeURIComponent(u), { headers: { Cookie: cookie } });
      assert.equal(r.status, 400, u);
    }
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = orig; }
});

test("proxy: upstream redirect into private host is blocked, public redirect followed", async () => {
  const mw = await loadMw();
  const cookie = await login(mw);
  const orig = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/admin" } });
    let r = await call(mw, "/proxy?u=" + encodeURIComponent("https://cdn.example.com/a.ts"), { headers: { Cookie: cookie } });
    assert.equal(r.status, 502);
    const seg = new Uint8Array([0x47, 0x40, 0x11]);
    globalThis.fetch = async (url) => String(url).includes("cdn.example.com")
      ? new Response(null, { status: 302, headers: { Location: "https://cdn2.example.com/a.ts" } })
      : new Response(seg, { status: 200, headers: { "Content-Type": "video/mp2t" } });
    r = await call(mw, "/proxy?u=" + encodeURIComponent("https://cdn.example.com/a.ts"), { headers: { Cookie: cookie } });
    assert.equal(r.status, 200);
    assert.deepEqual(new Uint8Array(await r.arrayBuffer()), seg);
  } finally { globalThis.fetch = orig; }
});
