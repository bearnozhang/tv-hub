/* 网页直播播放器：分组 / 频道搜索 / hls.js 播放 / 多线路自动+手动切换。
 * 频道表 /channels.json 由 live-web/build.py 构建期生成：urls 是网页可播的 https 线路，
 * ext 是 http 等原始线路（浏览器在 https 页面会拦截），只提供「复制地址 / 外部播放器打开」。 */
(function () {
  "use strict";
  var START_TIMEOUT = 20000; // 起播超时，超时自动切下一条线路
  var $ = function (id) { return document.getElementById(id); };
  var video = $("video"), overlay = $("overlay");
  var data = null, curGroup = 0, curRegion = "中国", cur = null, lineIdx = 0, hls = null, timer = null, startIdx = 0;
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
    $("note").textContent = "网页可播 " + s.channels + " 个频道" + (s.upgraded_lines ? "（含 " + s.upgraded_lines + " 条 http→https 自动升级线路）" : "")
      + (s.ext_only_channels ? "；另有 " + s.ext_only_channels + " 个频道只有 http 线路，标「外部播放」，点开可复制地址或用 TVBox / VLC 等外部播放器打开" : "") + "。";
    var regions = [];
    data.groups.forEach(function(g){ var r=g.region||"中国"; if(regions.indexOf(r)<0) regions.push(r); });
    $("regions").innerHTML = regions.map(function(r){
      var n=data.groups.filter(function(g){return (g.region||"中国")===r;}).reduce(function(a,g){return a+g.channels.length;},0);
      return '<button data-r="'+esc(r)+'">'+esc(r)+"<span>"+n+"</span></button>";
    }).join("");
    $("regions").addEventListener("click",function(e){ var b=e.target.closest("button"); if(!b) return;
      curRegion=b.dataset.r; var i=data.groups.findIndex(function(g){return (g.region||"中国")===curRegion;});
      if(i>=0) curGroup=i; $("q").value=""; renderGroups(); renderChannels(); });
    renderGroupButtons();
    $("groups").addEventListener("click", function (e) {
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
      if (b.dataset.ext) { toggleExt(); return; }
      play(cur, +b.dataset.i, true);
    });
    $("ext").addEventListener("click", function (e) {
      var b = e.target.closest("button[data-copy]"); if (!b || !cur) return;
      copy(cur.ext[+b.dataset.copy], b);
    });
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem("live.last") || "null"); } catch (e) {}
    if (saved) {
      data.groups.forEach(function (g, gi) { if (g.name === saved.g) curGroup = gi; });
    }
    renderGroups(); renderChannels();
    if (saved) {
      var g = data.groups[curGroup], ch = g && g.channels.filter(function (c) { return c.name === saved.c; })[0];
      if (ch && ch.urls.length) { cur = ch; $("nowName").textContent = ch.name; renderLines(); renderChannels(); show("点击 ▶ 继续播放「" + ch.name + "」"); video.addEventListener("play", resumeOnce); }
    }
  }
  function resumeOnce() { video.removeEventListener("play", resumeOnce); if (cur && !hls && !video.src) play(cur, 0); }

  function renderGroupButtons() {
    $("groups").innerHTML = data.groups.map(function (g, i) {
      if ((g.region||"中国") !== curRegion) return "";
      return '<button data-i="' + i + '">' + esc(g.name) + "<span>" + g.channels.length + "</span></button>";
    }).join("");
  }
  function renderGroups() {
    if (data.groups[curGroup]) curRegion = data.groups[curGroup].region || "中国";
    [].forEach.call($("regions").children, function(b){ b.classList.toggle("on", b.dataset.r===curRegion); });
    renderGroupButtons();
    [].forEach.call($("groups").children, function (b) { b.classList.toggle("on", +b.dataset.i === curGroup); });
    $("title").textContent = data.groups[curGroup] ? data.groups[curGroup].name : "直播";
  }

  function renderChannels() {
    var q = $("q").value.trim().toLowerCase(), html = [];
    data.groups.forEach(function (g, gi) {
      if (!q && gi !== curGroup) return;
      g.channels.forEach(function (c, ci) {
        if (q && c.name.toLowerCase().indexOf(q) < 0) return;
        var cls = (c === cur ? "on " : "") + (c.urls.length ? "" : "ext-only");
        html.push('<li data-g="' + gi + '" data-c="' + ci + '"' + (cls.trim() ? ' class="' + cls.trim() + '"' : "") + '><span class="n">' + esc(c.name) +
          '</span><span class="c">' + (c.urls.length ? c.urls.length + " 条线路" : "外部播放") + (q ? " · " + esc(g.name) : "") + "</span></li>");
      });
    });
    $("channels").innerHTML = html.join("") || '<li class="empty">没有匹配的频道</li>';
  }

  function renderLines() {
    if (!cur) { $("lines").innerHTML = ""; return; }
    var ext = cur.ext || [];
    $("lines").innerHTML = cur.urls.map(function (u, i) {
      return '<button data-i="' + i + '" title="' + esc(host(u)) + '" class="' + (i === lineIdx ? "on " : "") + (bad[u] ? "bad" : "") + '">线路 ' + (i + 1) + "</button>";
    }).join("") + (ext.length ? '<button data-ext="1" class="ext-btn">外部播放器 ' + ext.length + "</button>" : "");
    $("nowLine").textContent = cur.urls.length ? "线路 " + (lineIdx + 1) + "/" + cur.urls.length + " · " + host(cur.urls[lineIdx] || "") : "仅 http 线路";
  }

  // 只有 http 等浏览器不能直接播的线路：列出来，可复制、可交给外部播放器（Android 弹出播放器选择）
  var IS_ANDROID = /Android/i.test(navigator.userAgent);
  function safeUrl(u) { return /^(https?|rtmp|rtsp):\/\/[^\s"'<>]+$/i.test(u) ? u : ""; }
  function intentUrl(u) {
    var m = /^([a-z]+):\/\/(.*)$/i.exec(u); if (!m) return "";
    return "intent://" + m[2] + "#Intent;scheme=" + m[1].toLowerCase() + ";type=video/*;end";
  }
  function renderExt() {
    var ext = (cur && cur.ext) || [];
    $("ext").innerHTML = '<p class="muted">浏览器在 https 页面会拦截 http 流。复制地址到 TVBox / VLC / PotPlayer 播放'
      + (IS_ANDROID ? "，或点「打开」选择外部播放器" : "") + "：</p>" + ext.map(function (u, i) {
        var s = safeUrl(u); if (!s) return "";
        return '<div class="ext-row"><code title="' + esc(s) + '">' + esc(host(s) || s) + "</code>"
          + '<button data-copy="' + i + '">复制</button>'
          + (IS_ANDROID ? '<a href="' + esc(intentUrl(s)) + '" rel="noopener noreferrer">打开</a>' : "") + "</div>";
      }).join("");
  }
  function toggleExt(force) {
    var el = $("ext"), open = force === undefined ? el.classList.contains("hide") : force;
    if (open) renderExt();
    el.classList.toggle("hide", !open);
  }
  function copy(u, btn) {
    var done = function () { btn.textContent = "已复制"; setTimeout(function () { btn.textContent = "复制"; }, 1500); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(u).then(done, function () { window.prompt("复制这个地址：", u); });
    } else { window.prompt("复制这个地址：", u); }
  }

  function stop() {
    clearTimeout(timer); timer = null;
    if (hls) { hls.destroy(); hls = null; }
    video.removeAttribute("src"); video.load();
  }

  function play(ch, idx, manual) {
    if (ch !== cur || manual) startIdx = idx; // 自动轮换从这里开始，转一圈即停
    cur = ch; lineIdx = idx;
    var rawUrl = ch.urls[idx]; var url = rawUrl ? "/proxy?u=" + encodeURIComponent(rawUrl) : rawUrl;
    stop(); toggleExt(false); renderLines(); renderChannels();
    $("nowName").textContent = ch.name;
    if (!url) { // 只有 http 线路：不在网页里播，直接给外部播放选项
      document.title = ch.name + " · 直播";
      show("「" + ch.name + "」只有 http 线路，浏览器无法在 https 页面播放。请用下方「外部播放器」。");
      toggleExt(true); return;
    }
    document.title = ch.name + " · 直播";
    show("正在连接 线路 " + (idx + 1) + "/" + ch.urls.length + " …");
    try { localStorage.setItem("live.last", JSON.stringify({ g: findGroup(ch), c: ch.name })); } catch (e) {}
    timer = setTimeout(function () { fail("起播超时"); }, START_TIMEOUT);
    if (/\.mp4(\?|$)/i.test(rawUrl)) {
      video.src = url; // 直链 mp4：原生播放，不走 hls.js
    } else if (window.Hls && Hls.isSupported()) {
      hls = new Hls({ manifestLoadingTimeOut: 15000, fragLoadingTimeOut: 15000, levelLoadingTimeOut: 15000, manifestLoadingMaxRetry: 0, levelLoadingMaxRetry: 1, fragLoadingMaxRetry: 2, enableWorker: true, lowLatencyMode: false });
      hls.on(Hls.Events.ERROR, function (_, d) {
        if (!d.fatal) return;
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR && hls) { hls.recoverMediaError(); return; }
        fail((d.details || "播放错误") + (d.response && d.response.code ? " HTTP " + d.response.code : ""));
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
    while (cur.urls.length > 1 && next !== startIdx && host(cur.urls[next]) === host(cur.urls[lineIdx])) next = (next + 1) % cur.urls.length;
    if (cur.urls.length > 1 && next !== startIdx) {
      show("线路 " + (lineIdx + 1) + " 失败（" + why + "），切换到线路 " + (next + 1) + " …");
      var ch = cur; setTimeout(function () { if (cur === ch) play(ch, next); }, 300);
    } else {
      stop(); renderLines();
      show("「" + cur.name + "」所有 https 线路都无法播放（" + why + "）。可点上方线路重试" + ((cur.ext || []).length ? "，或用「外部播放器」打开 http 线路" : "，或在 TVBox 里看") + "。");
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
