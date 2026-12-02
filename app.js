const M3U_URL = "https://kb.t4tv.hz.cz/live.m3u";

const { createApp, ref, computed, watch, nextTick, onMounted, onBeforeUnmount } = Vue;
const FAV = "★ 收藏";
const ALL = "全部";
const RECENT = "最近";
const RECENT_MAX = 10;
const DEAD_TTL_MS = 30 * 60 * 1000;   // a failed channel stays marked this long

const STALL_LIMIT_MS = 10000;   // one stall longer than this -> reconnect / next line
const START_LIMIT_MS = 20000;   // never started within this -> reconnect / next line
const STALL_WINDOW_MS = 60000;  // frequent stalls window
const STALL_COUNT = 3;          // stalls inside window -> downgrade / next line
const MAX_RECOVER = 5;          // auto recoveries per channel before giving up

function readLS(k, d) {
  try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; }
}
function writeLS(k, v) {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
}

// Entries with the same group + name are merged into one channel with several lines.
function parseM3U(body, base) {
  const out = [];
  const byKey = new Map();
  let info = null;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF")) {
      const attr = (k) => (line.match(new RegExp(`${k}="([^"]*)"`)) || [])[1] || "";
      const comma = line.lastIndexOf(",");
      info = {
        name: (comma >= 0 ? line.slice(comma + 1) : "").trim() || attr("tvg-name"),
        group: attr("group-title") || "其他",
        logo: attr("tvg-logo"),
      };
    } else if (!line.startsWith("#") && info) {
      const url = new URL(line, base).href;
      const key = `${info.group}|${info.name}`;
      const hit = byKey.get(key);
      if (hit) {
        if (!hit.urls.includes(url)) hit.urls.push(url);
        if (!hit.logo) hit.logo = info.logo;
      } else {
        const c = { ...info, urls: [url] };
        byKey.set(key, c);
        out.push(c);
      }
      info = null;
    }
  }
  return out;
}

const levelLabel = (l) =>
  l.height ? `${l.height}p` : l.bitrate ? `${Math.round(l.bitrate / 1000)}k` : "?";

