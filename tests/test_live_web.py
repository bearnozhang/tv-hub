"""live-web 构建测试：合并同名频道、只留 https、多线路拆分、产物过少拒绝构建。"""
from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_spec = importlib.util.spec_from_file_location("live_web_build", os.path.join(ROOT, "live-web", "build.py"))
B = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(B)

SAMPLE = "\n".join([
    "央视,#genre#",
    "CCTV-1,https://a.example/1.m3u8",
    "CCTV-1,http://b.example/1.m3u8",
    "CCTV-1,https://a.example/1.m3u8",
    "CCTV-1,https://c.example/1.m3u8?x#https://d.example/1.m3u8",
    "CCTV-2,http://only.http/2.m3u8",
    "卫视,#genre#",
    "浙江卫视,https://z.example/zj.m3u8",
])


class TestLiveWebBuild(unittest.TestCase):
    def test_parse_merge_and_https_only(self):
        d = B.parse_live_txt(SAMPLE)
        g = {x["name"]: x for x in d["groups"]}
        self.assertEqual(list(g), ["央视", "卫视"])
        cctv1 = g["央视"]["channels"][0]
        self.assertEqual(cctv1["name"], "CCTV-1")
        # http 线路经 /proxy 中转可播，全部进 urls
        self.assertEqual(set(cctv1["urls"]), {"https://a.example/1.m3u8","http://b.example/1.m3u8",
                                         "https://c.example/1.m3u8?x","https://d.example/1.m3u8"})
        self.assertEqual(cctv1["ext"], [])
        cctv2 = g["央视"]["channels"][1]
        self.assertEqual((cctv2["name"], cctv2["urls"]), ("CCTV-2", ["http://only.http/2.m3u8"]))
        self.assertEqual(d["stats"]["channels"], 3)
        self.assertEqual(d["stats"]["ext_only_channels"], 0)
        self.assertEqual(d["stats"]["total_channels"], 3)

    def test_ext_drops_unsafe_urls(self):
        d = B.parse_live_txt("g,#genre#\nX,http://ok.example/a.m3u8\nX,javascript:alert(1)\nX,http://bad.example/a b\"<x>\n")
        self.assertEqual(d["groups"][0]["channels"][0]["urls"], ["http://ok.example/a.m3u8"])

    def test_apply_probe_upgrades_and_orders(self):
        d = B.parse_live_txt("\n".join([
            "央视,#genre#",
            "CCTV-1,https://nocors.example/1.m3u8",
            "CCTV-1,https://dead.example/1.m3u8",
            "CCTV-1,https://good.example/1.m3u8",
            "CCTV-1,http://up.example/1.m3u8",
            "CCTV-2,http://up.example/2.m3u8",
            "CCTV-3,http://up.example/3.m3u8",
            "CCTV-4,http://never.example/4.m3u8",
        ]))
        targets = set(B.probe_targets(d))
        self.assertIn("http://up.example/1.m3u8", targets)  # http 原线路直接探测（proxy可播）
        res = {"https://nocors.example/1.m3u8": "no_cors", "https://dead.example/1.m3u8": "dead",
               "https://good.example/1.m3u8": "ok", "https://up.example/1.m3u8": "ok",
               "https://up.example/2.m3u8": "ok", "https://up.example/3.m3u8": "dead",
               "https://never.example/4.m3u8": "dead"}
        B.apply_probe(d, res)
        chs = {c["name"]: c for c in d["groups"][0]["channels"]}
        # proxy 下 no_cors=活源排前，dead 垫底；http 原线路保留在 urls
        self.assertEqual(chs["CCTV-1"]["urls"][-1], "https://dead.example/1.m3u8")
        self.assertIn("http://up.example/1.m3u8", chs["CCTV-1"]["urls"])
        self.assertIn("http://up.example/2.m3u8", chs["CCTV-2"]["urls"])
        self.assertEqual(d["stats"]["ext_only_channels"], 0)

    def test_pinned_extra_survives_probe(self):
        # 精选源(翡翠台AVC快源)probe判dead也不得被重排埋没
        B._PINNED.clear(); B._PINNED["http://pin.example/fct"] = 0
        try:
            d = B.parse_live_txt("港台,#genre#\n翡翠台,https://ok.example/f.m3u8\n翡翠台,http://pin.example/fct\n")
            B.apply_probe(d, {"https://ok.example/f.m3u8": "ok", "http://pin.example/fct": "dead"})
            self.assertEqual(d["groups"][0]["channels"][0]["urls"][0], "http://pin.example/fct")
        finally:
            B._PINNED.clear()

    def test_cctv1_wrong_channel_dropped_and_us_sources(self):
        # CCTV-1 线路1错台(voc湖南源)剔除，extra 正确源置顶；NASA死源换美国源
        d = B.build(os.path.join(ROOT, "public", "live.txt"),
                    os.path.join(tempfile.mkdtemp(), "dist"))
        chs = {c["name"]: c for g in d["groups"] for c in g["channels"]}
        self.assertNotIn("https://liveplay-srs.voc.com.cn/hls/tv/134_180adf.m3u8",
                         chs["CCTV-1"]["urls"])
        self.assertEqual(chs["CCTV-1"]["urls"][0],
                         "http://204.12.221.218:8181/3m1080p/cctv1.m3u8")
        self.assertNotIn("NASA TV", chs)
        self.assertIn("ABC News Live 美国", chs)
        self.assertIn("Fox Weather 美国", chs)

    def test_trusted_host_requires_cors(self):
        res = {"https://h.example/1": "ok", "https://h.example/2": "ok", "https://h.example/3": "no_cors"}
        self.assertEqual(B._trusted_hosts(res), set())

    def test_probe_all_never_raises(self):
        def boom(u):
            if "boom" in u:
                raise RuntimeError("x")
            return "ok"
        r = B.probe_all(["https://boom.example/a", "https://y.example/a", "https://y.example/a"], fn=boom, budget=5)
        self.assertEqual(r, {"https://boom.example/a": "dead", "https://y.example/a": "ok"})

    def test_build_probe_failure_is_harmless(self):
        src = os.path.join(ROOT, "public", "live.txt")
        if not os.path.exists(src):
            self.skipTest("no public/live.txt")
        with tempfile.TemporaryDirectory() as t:
            base = B.build(src, os.path.join(t, "a"))
            d = B.build(src, os.path.join(t, "b"), probe=True, probe_fn=lambda u: "dead", probe_budget=10)
            self.assertEqual(d["stats"]["channels"], base["stats"]["channels"])
            self.assertEqual(d["stats"]["upgraded_lines"], 0)

    def test_workflow_builds_with_probe(self):
        wf = open(os.path.join(ROOT, ".github", "workflows", "live-web.yml"), encoding="utf-8").read()
        self.assertRegex(wf, r"python live-web/build.py --probe")

    def test_refuses_tiny_output(self):
        with tempfile.TemporaryDirectory() as t:
            src = os.path.join(t, "live.txt")
            open(src, "w", encoding="utf-8").write(SAMPLE)
            with self.assertRaises(SystemExit):
                B.build(src, os.path.join(t, "dist"))

    def test_real_live_txt_builds(self):
        src = os.path.join(ROOT, "public", "live.txt")
        if not os.path.exists(src):
            self.skipTest("no public/live.txt")
        with tempfile.TemporaryDirectory() as t:
            out = os.path.join(t, "dist")
            d = B.build(src, out)
            self.assertGreaterEqual(d["stats"]["channels"], B.MIN_CHANNELS)
            for f in ("index.html", "app.js", "app.css", "vendor/hls.min.js", "channels.json"):
                self.assertTrue(os.path.exists(os.path.join(out, f)), f)
            json.load(open(os.path.join(out, "channels.json"), encoding="utf-8"))
            html = open(os.path.join(out, "index.html"), encoding="utf-8").read()
            self.assertIn('name="robots" content="noindex', html)


    def test_dist_has_no_source_maps_or_build_files(self):
        src = os.path.join(ROOT, "public", "live.txt")
        if not os.path.exists(src):
            self.skipTest("no public/live.txt")
        with tempfile.TemporaryDirectory() as t:
            out = os.path.join(t, "dist")
            B.build(src, out)
            files = []
            for dp, _, fs in os.walk(out):
                files += [os.path.relpath(os.path.join(dp, f), out) for f in fs]
            self.assertEqual(sorted(files), sorted(["index.html", "app.js", "app.css", "channels.json",
                                                    os.path.join("vendor", "hls.min.js")]))
            for f in files:
                if f.endswith((".js", ".css")):
                    self.assertNotIn("sourceMappingURL", open(os.path.join(out, f), encoding="utf-8").read(), f)

    def test_youtube_sources_dropped_for_china_network(self):
        # 大陆网络 YouTube 被墙/登录墙：直链与伪m3u8一律剔除，绝不嵌入
        d = B.parse_live_txt("港台,#genre#\n东森购物3,https://raw.githubusercontent.com/ChiSheng9/iptv/master/TV18.m3u8\n直链,https://www.youtube.com/watch?v=2IGZjBPTPT8\n央视,https://ali-m-l.cztv.com/x.m3u8#https://example.com/y.m3u8")
        chs = {c["name"]: c for g in d["groups"] for c in g["channels"]}
        self.assertNotIn("直链", chs)
        self.assertEqual(d["stats"]["blocked_lines"], 2)
        B.apply_probe(d, {"https://raw.githubusercontent.com/ChiSheng9/iptv/master/TV18.m3u8": "blocked",
                          "https://ali-m-l.cztv.com/x.m3u8": "ok", "https://example.com/y.m3u8": "ok"})
        self.assertNotIn("东森购物3", chs)  # 只有伪源的频道整条下架
        self.assertEqual(chs["央视"]["urls"][0], "https://ali-m-l.cztv.com/x.m3u8")  # 国内CDN优先
        js = open(os.path.join(ROOT, "live-web", "static", "app.js"), encoding="utf-8").read()
        self.assertNotIn("youtube", js.lower())

    def test_static_is_csp_clean(self):
        """CSP 只许同源脚本/样式：静态页里不能有内联脚本、内联样式、内联事件。"""
        st = os.path.join(ROOT, "live-web", "static")
        html = open(os.path.join(st, "index.html"), encoding="utf-8").read()
        self.assertNotRegex(html, r"<script(?![^>]*\bsrc=)[^>]*>")
        self.assertNotRegex(html, r"<style|\sstyle=|\son[a-z]+=")
        js = open(os.path.join(st, "app.js"), encoding="utf-8").read()
        self.assertNotRegex(js, r"style=|\son[a-z]+=\\?[\"']|eval\(|new Function")
        # 前端自己不发任何 http:// 请求、不用 data: 地址（混合内容 / CSP）
        self.assertNotRegex(js, r"[\"']http://|data:")
        # 外部播放链接只经过 safeUrl 白名单（http/https/rtmp/rtsp）
        self.assertIn("function safeUrl", js)
        self.assertRegex(js, r"var s = safeUrl\(u\); if \(!s\) return")
        # 分组点击必须绑到真实元素，未定义变量会让 init 抛错、频道表加载失败
        self.assertIn('$("groups").addEventListener("click"', js)
        self.assertNotRegex(js, r"(?m)^\s*gs\.")


def _node_major():
    node = shutil.which("node")
    if not node:
        return 0
    try:
        v = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=10).stdout
        return int(re.match(r"v(\d+)", v).group(1))
    except Exception:
        return 0


class TestLiveWebMiddleware(unittest.TestCase):
    @unittest.skipIf(_node_major() < 18, "需要 Node >= 18")
    def test_middleware_node_suite(self):
        t = os.path.join(ROOT, "tests", "live_web_middleware.test.mjs")
        r = subprocess.run(["node", "--test", t], capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout[-4000:] + r.stderr[-2000:])


if __name__ == "__main__":
    unittest.main()
