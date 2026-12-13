/* 网页直播播放器：分组 / 频道搜索 / hls.js 播放 / 多线路自动+手动切换。
 * 频道表 /channels.json 由 live-web/build.py 构建期生成（只含 https 线路）。 */
(function () {
  "use strict";
  var START_TIMEOUT = 8000; // 起播超时，超时自动切下一条线路
  var $ = function (id) { return document.getElementById(id); };
  var video = $("video"), overlay = $("overlay");
  var data = null, curGroup = 0, cur = null, lineIdx = 0, hls = null, timer = null, startIdx = 0;
  var bad = {}; // url -> true（本次会话里失败过的线路）

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function host(u) { try { return new URL(u).host; } catch (e) { return ""; } }
  function show(msg) { overlay.textContent = msg; overlay.classList.remove("hide"); }
  function hide() { overlay.classList.add("hide"); }

  fetch("/channels.json", { credentials: "same-origin", cache: "no-cache" })
    .then(function (r) {
      if (r.status === 401 || r.redirected && /\/login/.test(r.url)) { location.href = "/login"; throw new Error("auth"); }
      return r.json();
    })
    .then(function (d) { data = d; init(); })
    .catch(function (e) { if (e.message !== "auth") show("频道表加载失败：" + e.message); });

  function init() {
    var s = data.stats || {};
    $("meta").textContent = s.channels + " 个频道 · 更新于 " + (data.generated_at || "");
    $("note").textContent = "已隐藏 " + (s.http_lines_hidden || 0) + " 条 http 线路（浏览器在 https 页面会拦截 http 流，请用 TVBox 播放）"
      + (s.hidden_channels ? "；其中 " + s.hidden_channels + " 个频道只有 http 线路，未列出" : "") + "。";
    var gs = $("groups");
    gs.innerHTML = data.groups.map(function (g, i) {
      return '<button data-i="' + i + '">' + esc(g.name) + "<span>" + g.channels.length + "</span></button>";
    }).join("");
    gs.addEventListener("click", function (e) {
      var b = e.target.closest("button"); if (!b) return;
      curGroup = +b.dataset.i; $("q").value = ""; renderGroups(); renderChannels();
      $("app").classList.remove("menu");
    });
    $("menuBtn").addEventListener("click", function () { $("app").classList.toggle("menu"); });
    document.querySelector(".body").addEventListener("click", function (e) {
      if ($("app").classList.contains("menu") && !e.target.closest(".groups")) $("app").classList.remove("menu");
    });
    $("q").addEventListener("input", renderChannels);
    $("channels").addEventListener("click", function (e) {
      var li = e.target.closest("li"); if (!li) return;
      var g = data.groups[+li.dataset.g]; play(g.channels[+li.dataset.c], 0);
    });
    $("lines").addEventListener("click", function (e) {
      var b = e.target.closest("button"); if (!b || !cur) return;
      play(cur, +b.dataset.i, true);
    });
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem("live.last") || "null"); } catch (e) {}
    if (saved) {
      data.groups.forEach(function (g, gi) { if (g.name === saved.g) curGroup = gi; });
    }
    renderGroups(); renderChannels();
    if (saved) {
      var g = data.groups[curGroup], ch = g && g.channels.filter(function (c) { return c.name === saved.c; })[0];
      if (ch) { cur = ch; $("nowName").textContent = ch.name; renderLines(); renderChannels(); show("点击 ▶ 继续播放「" + ch.name + "」"); video.addEventListener("play", resumeOnce); }
    }
  }
  function resumeOnce() { video.removeEventListener("play", resumeOnce); if (cur && !hls && !video.src) play(cur, 0); }

  function renderGroups() {
    [].forEach.call($("groups").children, function (b, i) { b.classList.toggle("on", i === curGroup); });
    $("title").textContent = data.groups[curGroup] ? data.groups[curGroup].name : "直播";
  }

  function renderChannels() {
    var q = $("q").value.trim().toLowerCase(), html = [];
    data.groups.forEach(function (g, gi) {
      if (!q && gi !== curGroup) return;
      g.channels.forEach(function (c, ci) {
        if (q && c.name.toLowerCase().indexOf(q) < 0) return;
        html.push('<li data-g="' + gi + '" data-c="' + ci + '"' + (c === cur ? ' class="on"' : "") + '><span class="n">' + esc(c.name) +
          '</span><span class="c">' + c.urls.length + " 条线路" + (q ? " · " + esc(g.name) : "") + "</span></li>");
      });
    });
    $("channels").innerHTML = html.join("") || '<li class="empty">没有匹配的频道</li>';
  }

  function renderLines() {
    if (!cur) { $("lines").innerHTML = ""; return; }
    $("lines").innerHTML = cur.urls.map(function (u, i) {
      return '<button data-i="' + i + '" title="' + esc(host(u)) + '" class="' + (i === lineIdx ? "on " : "") + (bad[u] ? "bad" : "") + '">线路 ' + (i + 1) + "</button>";
    }).join("") + (cur.http ? '<span class="muted" style="align-self:center">+' + cur.http + " 条 http 已隐藏</span>" : "");
    $("nowLine").textContent = "线路 " + (lineIdx + 1) + "/" + cur.urls.length + " · " + host(cur.urls[lineIdx] || "");
  }

  function stop() {
    clearTimeout(timer); timer = null;
    if (hls) { hls.destroy(); hls = null; }
    video.removeAttribute("src"); video.load();
  }

  function play(ch, idx, manual) {
    if (ch !== cur || manual) startIdx = idx; // 自动轮换从这里开始，转一圈即停
    cur = ch; lineIdx = idx;
    var url = ch.urls[idx];
    stop(); renderLines(); renderChannels();
    $("nowName").textContent = ch.name;
    document.title = ch.name + " · 直播";
    show("正在连接 线路 " + (idx + 1) + "/" + ch.urls.length + " …");
    try { localStorage.setItem("live.last", JSON.stringify({ g: findGroup(ch), c: ch.name })); } catch (e) {}
    timer = setTimeout(function () { fail("起播超时"); }, START_TIMEOUT);
    if (window.Hls && Hls.isSupported()) {
      hls = new Hls({ manifestLoadingTimeOut: START_TIMEOUT, manifestLoadingMaxRetry: 0, levelLoadingMaxRetry: 1, fragLoadingMaxRetry: 2, enableWorker: true, lowLatencyMode: false });
      hls.on(Hls.Events.ERROR, function (_, d) {
        if (!d.fatal) return;
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR && hls) { hls.recoverMediaError(); return; }
        fail(d.details || "播放错误");
      });
      hls.loadSource(url); hls.attachMedia(video);
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = url; // iOS / Safari 原生 HLS
    } else {
      video.src = url;
    }
    var p = video.play(); if (p && p.catch) p.catch(function () { /* 自动播放被拦：等待用户点击 */ });
  }

  function findGroup(ch) {
    for (var i = 0; i < data.groups.length; i++) if (data.groups[i].channels.indexOf(ch) >= 0) return data.groups[i].name;
    return "";
  }

  function fail(why) {
    if (!cur) return;
    clearTimeout(timer); timer = null;
    bad[cur.urls[lineIdx]] = true;
    var next = (lineIdx + 1) % cur.urls.length;
    if (cur.urls.length > 1 && next !== startIdx) {
      show("线路 " + (lineIdx + 1) + " 失败（" + why + "），切换到线路 " + (next + 1) + " …");
      var ch = cur; setTimeout(function () { if (cur === ch) play(ch, next); }, 300);
    } else {
      stop(); renderLines();
      show("「" + cur.name + "」所有 https 线路都无法播放（" + why + "）。可点上方线路重试，或在 TVBox 里看（含 http 线路）。");
    }
  }

  video.addEventListener("playing", function () { clearTimeout(timer); timer = null; if (cur) delete bad[cur.urls[lineIdx]]; hide(); renderLines(); });
  video.addEventListener("waiting", function () { if (!timer && cur && video.currentTime > 0) show("缓冲中…"); });
  video.addEventListener("timeupdate", function () { if (video.currentTime > 0 && !overlay.classList.contains("hide") && !timer) hide(); });
  video.addEventListener("error", function () { if (!hls && cur && (video.src || "").length) fail("无法解码/拒绝访问"); });
  document.addEventListener("keydown", function (e) {
    if (e.target.tagName === "INPUT" || !cur) return;
    if (e.key === "n") play(cur, (lineIdx + 1) % cur.urls.length, true);
  });
})();