createApp({
  setup() {
    const channels = ref([]);
    const loading = ref(true);
    const loadError = ref("");
    const group = ref(ALL);
    const query = ref("");
    const current = ref(null);
    const status = ref("");
    const statusMsg = ref("");
    const favs = ref(new Set(readLS("livetv.favs", [])));
    const video = ref(null);
    const listEl = ref(null);
    const line = ref(0);
    const levels = ref([]);                 // [{ index, label, height }]
    const quality = ref(-1);                // -1 = auto, else level index
    const capped = ref(-1);                 // auto-mode cap set by stall watchdog
    const toast = ref("");
    let hls = null;
    let retries = 0;
    let retryTimer = null;
    let statTimer = null;
    let toastTimer = null;
    let activeLoader = null;   // in-flight fragment loader, for live speed
    let doneBytes = 0;
    let lastBytes = 0;
    let lastT = 0;

    // per-start / per-channel watchdog state
    let startedAt = 0;
    let played = false;
    let stallStart = 0;
    let stallTimes = [];
    let lastAction = 0;
    let recovers = 0;
    let linesTried = 0;

    const showStats = ref(readLS("livetv.stats", false));
    const stats = ref({ mbps: 0, est: 0, buf: 0, res: "", br: 0, dropped: 0, total: 0 });

    const keyOf = (c) => `${c.group}|${c.name}`;
    const isCur = (c) => !!current.value && keyOf(c) === keyOf(current.value);
    const isFav = (c) => favs.value.has(keyOf(c));
    const recent = ref(readLS("livetv.recent", []));          // channel keys, newest first
    const dead = ref(readLS("livetv.dead", {}));              // key -> time of failure
    const isDead = (c) => {
      const t = dead.value[keyOf(c)];
      return !!t && Date.now() - t < DEAD_TTL_MS;
    };
    function setDead(c, on) {
      const k = keyOf(c);
      const now = Date.now();
      const d = {};
      for (const [key, t] of Object.entries(dead.value)) if (now - t < DEAD_TTL_MS) d[key] = t;
      if (on) d[k] = now; else if (!(k in d)) return;
      else delete d[k];
      dead.value = d;
      writeLS("livetv.dead", d);
    }
    function addRecent(c) {
      const k = keyOf(c);
      if (recent.value[0] === k) return;
      recent.value = [k, ...recent.value.filter((x) => x !== k)].slice(0, RECENT_MAX);
      writeLS("livetv.recent", recent.value);
    }

    const lineCount = computed(() => (current.value ? current.value.urls.length : 0));

    const groups = computed(() => {
      const seen = [];
      for (const c of channels.value) if (!seen.includes(c.group)) seen.push(c.group);
      return [ALL, FAV, RECENT, ...seen];
    });

    const filtered = computed(() => {
      const q = query.value.trim().toLowerCase();
      const match = (c) => !q || c.name.toLowerCase().includes(q);
      if (group.value === RECENT) {
        const byKey = new Map(channels.value.map((c) => [keyOf(c), c]));
        return recent.value.map((k) => byKey.get(k)).filter((c) => c && match(c));
      }
      return channels.value.filter((c) => {
        if (group.value === FAV && !isFav(c)) return false;
        if (group.value !== ALL && group.value !== FAV && c.group !== group.value) return false;
        return match(c);
      });
    });

    const fmtMbps = (v) => (v >= 10 ? v.toFixed(0) : v.toFixed(1));
    const speedOf = (s) => s.live || s.mbps;
    const loadLine = computed(() => {
      const s = stats.value;
      const parts = [];
      const sp = speedOf(s);
      parts.push(sp ? `下载 ${fmtMbps(sp)} Mbps` : s.wait >= 2 ? "等待源站响应…" : "连接中…");
      if (s.need) parts.push(`需要 ${fmtMbps(s.need)} Mbps`);
      if (s.buf) parts.push(`缓冲 ${s.buf.toFixed(1)}s`);
      if (s.wait >= 2) parts.push(`${Math.floor(s.wait)}s`);
      return parts.join(" · ");
    });
    const tooSlow = computed(() => {
      const s = stats.value;
      return !!(s.need && s.mbps && s.mbps < s.need * 1.1);
    });
    const levelName = computed(() => {
      const s = stats.value;
      if (levels.value.length < 2) return "";
      const cur = levels.value.find((l) => l.index === s.level);
      return cur ? cur.label : "";
    });

    function notify(msg) {
      toast.value = msg;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => (toast.value = ""), 3500);
    }

    async function loadChannels() {
      try {
        const res = await fetch(M3U_URL, { cache: "no-cache" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        channels.value = parseM3U(await res.text(), res.url || M3U_URL);
        loadError.value = "";
      } catch (e) {
        loadError.value = `频道列表加载失败：${e.message}`;
      } finally {
        loading.value = false;
      }
    }

    function reload() {
      loading.value = true;
      loadChannels();
    }

    function play(c) {
      current.value = c;
      line.value = 0;
      retries = 0;
      recovers = 0;
      linesTried = 0;
      capped.value = -1;
      writeLS("livetv.last", keyOf(c));
      start(c);
    }

    function resetStats() {
      stats.value = { mbps: 0, live: 0, need: 0, wait: 0, est: 0, buf: 0, res: "", br: 0, dropped: 0, total: 0, level: -1 };
      activeLoader = null;
      doneBytes = lastBytes = 0;
      lastT = Date.now();
    }

    function start(c) {
      destroy();
      status.value = "loading";
      statusMsg.value = "";
      resetStats();
      levels.value = [];
      startedAt = Date.now();
      played = false;
      stallStart = 0;
      stallTimes = [];
      statTimer = setInterval(tick, 500);
      const url = c.urls[line.value] || c.urls[0];
      const el = video.value;
      if (window.Hls && Hls.isSupported()) {
        const Base = Hls.DefaultConfig.loader;
        class TrackLoader extends Base {
          load(ctx, cfg, cb) { activeLoader = this; super.load(ctx, cfg, cb); }
        }
        hls = new Hls({ liveSyncDurationCount: 3, manifestLoadingMaxRetry: 2, fLoader: TrackLoader });
        hls.on(Hls.Events.ERROR, (_, d) => d.fatal && onFatal(d));
        hls.on(Hls.Events.MANIFEST_PARSED, onManifest);
        hls.on(Hls.Events.FRAG_LOADED, onFragLoaded);
        hls.loadSource(url);
        hls.attachMedia(el);
      } else if (el.canPlayType("application/vnd.apple.mpegurl")) {
        el.src = url;
        tryPlay(el);
      } else {
        return fail("当前浏览器不支持 HLS 播放", false);
      }
    }

    function onManifest() {
      levels.value = hls.levels
        .map((l, index) => ({ index, label: levelLabel(l), height: l.height || 0 }))
        .sort((a, b) => b.height - a.height);
      const pref = readLS("livetv.quality", -1);   // preferred max height, -1 = auto
      quality.value = -1;
      if (pref > 0 && levels.value.length > 1) {
        const pick = levels.value.find((l) => l.height && l.height <= pref) || levels.value[levels.value.length - 1];
        quality.value = pick.index;
        hls.currentLevel = pick.index;
      }
      if (capped.value >= 0 && quality.value === -1) hls.autoLevelCapping = capped.value;
      tryPlay(video.value);
    }

    function setQuality(q) {
      q = Number(q);
      quality.value = q;
      capped.value = -1;
      if (!hls) return;
      hls.autoLevelCapping = -1;
      hls.currentLevel = q;   // -1 re-enables ABR
      const l = levels.value.find((x) => x.index === q);
      writeLS("livetv.quality", l ? l.height || -1 : -1);
      notify(q === -1 ? "画质：自动" : `画质：${l ? l.label : q}`);
    }

    function switchLine(dir = 1, reason = "") {
      const c = current.value;
      if (!c || c.urls.length < 2) return false;
      line.value = (line.value + dir + c.urls.length) % c.urls.length;
      retries = 0;
      notify(`${reason ? reason + "，" : ""}切换到线路 ${line.value + 1}/${c.urls.length}`);
      start(c);
      return true;
    }

    function tryPlay(el) {
      el.play().catch(() => {
        el.muted = true;
        el.play().catch(() => {
          if (status.value === "loading") status.value = "";
        });
      });
    }

    function onPlaying() {
      status.value = "";
      if (!played && current.value) {
        addRecent(current.value);
        setDead(current.value, false);
      }
      played = true;
      stallStart = 0;
    }

    function onTimeUpdate() {
      if (status.value === "loading" && !video.value.paused) onPlaying();
    }

    function onWaiting() {
      if (status.value === "error") return;
      status.value = "loading";
      if (played && !stallStart) {
        stallStart = Date.now();
        stallTimes.push(stallStart);
      }
    }

    function onPause() {
      if (status.value === "loading") status.value = "";
      stallStart = 0;
    }

    // Long stall or never started: next line if any, else reconnect at live edge.
    function recover(reason) {
      // source never answers: on a single line, give up after one reconnect
      if (reason === "加载超时" && lineCount.value < 2 && recovers >= 1) {
        return fail("源站无响应，该频道暂时无法播放");
      }
      if (recovers++ >= MAX_RECOVER) {
        return fail("多次卡顿/加载失败，该频道暂时无法稳定播放");
      }
      lastAction = Date.now();
      if (switchLine(1, reason)) return;
      notify(`${reason}，重新连接`);
      start(current.value);
    }

    // Frequent short stalls: lower quality cap (auto mode), else next line.
    function degrade() {
      lastAction = Date.now();
      stallTimes = [];
      if (hls && quality.value === -1 && levels.value.length > 1) {
        const cur = hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel;
        const lower = levels.value
          .filter((l) => hls.levels[l.index].bitrate < hls.levels[cur].bitrate)
          .sort((a, b) => hls.levels[b.index].bitrate - hls.levels[a.index].bitrate)[0];
        if (lower) {
          capped.value = lower.index;
          hls.autoLevelCapping = lower.index;
          hls.nextLevel = lower.index;
          return notify(`网络不稳，已降至 ${lower.label}`);
        }
      }
      if (switchLine(1, "频繁卡顿")) return;
      notify("频繁卡顿：源站或网络较慢");
    }

    function onFragLoaded(_, d) {
      const st = d.frag && d.frag.stats;
      if (!st) return;
      const ms = st.loading.end - st.loading.start;
      if (ms <= 0 || !st.loaded) return;
      doneBytes += st.loaded;
      const mbps = (st.loaded * 8) / ms / 1000;
      const s = stats.value;
      s.mbps = s.mbps ? s.mbps * 0.6 + mbps * 0.4 : mbps;
      const dur = d.frag.duration;
      if (dur > 0) {
        const need = (st.loaded * 8) / dur / 1e6;
        s.need = s.need ? s.need * 0.7 + need * 0.3 : need;
      }
    }

    function tick() {
      const el = video.value;
      if (!el) return;
      const s = stats.value;
      let buf = 0;
      for (let i = 0; i < el.buffered.length; i++) {
        if (el.buffered.start(i) <= el.currentTime + 0.5 && el.buffered.end(i) > el.currentTime) {
          buf = el.buffered.end(i) - el.currentTime;
        }
      }
      s.buf = buf;
      // live throughput: bytes finished + bytes of the fragment still downloading
      const now0 = Date.now();
      const ls = activeLoader && activeLoader.stats;
      const inflight = ls && !ls.loading.end ? ls.loaded : 0;
      const bytes = doneBytes + inflight;
      const dt = (now0 - lastT) / 1000;
      if (dt > 0) {
        const inst = ((bytes - lastBytes) * 8) / dt / 1e6;
        s.live = s.live ? s.live * 0.5 + inst * 0.5 : inst;
        if (s.live < 0.01) s.live = 0;
      }
      lastBytes = bytes;
      lastT = now0;
      s.wait = status.value === "loading" ? s.wait + dt : 0;
      s.res = el.videoWidth ? `${el.videoWidth}×${el.videoHeight}` : "";
      const q = el.getVideoPlaybackQuality && el.getVideoPlaybackQuality();
      if (q) { s.dropped = q.droppedVideoFrames; s.total = q.totalVideoFrames; }
      if (hls) {
        s.est = (hls.bandwidthEstimate || 0) / 1e6;
        s.level = hls.currentLevel;
        const lv = hls.levels && hls.levels[hls.currentLevel];
        s.br = lv && lv.bitrate ? lv.bitrate / 1e6 : 0;
      }

      // watchdog
      if (status.value === "error" || status.value === "idle") return;
      const now = Date.now();
      if (!played && status.value === "loading" && now - startedAt > START_LIMIT_MS) {
        return recover("加载超时");
      }
      if (stallStart && now - stallStart > STALL_LIMIT_MS) {
        return recover("卡顿过久");
      }
      if (played && !stallStart && recovers && now - lastAction > 120000) recovers = 0;
      stallTimes = stallTimes.filter((t) => now - t < STALL_WINDOW_MS);
      if (stallTimes.length >= STALL_COUNT && now - lastAction > 30000) degrade();
    }

    function toggleStats() {
      showStats.value = !showStats.value;
      writeLS("livetv.stats", showStats.value);
    }

    function onFatal(d) {
      const code = d.response && d.response.code;
      if (retries++ < 3) {
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR) return hls.recoverMediaError();
        statusMsg.value = `重连中（${retries}/3）…`;
        retryTimer = setTimeout(() => current.value && start(current.value), 1500 * retries);
        return;
      }
      if (++linesTried < lineCount.value && switchLine(1, "线路失败")) return;
      fail(code ? `源站返回 ${code}，该频道暂时无法播放` : "播放失败，请换个频道试试");
    }

    function fail(msg, mark = true) {
      if (mark && current.value) setDead(current.value, true);
      clearInterval(statTimer);
      status.value = "error";
      statusMsg.value = msg;
    }

    function destroy() {
      clearTimeout(retryTimer);
      clearInterval(statTimer);
      if (hls) { hls.destroy(); hls = null; }
      if (video.value) { video.value.removeAttribute("src"); video.value.load(); }
    }

    function step(dir) {
      const list = filtered.value;
      if (!list.length) return;
      const i = list.findIndex(isCur);
      // skip channels marked unavailable, unless every one is
      let j = i;
      for (let n = 0; n < list.length; n++) {
        j = (j + dir + list.length) % list.length;
        if (!isDead(list[j])) break;
      }
      play(list[j]);
      nextTick(() => listEl.value && listEl.value.querySelector(".ch.active")?.scrollIntoView({ block: "nearest" }));
    }

    function toggleFav(c) {
      const s = new Set(favs.value);
      const k = keyOf(c);
      s.has(k) ? s.delete(k) : s.add(k);
      favs.value = s;
      writeLS("livetv.favs", [...s]);
    }

    function hideImg(e) {
      e.target.style.visibility = "hidden";
    }

    function onKey(e) {
      if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
      if (e.key === "ArrowDown" || e.key === "PageDown") { e.preventDefault(); step(1); }
      if (e.key === "ArrowUp" || e.key === "PageUp") { e.preventDefault(); step(-1); }
      if (e.key === "f" && video.value) video.value.requestFullscreen?.();
      if (e.key === "i") toggleStats();
      if (e.key === "l") switchLine(1);
    }

    watch(group, (g) => writeLS("livetv.group", g));

    onMounted(async () => {
      window.addEventListener("keydown", onKey);
      await loadChannels();
      const g = readLS("livetv.group", ALL);
      if (groups.value.includes(g)) group.value = g;
      const last = channels.value.find((c) => keyOf(c) === readLS("livetv.last", ""));
      if (last) { current.value = last; status.value = "idle"; }
    });

    onBeforeUnmount(() => {
      window.removeEventListener("keydown", onKey);
      destroy();
    });

    return {
      FAV, ALL, RECENT, isDead, channels, loading, loadError, group, query, current, status, statusMsg,
      video, listEl, groups, filtered, keyOf, isCur, isFav,
      reload, play, step, toggleFav, hideImg,
      stats, showStats, loadLine, tooSlow, fmtMbps, toggleStats,
      line, lineCount, levels, quality, levelName, toast, setQuality, switchLine,
      onPlaying, onTimeUpdate, onWaiting, onPause,
    };
  },
}).mount("#app");
