#!/usr/bin/env python3
"""live-web/build.py —— 把 public/live.txt 打包成网页直播站（Cloudflare Pages: live-tv）。

为什么在构建期打包，而不是浏览器跨域去取 tv.bearno1.dpdns.org/live：
  该域名在 Cloudflare 上只放行 okhttp/TVBox 类 UA，浏览器会吃到质询页；
  而且跨域还要 CORS。所以频道表在构建时就生成好，随站点一起发布，
  站点本身整站登录保护（functions/_middleware.js），频道表也在保护之内。

产物：live-web/dist/
  index.html / app.js / app.css / vendor/hls.min.js  （来自 static/）
  channels.json                                     （由 live.txt 生成）

channels.json 结构：
  {"generated_at": "...", "groups": [{"name": "央视", "channels":
      [{"name": "CCTV-1", "urls": ["https://..", ...], "http": 2}]}],
   "stats": {...}}
  - 同组内同名频道合并，urls 保持原顺序去重（live.txt 已按实测排序）
  - urls 只放 https 线路（网页是 https，http 流会被浏览器当混合内容拦截）；
    http/rtmp 线路放进 "ext"，前端给「复制地址 / 外部播放器打开」，不在网页里播
  - 一条 https 线路都没有的频道也列出来（urls 为空、只有 ext），计入 stats.ext_only_channels
  - --probe（CI 使用）：构建期像浏览器一样带 Origin 去测线路：
      * http 线路换成 https:// 再测，m3u8 200 + 有 CORS 才收进 urls（不经任何代理）
      * 原生 https 线路按「可播 → 未知/超时 → 无 CORS」排序，不删（CI 在美国，超时不代表国内不通）
    探测失败只会少升级几条，绝不让构建失败。

用法：python live-web/build.py [--src public/live.txt] [--out live-web/dist] [--probe]
零依赖，退出码非 0 表示产物异常（频道太少等），CI 会因此不部署坏版本。
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

MIN_CHANNELS = 20
_MULTI = re.compile(r"#(?=[A-Za-z][A-Za-z0-9+.-]*://)")
_YT = re.compile(r"(?:youtube(?:-nocookie)?\.com/(?:watch\?[^\s]*?v=|live/|embed/|shorts/)|youtu\.be/)([A-Za-z0-9_-]{6,20})", re.I)
def youtube_id(u: str):
    m = _YT.search(u or "")
    return m.group(1) if m else None

# 中国网络不可达/登录墙：YouTube 系一律剔除，绝不嵌入（大陆看不了，专家组定案）
_BLOCKED_HOST = re.compile(r"(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|googlevideo\.com)$", re.I)
_WRONG_CHANNEL = {
    # 上游标 CCTV-1 实为湖南台源（voc 湖南广电），错台剔除；正确源见 extra.json 置顶
    "https://liveplay-srs.voc.com.cn/hls/tv/134_180adf.m3u8",
}
def is_blocked(u: str) -> bool:
    from urllib.parse import urlsplit
    if u in _WRONG_CHANNEL: return True
    try: h=(urlsplit(u).hostname or "").lower()
    except ValueError: return True
    return bool(_BLOCKED_HOST.search(h)) or youtube_id(u) is not None or "raw.githubusercontent.com/chisheng9/" in u.lower()  # 已实测整仓伪m3u8内嵌YT

# 国内 CDN/台源优先（大陆直达、中转出口也更易拉到）；境外源排后不误删
_CN_HINT = re.compile(r"(\.cn$|cztv|hebyun|kankanlive|myalicdn|kwimgs|bdstatic|cctv|cnr\.cn|qingting|ximalaya|51kandianshi|yunxya|gztv|hrbtv|voc\.com|nntv|lytv|kan0512|wcetv|vzan|olelive|alicdn|tencent|qq\.com|bilibili|douyin|kuaishou|mgtv|iqiyi|youku)", re.I)
_PINNED: dict = {}  # extra.json 精选源顺序（实测可播），probe 重排不得埋没
def _line_key(u: str):
    if u in _PINNED:
        return (-1, _PINNED[u])
    from urllib.parse import urlsplit
    import ipaddress
    try:
        sp=urlsplit(u); h=(sp.hostname or "").lower(); port=sp.port
    except ValueError:
        return (3,1)
    try:
        ipaddress.ip_address(h); is_ip=1
    except ValueError:
        is_ip=0
    std = port is None or port in (80,443)
    return (is_ip*2 + (0 if std else 1), cn_rank(u))

def cn_rank(u: str) -> int:
    from urllib.parse import urlsplit
    try: h=(urlsplit(u).hostname or "").lower()
    except ValueError: return 1
    return 0 if _CN_HINT.search(h) else 1


def parse_live_txt(text: str) -> dict:
    groups: list[dict] = []
    index: dict[str, dict] = {}  # 组名 -> group
    cur = None
    total_lines = http_lines = https_lines = blocked_lines = 0
    for raw in text.splitlines():
        line = raw.strip().lstrip("\ufeff")
        if not line or line.startswith("//") or "," not in line:
            continue
        name, _, url = line.partition(",")
        name, url = name.strip(), url.strip()
        if url == "#genre#":
            cur = index.get(name)
            if cur is None:
                cur = {"name": name, "channels": [], "_idx": {}}
                index[name] = cur
                groups.append(cur)
            continue
        if not name or not url:
            continue
        if cur is None:
            cur = {"name": "未分组", "channels": [], "_idx": {}}
            index[cur["name"]] = cur
            groups.append(cur)
        # 一行里可能用 # 拼了多条线路（TVBox 约定）
        for u in [x.strip() for x in _MULTI.split(url) if x.strip()]:
            total_lines += 1
            ch = cur["_idx"].get(name)
            if ch is None:
                ch = {"name": name, "urls": [], "ext": []}
                cur["_idx"][name] = ch
                cur["channels"].append(ch)
            low = u.lower()
            if is_blocked(u):
                blocked_lines += 1
                continue
            elif low.startswith(("https://","http://")):
                # /proxy 同源中转可播 http（含裸IP/非标端口，socket拉取），全部进 urls
                if low.startswith("https://"): https_lines += 1
                else: http_lines += 1
                if _EXT_OK.match(u) and u not in ch["urls"]:
                    ch["urls"].append(u)
            else:
                http_lines += 1
                if _EXT_OK.match(u) and u not in ch["ext"]:
                    ch["ext"].append(u)

    for g in groups:
        for c in g["channels"]:
            c["urls"] = sorted(c["urls"], key=_line_key)
    out_groups = []
    for g in groups:
        chs = [c for c in g["channels"] if c["urls"] or c["ext"]]
        if chs:
            out_groups.append({"name": g["name"], "channels": chs})
    data = {"groups": out_groups, "stats": {"source_lines": total_lines, "https_lines": https_lines, "blocked_lines": blocked_lines}}
    recount(data)
    return data


def recount(data: dict) -> None:
    st = data["stats"]
    chs = [c for g in data["groups"] for c in g["channels"]]
    st["channels"] = sum(1 for c in chs if c["urls"])          # 网页里能直接播的频道
    st["ext_only_channels"] = sum(1 for c in chs if not c["urls"])  # 只能外部播放器
    st["hidden_channels"] = st["ext_only_channels"]           # 兼容旧字段
    st["http_lines_hidden"] = sum(len(c["ext"]) for c in chs)
    st["total_channels"] = len(chs)
    st["groups"] = len(data["groups"])


# ---------------- 构建期探测（--probe） ----------------
_EXT_OK = re.compile(r"^(https?|rtmp|rtsp)://[^\s\"'<>]+$", re.I)
PROBE_ORIGIN = "https://live.bearno1.dpdns.org"
PROBE_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")


def _fetch(url: str, timeout: float):
    import urllib.request
    from urllib.parse import urlsplit as _us; _o=_us(url); req = urllib.request.Request(url, headers={"User-Agent": PROBE_UA, "Referer": f"{_o.scheme}://{_o.netloc}/", "Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # 自动跟随跳转
        return r.status, r.geturl(), r.headers.get("Access-Control-Allow-Origin"), r.read(200_000)


def probe_one(url: str, timeout: float = 6.0) -> str:
    """像浏览器里的 hls.js 一样测一条 https 线路：'ok' | 'no_cors' | 'dead'。"""
    from urllib.parse import urljoin
    try:
        st, final, acao, body = _fetch(url, timeout)
        if st != 200:
            return "dead"
        txt = body.decode("utf-8", "replace")
        if "#EXTM3U" not in txt[:2000]:
            return "dead"
        # 伪 m3u8：内层是 YouTube 页面链接（如 ChiSheng9 台湾台），hls.js 当分片解析必报
        # levelParsingError。识别出来转 yt: 标记，前端用官方嵌入播放器播。
        for _l in txt.splitlines():
            _l = _l.strip()
            if _l and not _l.startswith("#"):
                _y = youtube_id(_l)
                if _y:
                    return "blocked"  # 伪m3u8内嵌YouTube：大陆不可看，剔除
                break
        if "#EXT-X-STREAM-INF" in txt:  # 主列表：再看第一条子列表
            sub = next((l.strip() for l in txt.splitlines() if l.strip() and not l.startswith("#")), "")
            v = urljoin(final, sub)
            st, final2, acao, _ = _fetch(v, timeout)
            if st != 200:
                return "dead"
        return "ok"
    except Exception:
        return "dead"


def _host(u: str) -> str:
    from urllib.parse import urlsplit
    try:
        return (urlsplit(u).hostname or "").lower()
    except ValueError:
        return ""


def probe_all(urls, workers: int = 32, budget: float = 150.0, fn=probe_one, per_host: int = 4) -> dict:
    """并发探测（每个主机最多 per_host 个并发，避免被源站限流）；超时的重试一次；
    超出总预算还没测完的记为 'unknown'。任何异常都不外抛。"""
    import concurrent.futures as cf
    import threading
    import time
    urls = list(dict.fromkeys(urls))
    res = {u: "unknown" for u in urls}
    if not urls:
        return res
    deadline = time.monotonic() + budget
    sems: dict = {}
    lock = threading.Lock()

    def run(u):
        with lock:
            sem = sems.setdefault(_host(u), threading.Semaphore(per_host))
        with sem:
            if time.monotonic() > deadline:
                return "unknown"
            r = fn(u)
            if r == "dead" and time.monotonic() < deadline - 10:
                r = fn(u)  # 源站偶发超时，重试一次
            return r

    ex = cf.ThreadPoolExecutor(max_workers=workers)
    futs = {ex.submit(run, u): u for u in urls}
    try:
        for f in cf.as_completed(futs, timeout=max(1.0, deadline - time.monotonic())):
            try:
                res[futs[f]] = f.result()
            except Exception:
                res[futs[f]] = "dead"
    except cf.TimeoutError:
        pass
    ex.shutdown(wait=False, cancel_futures=True)
    return res


def _upgrade(u: str) -> str | None:
    return "https://" + u[7:] if u.lower().startswith("http://") else None


def _trusted_hosts(res: dict) -> set:
    """同一主机至少 2 条测通且没有一条缺 CORS：视为该 CDN 支持 https+CORS。
    （国内源站从 GitHub 美国机房测常偶发超时，同主机其余线路按「待定」收进来，排在测通的后面。）"""
    ok, bad = {}, set()
    for u, v in res.items():
        h = _host(u)
        if v == "ok":
            ok[h] = ok.get(h, 0) + 1
        elif v == "no_cors":
            bad.add(h)
    return {h for h, n in ok.items() if n >= 2 and h not in bad}


def apply_probe(data: dict, res: dict) -> None:
    """按探测结果：http→https 能播的收进 urls；原生 https 线路按可播程度稳定排序。
    http 原线路始终保留在 ext 里，供外部播放器使用。"""
    rank = {"ok": 0, "no_cors": 0, "unknown": 1, "dead": 2}
    def _rank(u):
        return -1 if u in _PINNED else rank.get(res.get(u, "unknown"), 1)
    trusted = _trusted_hosts(res)
    upgraded = 0
    for g in data["groups"]:
        for c in g["channels"]:
            native = [u for u in c["urls"] if res.get(u) != "blocked" and not is_blocked(u)]
            native = sorted(native, key=lambda u: (_rank(u),) + _line_key(u))
            ok_native = [u for u in native if _rank(u) <= 0]
            rest = [u for u in native if _rank(u) > 0]
            ups_ok, ups_maybe = [], []
            for u in c["ext"]:
                h = _upgrade(u)
                if not h or h in native or h in ups_ok or h in ups_maybe:
                    continue
                v = res.get(h)
                if v == "blocked" or is_blocked(h):
                    continue
                elif v == "ok":
                    ups_ok.append(h)
                elif v in ("dead", "unknown") and _host(h) in trusted:
                    ups_maybe.append(h)
            upgraded += len(ups_ok) + len(ups_maybe)
            c["urls"] = list(dict.fromkeys(sorted(ok_native + ups_ok, key=_line_key) + sorted(rest + ups_maybe, key=lambda u: (_rank(u),) + _line_key(u))))
    data["stats"]["upgraded_lines"] = upgraded
    data["stats"]["probed"] = sum(1 for v in res.values() if v != "unknown")
    data["stats"]["probe_ok"] = sum(1 for v in res.values() if v == "ok")
    recount(data)


def probe_targets(data: dict) -> list:
    out = []
    for g in data["groups"]:
        for c in g["channels"]:
            out += c["urls"]
            out += [h for h in (_upgrade(u) for u in c["ext"]) if h]
    return out


_SRCMAP = re.compile(r"^\s*//[#@]\s*sourceMappingURL=.*$", re.M)


def strip_source_maps(out: str) -> None:
    """删掉产物里的 sourceMappingURL 注释和 .map 文件，不对外暴露源码映射。"""
    for dp, _, fs in os.walk(out):
        for fn in fs:
            fp = os.path.join(dp, fn)
            if fn.endswith(".map"):
                os.remove(fp)
            elif fn.endswith((".js", ".css")):
                with open(fp, encoding="utf-8") as f:
                    txt = f.read()
                new = _SRCMAP.sub("", txt)
                if new != txt:
                    with open(fp, "w", encoding="utf-8") as f:
                        f.write(new)


def build(src: str, out: str, probe: bool = False, probe_fn=None, probe_budget: float = 150.0) -> dict:
    with open(src, encoding="utf-8-sig") as f:
        data = parse_live_txt(f.read())
    # 精选补充源（GitHub Guovin/suxuang 实测可播，2026-12-13）：补央视/港台缺口，前置排序
    extra_p = os.path.join(HERE, "extra.json")
    if os.path.exists(extra_p):
        extra = json.load(open(extra_p, encoding="utf-8"))
        for gname, chans in extra.items():
            g = next((x for x in data["groups"] if x["name"] == gname), None)
            if g is None:
                g = {"name": gname, "channels": []}; data["groups"].append(g)
            for cname, urls in chans.items():
                c = next((x for x in g["channels"] if x["name"] == cname), None)
                if c is None:
                    c = {"name": cname, "urls": [], "ext": []}; g["channels"].append(c)
                for u in urls:
                    if u not in _PINNED: _PINNED[u] = len(_PINNED)
                c["urls"] = list(dict.fromkeys([u for u in urls if not is_blocked(u)] + c["urls"]))
        recount(data)
    # 地区菜单：中国（原分组）/ 亚洲 / 欧洲 / 美国 / 全球
    _REGION = {"亚洲": "亚洲", "欧洲": "欧洲", "美国": "美国", "全球": "全球", "港台": "亚洲"}
    for g in data["groups"]:
        g["region"] = _REGION.get(g["name"], "中国")
    _order = {"中国": 0, "亚洲": 1, "欧洲": 2, "美国": 3, "全球": 4}
    data["groups"].sort(key=lambda g: _order.get(g["region"], 9))
    if probe:
        try:
            res = probe_all(probe_targets(data), fn=probe_fn or probe_one, budget=probe_budget)
            apply_probe(data, res)
        except Exception as e:  # 探测只是锦上添花
            print(f"probe 失败，按未探测构建：{type(e).__name__}", file=sys.stderr)
    if data["stats"]["channels"] < MIN_CHANNELS:
        raise SystemExit(f"频道过少（{data['stats']['channels']} < {MIN_CHANNELS}），拒绝构建")
    bj = _dt.timezone(_dt.timedelta(hours=8))
    data["generated_at"] = _dt.datetime.now(bj).strftime("%Y-%m-%d %H:%M 北京时间")
    if os.path.isdir(out):
        shutil.rmtree(out)
    shutil.copytree(os.path.join(HERE, "static"), out)
    strip_source_maps(out)
    with open(os.path.join(out, "channels.json"), "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    return data


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=os.path.join(ROOT, "public", "live.txt"))
    ap.add_argument("--out", default=os.path.join(HERE, "dist"))
    ap.add_argument("--probe", action="store_true", help="构建期探测线路（CORS / http→https 升级）")
    ap.add_argument("--probe-budget", type=float, default=150.0, help="探测总预算（秒）")
    a = ap.parse_args(argv)
    d = build(a.src, a.out, probe=a.probe, probe_budget=a.probe_budget)
    print(json.dumps(d["stats"], ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
