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
  - 只保留 https 线路（网页是 https，http 流会被浏览器当混合内容拦截）；
    被隐藏的 http 线路数记在 "http" 字段里，前端展示一个小提示
  - 一条 https 线路都没有的频道整个不出现，但计入 stats.hidden_channels

用法：python live-web/build.py [--src public/live.txt] [--out live-web/dist]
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
_MULTI = re.compile(r"#(?=[A-Za-z][A-Za-z0-9+.-]*://)")  # 低于此数视为构建异常，拒绝产出（防止空表覆盖线上）


def parse_live_txt(text: str) -> dict:
    groups: list[dict] = []
    index: dict[str, dict] = {}  # 组名 -> group
    cur = None
    total_lines = http_lines = https_lines = 0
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
                ch = {"name": name, "urls": [], "http": 0}
                cur["_idx"][name] = ch
                cur["channels"].append(ch)
            low = u.lower()
            if low.startswith("https://"):
                https_lines += 1
                if u not in ch["urls"]:
                    ch["urls"].append(u)
            else:
                http_lines += 1
                ch["http"] += 1

    out_groups = []
    hidden_channels = 0
    shown_channels = 0
    for g in groups:
        chs = [c for c in g["channels"] if c["urls"]]
        hidden_channels += len(g["channels"]) - len(chs)
        if not chs:
            continue
        shown_channels += len(chs)
        out_groups.append({"name": g["name"], "channels": chs})
    return {
        "groups": out_groups,
        "stats": {
            "source_lines": total_lines,
            "https_lines": https_lines,
            "http_lines_hidden": http_lines,
            "channels": shown_channels,
            "hidden_channels": hidden_channels,
            "groups": len(out_groups),
        },
    }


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


def build(src: str, out: str) -> dict:
    with open(src, encoding="utf-8-sig") as f:
        data = parse_live_txt(f.read())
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
    a = ap.parse_args(argv)
    d = build(a.src, a.out)
    print(json.dumps(d["stats"], ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
