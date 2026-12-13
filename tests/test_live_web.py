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
        self.assertEqual(cctv1["urls"], ["https://a.example/1.m3u8",
                                         "https://c.example/1.m3u8?x",
                                         "https://d.example/1.m3u8"])
        self.assertEqual(cctv1["http"], 1)
        self.assertEqual([c["name"] for c in g["央视"]["channels"]], ["CCTV-1"])
        self.assertEqual(d["stats"]["hidden_channels"], 1)
        self.assertEqual(d["stats"]["http_lines_hidden"], 2)
        for grp in d["groups"]:
            for c in grp["channels"]:
                for u in c["urls"]:
                    self.assertTrue(u.startswith("https://"))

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

    def test_static_is_csp_clean(self):
        """CSP 只许同源脚本/样式：静态页里不能有内联脚本、内联样式、内联事件。"""
        st = os.path.join(ROOT, "live-web", "static")
        html = open(os.path.join(st, "index.html"), encoding="utf-8").read()
        self.assertNotRegex(html, r"<script(?![^>]*\bsrc=)[^>]*>")
        self.assertNotRegex(html, r"<style|\sstyle=|\son[a-z]+=")
        js = open(os.path.join(st, "app.js"), encoding="utf-8").read()
        self.assertNotRegex(js, r"style=|\son[a-z]+=\\?[\"']|eval\(|new Function")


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
