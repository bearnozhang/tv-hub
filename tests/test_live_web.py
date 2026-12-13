"""live-web 构建测试：合并同名频道、只留 https、多线路拆分、产物过少拒绝构建。"""
from __future__ import annotations

import importlib.util
import json
import os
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


if __name__ == "__main__":
    unittest.main()
