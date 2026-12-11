(() => {
  const CSRF = window.__CSRF__ || "";
  const ALL_FOLDERS = ["Pic", "Video", "Emoji", "File", "Ptt"];
  const SETTINGS_KEY = "qqnt-studio-settings";
  const DEFAULT_SETTINGS = {
    videoMode: "inline",            // "inline" | "hover" | "poster"
    videoMaxAutoMB: 20,             // 0 = disabled, -1 = unlimited, >0 = MB threshold
    lightboxVideoAutoplay: "limit", // "limit" | "always" | "manual"
    gifMode: "auto",                // "auto" | "hover" | "static"
    gifMaxAutoMB: 10,               // 0 = disabled, -1 = unlimited, >0 = MB threshold
    audioAutoplay: true,
    collapseDuplicates: false,      // Fold identical / hardlinked duplicate copies into 1 card
  };

  function loadSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
      return { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function persistSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
    } catch {}
  }

  const state = {
    tab: "groups", // groups | friends | months | orphans
    workPath: "",
    overview: null,
    qqRunning: false,
    chats: [],
    settings: loadSettings(),
    planItems: new Map(),          // Unified cleanup plan cart: key -> { key, type, tag, title, scope, payload, estBytes }
    planImpact: null,              // Live cross-chat impact snapshot from POST /api/plan-impact
    protectedChats: new Map(),     // Chats locked for integrity: "group:id" | "friend:id" -> { kind, id, name }
    pickedFiles: new Map(),        // Explicitly checked individual files: rel -> item
    excludedFiles: new Map(),      // Individual files excluded from bulk plan rules: rel -> item snapshot
    lastPickedIdx: -1,             // For Shift+Click range selection on media cards
    selectedChats: new Map(),      // mirrors chat items in planItems for sidebar red delete checkboxes
    viewedChats: new Map(),        // chats checked with BLUE view checkbox in 群聊/好友
    viewedChatMonths: new Map(),   // sub-months checked with BLUE view checkbox: "group:id|YYYY-MM" -> meta
    expandedChats: new Set(),      // set of "group:id" or "friend:id"
    chatMonthsCache: new Map(),    // key "group:id::folders" -> sub-month array
    selectedMonths: new Map(),     // months checked in 按月浏览 (for multi-select display)
    selectedMonthChats: new Map(), // subchats checked in 按月浏览 (for multi-select display)
    expandedMonths: new Set(),     // set of "YYYY-MM"
    monthChatsCache: new Map(),    // key "YYYY-MM::folders" -> subchat array
    activeView: null,              // { kind: "group"|"friend"|"disk"|"multi_months"|"multi_chats"|"orphan", id, title, sub, ... }
    gallery: {
      items: [],
      total: 0,
      totalBytes: 0,
      uniqueBytes: 0,
      offset: 0,
      limit: 60,
      variant: "all",
      folders: new Set(ALL_FOLDERS),
      selectedMonths: null, // null = all months; Set<string> = explicit subset
      monthStats: [],       // [{month, bytes, files}]
      sort: "size",
      loading: false,
    },
    lightboxIndex: -1,
    analyzeTimer: null,
  };

  let galleryAbort = null;
  let galleryObserver = null;
  let videoObserver = null;
  let gallerySeq = 0;
  let planImpactTimer = null;
  let planImpactSeq = 0;
  let planModalDone = false;
  let lastSidebarAnchorKey = "";
  const activeInlineVideos = new Set();  // poster DOM nodes currently mounted with inline <video>
  const bootingInlineVideos = new Set(); // videos currently loading their first frame
  const pendingInlineVideos = new Set(); // visible poster nodes queued for staggered boot
  const MAX_INLINE_VIDEOS = 24;
  const MAX_CONCURRENT_VIDEO_BOOTS = 3;

  // Shared single-instance inline audio player for gallery audio cards
  const gridAudio = {
    el: new Audio(),
    activeRel: "",
    activeCard: null,
  };
  gridAudio.el.preload = "auto";

  function fmtClock(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  const PLAY_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="8 5 19 12 8 19 8 5"/></svg>`;
  const PAUSE_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>`;
  const SHIELD_OUTLINE_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`;
  const SHIELD_SOLID_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3zm-1.1 13.72L7.4 12.2l1.41-1.41 2.09 2.09 4.59-4.59 1.41 1.41-6 6.02z"/></svg>`;

  function resetGridAudioCardUI(card) {
    if (!card) return;
    const thumb = card.querySelector(".audio-thumb");
    const btn = card.querySelector(".audio-play-btn");
    const st = card.querySelector(".audio-card-status");
    const bar = card.querySelector(".audio-card-progress > i");
    thumb?.classList.remove("is-playing");
    if (btn) {
      btn.classList.remove("is-loading");
      btn.innerHTML = PLAY_SVG;
    }
    if (st) st.textContent = st.dataset.defaultText || "点击试听语音";
    if (bar) bar.style.width = "0%";
  }

  function stopGridAudio() {
    try {
      gridAudio.el.pause();
      gridAudio.el.removeAttribute("src");
      gridAudio.el.load();
    } catch {}
    resetGridAudioCardUI(gridAudio.activeCard);
    gridAudio.activeRel = "";
    gridAudio.activeCard = null;
  }

  gridAudio.el.addEventListener("timeupdate", () => {
    const card = gridAudio.activeCard;
    if (!card) return;
    const dur = gridAudio.el.duration;
    const cur = gridAudio.el.currentTime;
    const bar = card.querySelector(".audio-card-progress > i");
    const st = card.querySelector(".audio-card-status");
    if (bar && Number.isFinite(dur) && dur > 0) {
      bar.style.width = `${Math.min(100, (cur / dur) * 100).toFixed(1)}%`;
    }
    if (st && Number.isFinite(dur) && dur > 0) {
      st.textContent = `${fmtClock(cur)} / ${fmtClock(dur)}`;
    }
  });

  gridAudio.el.addEventListener("ended", () => {
    stopGridAudio();
  });

  gridAudio.el.addEventListener("error", () => {
    if (!gridAudio.activeRel) return;
    const badRel = gridAudio.activeRel;
    stopGridAudio();
    fetch(`/api/audio?rel=${encodeURIComponent(badRel)}`)
      .then((r) => r.ok ? null : r.json().catch(() => null))
      .then((data) => {
        showToast(data?.error || "该音频文件无法解码或已损坏");
      })
      .catch(() => showToast("音频加载失败"));
  });

  function toggleGridAudioPlay(item, card) {
    const rel = item.rel;
    const thumb = card.querySelector(".audio-thumb");
    const btn = card.querySelector(".audio-play-btn");
    const st = card.querySelector(".audio-card-status");

    if (gridAudio.activeRel === rel && gridAudio.activeCard === card) {
      if (gridAudio.el.paused) {
        gridAudio.el.play().then(() => {
          thumb?.classList.add("is-playing");
          if (btn) btn.innerHTML = PAUSE_SVG;
        }).catch(() => {});
      } else {
        gridAudio.el.pause();
        thumb?.classList.remove("is-playing");
        if (btn) btn.innerHTML = PLAY_SVG;
      }
      return;
    }

    stopGridAudio();
    gridAudio.activeRel = rel;
    gridAudio.activeCard = card;
    if (btn) {
      btn.classList.add("is-loading");
      btn.innerHTML = PAUSE_SVG;
    }
    if (st) st.textContent = "正在解码语音...";
    gridAudio.el.src = `/api/audio?rel=${encodeURIComponent(rel)}`;
    gridAudio.el.play().then(() => {
      if (gridAudio.activeRel !== rel) return;
      btn?.classList.remove("is-loading");
      thumb?.classList.add("is-playing");
      if (btn) btn.innerHTML = PAUSE_SVG;
    }).catch(() => {
      if (gridAudio.activeRel === rel) stopGridAudio();
    });
  }

  function canAutoplayVideo(bytes) {
    const mb = Number(state.settings.videoMaxAutoMB);
    if (mb === 0) return false;
    if (mb < 0) return true;
    return (bytes || 0) <= mb * 1024 * 1024;
  }

  function canAutoplayGif(bytes) {
    const mb = Number(state.settings.gifMaxAutoMB);
    if (mb === 0) return false;
    if (mb < 0) return true;
    return (bytes || 0) <= mb * 1024 * 1024;
  }

  function shouldLightboxAutoplayVideo(bytes) {
    const mode = state.settings.lightboxVideoAutoplay;
    if (mode === "always") return true;
    if (mode === "manual") return false;
    return canAutoplayVideo(bytes);
  }

  function pumpPendingInlineVideos() {
    while (
      pendingInlineVideos.size > 0
      && activeInlineVideos.size < MAX_INLINE_VIDEOS
      && bootingInlineVideos.size < MAX_CONCURRENT_VIDEO_BOOTS
    ) {
      const nextEl = pendingInlineVideos.values().next().value;
      pendingInlineVideos.delete(nextEl);
      if (nextEl && nextEl.isConnected && state.lightboxIndex < 0) {
        mountInlineVideoNow(nextEl);
      }
    }
  }

  function mountInlineVideoNow(posterEl) {
    if (!posterEl || !posterEl.isConnected) return;
    if (activeInlineVideos.has(posterEl)) return;
    const src = posterEl.dataset.videoSrc;
    if (!src) return;

    activeInlineVideos.add(posterEl);
    bootingInlineVideos.add(posterEl);

    const finishBoot = () => {
      if (bootingInlineVideos.delete(posterEl)) {
        pumpPendingInlineVideos();
      }
    };

    const bootTimeout = setTimeout(finishBoot, 2500);
    const v = document.createElement("video");
    v.className = "video-inline-el";
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.preload = "auto";
    v.src = src;
    v.addEventListener("playing", () => {
      clearTimeout(bootTimeout);
      if (activeInlineVideos.has(posterEl)) posterEl.classList.add("is-playing");
      finishBoot();
    }, { once: true });
    v.addEventListener("loadeddata", () => {
      clearTimeout(bootTimeout);
      finishBoot();
    }, { once: true });
    v.addEventListener("error", () => {
      clearTimeout(bootTimeout);
      finishBoot();
      stopInlineVideo(posterEl);
    }, { once: true });
    posterEl.appendChild(v);
    v.play().catch(() => {
      clearTimeout(bootTimeout);
      finishBoot();
    });
  }

  function startInlineVideo(posterEl) {
    if (!posterEl || !posterEl.isConnected) return;
    if (activeInlineVideos.has(posterEl)) return;
    const src = posterEl.dataset.videoSrc;
    if (!src) return;
    if (activeInlineVideos.size >= MAX_INLINE_VIDEOS || bootingInlineVideos.size >= MAX_CONCURRENT_VIDEO_BOOTS) {
      pendingInlineVideos.add(posterEl);
      return;
    }
    pendingInlineVideos.delete(posterEl);
    mountInlineVideoNow(posterEl);
  }

  function stopInlineVideo(posterEl) {
    if (!posterEl) return;
    pendingInlineVideos.delete(posterEl);
    bootingInlineVideos.delete(posterEl);
    activeInlineVideos.delete(posterEl);
    posterEl.classList.remove("is-playing");
    posterEl.querySelectorAll("video.video-inline-el").forEach((v) => {
      try {
        v.pause();
        v.removeAttribute("src");
        v.load();
      } catch {}
      v.remove();
    });
    pumpPendingInlineVideos();
  }

  function stopAllInlineVideos() {
    if (videoObserver) {
      videoObserver.disconnect();
      videoObserver = null;
    }
    pendingInlineVideos.clear();
    bootingInlineVideos.clear();
    for (const el of Array.from(activeInlineVideos)) {
      stopInlineVideo(el);
    }
  }

  function setupVideoObserver() {
    if (videoObserver) {
      videoObserver.disconnect();
      videoObserver = null;
    }
    if (state.settings.videoMode !== "inline") return;
    const scrollRoot = document.getElementById("galleryScroll");
    if (!scrollRoot || typeof IntersectionObserver === "undefined") return;
    videoObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        const poster = entry.target;
        if (entry.isIntersecting && state.lightboxIndex < 0) {
          startInlineVideo(poster);
        } else {
          stopInlineVideo(poster);
        }
      });
    }, { root: scrollRoot, threshold: 0.35, rootMargin: "40px 0px" });

    document.querySelectorAll('#galleryGrid .video-poster[data-video-auto="1"]').forEach((el) => {
      videoObserver.observe(el);
    });
  }

  function teardownMediaElements(container) {
    if (!container) return;
    if (container.id === "galleryGrid") {
      stopAllInlineVideos();
      stopGridAudio();
    }
    container.querySelectorAll("video, audio").forEach((m) => {
      try {
        m.pause();
        m.removeAttribute("src");
        m.load();
      } catch {}
    });
    container.querySelectorAll("img").forEach((img) => {
      try {
        if (!img.complete) img.removeAttribute("src");
      } catch {}
    });
  }

  const AVATAR_PALETTE = [
    "#3b5bdb", "#0f766e", "#b45309", "#be123c", "#4338ca", "#0369a1", "#4d7c0f", "#7c2d12"
  ];

  function fmtBytes(bytes) {
    if (!bytes || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    let val = bytes;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val >= 100 || i <= 1 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
  }

  function fmtDate(ts) {
    if (!ts) return "";
    const d = new Date(ts * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function hashColor(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return AVATAR_PALETTE[h % AVATAR_PALETTE.length];
  }

  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  async function apiGet(url, signal) {
    const res = await fetch(url, { cache: "no-store", signal });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function apiPost(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": CSRF,
      },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  function getSidebarFolders() {
    return Array.from(document.querySelectorAll("#cleanupFolderChips input:checked")).map((el) => el.value);
  }

  function getGalleryFoldersList() {
    return ALL_FOLDERS.filter((f) => state.gallery.folders.has(f));
  }

  function syncGalleryFolderCheckboxes() {
    document.querySelectorAll("#galleryFolderChips input[type=checkbox]").forEach((cb) => {
      cb.checked = state.gallery.folders.has(cb.value);
    });
  }

  function updateGalleryFolderBadges(folderCounts) {
    document.querySelectorAll("#galleryFolderChips .folder-pill-check").forEach((el) => {
      const f = el.dataset.folder;
      const fc = folderCounts?.[f];
      const em = el.querySelector(".fsize");
      if (em) em.textContent = fc && fc.bytes > 0 ? fmtBytes(fc.bytes) : "0";
    });
  }

  function updateThemeIcons() {
    const dark = document.documentElement.getAttribute("data-theme") === "dark";
    document.getElementById("themeIconSun").style.display = dark ? "none" : "block";
    document.getElementById("themeIconMoon").style.display = dark ? "block" : "none";
  }

  function updateQqStatus(running) {
    state.qqRunning = running;
    const pill = document.getElementById("qqStatusPill");
    const txt = document.getElementById("qqStatusText");
    pill.classList.toggle("is-warn", running);
    pill.classList.toggle("is-ok", !running);
    txt.textContent = running ? "QQ 运行中（分析/清理前需退出）" : "QQ 已退出 · 可安全操作";
    document.getElementById("analyzeQqWarn").classList.toggle("hidden", !running);
    document.getElementById("planQqWarn").classList.toggle("hidden", !running);
    document.getElementById("dedupQqWarn")?.classList.toggle("hidden", !running);
    const applyDedupBtn = document.getElementById("applyDedupBtn");
    if (applyDedupBtn && running) applyDedupBtn.disabled = true;
  }

  function renderOverview(ov) {
    state.overview = ov;
    updateQqStatus(Boolean(ov.qq_running));

    const physBytes = typeof ov.physical_bytes === "number" ? ov.physical_bytes : ov.total_bytes;
    const hlSaved = ov.hardlink_saved_bytes || 0;
    document.getElementById("totalBytesLabel").textContent = fmtBytes(hlSaved > 0 ? physBytes : ov.total_bytes);
    document.getElementById("totalFilesLabel").textContent = hlSaved > 0
      ? `${(ov.total_files || 0).toLocaleString()} 个媒体文件（逻辑 ${fmtBytes(ov.total_bytes)}）`
      : `${(ov.total_files || 0).toLocaleString()} 个媒体文件`;
    const hlPill = document.getElementById("hardlinkSavedPill");
    if (hlPill) {
      hlPill.classList.toggle("hidden", hlSaved <= 0);
      if (hlSaved > 0) {
        hlPill.textContent = `硬链接已无损省 ${fmtBytes(hlSaved)}`;
      }
    }
    document.getElementById("kpiOri").textContent = fmtBytes(ov.pic_breakdown?.ori_bytes || 0);
    document.getElementById("kpiThumb").textContent = fmtBytes(ov.pic_breakdown?.thumb_bytes || 0);

    const legacyDetected = Boolean(ov.legacy_detected);
    const includeLegacy = Boolean(ov.include_legacy);
    const showLegacyUI = legacyDetected && includeLegacy && (ov.legacy_total_files || 0) > 0;

    const eyebrowEl = document.getElementById("overviewEyebrow");
    if (eyebrowEl) {
      eyebrowEl.textContent = showLegacyUI ? "NT_DATA + 老 QQ 9.x 媒体总览" : "NT_DATA 本地媒体总览";
    }
    const legPill = document.getElementById("legacyTogglePill");
    const legCb = document.getElementById("legacyToggleCb");
    const legMeta = document.getElementById("legacyToggleMeta");
    if (legPill && legCb && legMeta) {
      legPill.classList.toggle("hidden", !legacyDetected);
      legCb.checked = includeLegacy;
      legPill.classList.toggle("is-off", !includeLegacy);
      legMeta.textContent = includeLegacy && ov.legacy_total_bytes > 0
        ? fmtBytes(ov.legacy_total_bytes)
        : (includeLegacy ? "0 B" : "已关闭");
    }

    const kpiLegItem = document.getElementById("kpiLegacyItem");
    const kpiLegVal = document.getElementById("kpiLegacyUnmatched");
    if (kpiLegItem && kpiLegVal) {
      kpiLegItem.classList.toggle("hidden", !showLegacyUI);
      kpiLegVal.textContent = fmtBytes(ov.legacy_unmatched_bytes || 0);
    }

    const legTabBtn = document.getElementById("legacyTabBtn");
    const tabsBar = document.getElementById("sidebarTabs");
    if (legTabBtn && tabsBar) {
      legTabBtn.classList.toggle("hidden", !showLegacyUI);
      tabsBar.classList.toggle("has-5-tabs", showLegacyUI);
    }
    if (!showLegacyUI && state.tab === "legacy") {
      state.tab = ov.chat_ready ? "groups" : "months";
      document.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.tab));
    }

    const snapBtn = document.getElementById("snapshotBtnLabel");
    if (ov.chat_ready) {
      document.getElementById("kpiChats").textContent = `${ov.groups_count} 群 · ${ov.friends_count} 好友`;
      document.getElementById("kpiOrphans").textContent = fmtBytes(ov.orphan_bytes || 0);
      snapBtn.textContent = ov.snapshot?.snapshot_fresh ? "快照已就绪 · 重新分析" : "快照已过期 · 更新分析";
    } else {
      document.getElementById("kpiChats").textContent = "未解锁";
      document.getElementById("kpiOrphans").textContent = "需解锁";
      snapBtn.textContent = "解锁按群 / 好友分析";
    }

    const total = Math.max(1, ov.total_bytes || 1);
    const segs = [
      { label: "Pic 原图", bytes: ov.pic_breakdown?.ori_bytes || 0, color: "var(--c-pic-ori)" },
      { label: "Pic 缩略图", bytes: ov.pic_breakdown?.thumb_bytes || 0, color: "var(--c-pic-thumb)" },
      { label: "Emoji 表情", bytes: ov.categories?.Emoji?.bytes || 0, color: "var(--c-emoji)" },
      { label: "Video 视频", bytes: ov.categories?.Video?.bytes || 0, color: "var(--c-video)" },
      { label: "File 文件", bytes: ov.categories?.File?.bytes || 0, color: "var(--c-file)" },
      { label: "Ptt 语音", bytes: ov.categories?.Ptt?.bytes || 0, color: "var(--c-ptt)" },
    ].filter((s) => s.bytes > 0);

    document.getElementById("storageBar").innerHTML = segs
      .map((s) => `<div class="storage-seg" style="width:${(s.bytes / total * 100).toFixed(2)}%;background:${s.color}" title="${s.label}: ${fmtBytes(s.bytes)}"></div>`)
      .join("");

    const legLegend = showLegacyUI
      ? `<span class="legend-item" style="margin-left:auto;color:var(--c-legacy)"><span class="legend-swatch" style="background:var(--c-legacy)"></span>含老 QQ 9.x <strong>${fmtBytes(ov.legacy_total_bytes)}</strong>${ov.chat_ready ? `（已对齐 ${fmtBytes(ov.legacy_matched_bytes)} · 未对齐 ${fmtBytes(ov.legacy_unmatched_bytes)}）` : ""}</span>`
      : "";

    document.getElementById("categoryLegend").innerHTML = segs
      .map((s) => `<span class="legend-item"><span class="legend-swatch" style="background:${s.color}"></span>${s.label} <strong>${fmtBytes(s.bytes)}</strong></span>`)
      .join("") + legLegend;
  }

  /* ==================== Month Multi-Select Popover (Requirement 1) ==================== */
  function getEffectiveMonthParam() {
    const sel = state.gallery.selectedMonths;
    if (sel === null) return "All";
    if (sel.size === 0) return "__NONE__";
    return Array.from(sel).join(",");
  }

  function renderMonthPicker() {
    const stats = state.gallery.monthStats || [];
    const listEl = document.getElementById("monthPickerList");
    const labelEl = document.getElementById("monthPickerLabel");
    const summaryEl = document.getElementById("monthPopSummary");
    const sel = state.gallery.selectedMonths;

    const totalMonths = stats.length;
    if (totalMonths === 0) {
      labelEl.textContent = "无月份数据";
      summaryEl.textContent = "0 个月";
      listEl.innerHTML = `<div class="empty-hint" style="padding:14px">暂无月份</div>`;
      return;
    }

    const isAll = sel === null || (sel.size === totalMonths && stats.every((m) => sel.has(m.month)));
    if (isAll) {
      labelEl.textContent = `全部月份 (${totalMonths})`;
      summaryEl.textContent = `已全选 ${totalMonths} 个月`;
    } else if (sel.size === 0) {
      labelEl.textContent = "未选月份 (0)";
      summaryEl.textContent = "未选中任何月份";
    } else {
      let sumB = 0;
      stats.forEach((m) => { if (sel.has(m.month)) sumB += m.bytes; });
      labelEl.textContent = `已选 ${sel.size}/${totalMonths} 月 · ${fmtBytes(sumB)}`;
      summaryEl.textContent = `已选 ${sel.size} 月 · ${fmtBytes(sumB)}`;
    }

    const maxB = Math.max(1, ...stats.map((m) => m.bytes));
    listEl.innerHTML = stats.map((m) => {
      const checked = sel === null || sel.has(m.month);
      const pct = (m.bytes / maxB * 100).toFixed(1);
      return `
        <label class="month-pop-item">
          <input type="checkbox" value="${escapeHtml(m.month)}" ${checked ? "checked" : ""} />
          <span class="month-pop-ym">${escapeHtml(m.month)}</span>
          <span class="month-pop-bar"><i style="width:${pct}%"></i></span>
          <span class="month-pop-size">${fmtBytes(m.bytes)} · ${m.files}</span>
        </label>`;
    }).join("");

    listEl.querySelectorAll("input[type=checkbox]").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (state.gallery.selectedMonths === null) {
          state.gallery.selectedMonths = new Set(stats.map((m) => m.month));
        }
        if (cb.checked) state.gallery.selectedMonths.add(cb.value);
        else state.gallery.selectedMonths.delete(cb.value);
        if (state.gallery.selectedMonths.size === stats.length) {
          state.gallery.selectedMonths = null;
        }
        renderMonthPicker();
        renderInspectorActions();
        loadGallery(false);
      });
    });
  }

  /* ==================== Sidebar: Groups / Friends / Expandable Months Tree / Orphans ==================== */
  async function loadMonthSubChats(month) {
    const folders = getSidebarFolders();
    const fKey = (folders.length ? folders : ALL_FOLDERS).join(",");
    const cacheKey = `${month}::${fKey}`;
    if (state.monthChatsCache.has(cacheKey)) return state.monthChatsCache.get(cacheKey);
    const data = await apiGet(`/api/month-chats?month=${encodeURIComponent(month)}&folders=${encodeURIComponent(fKey)}`);
    const rows = data.chats || [];
    state.monthChatsCache.set(cacheKey, rows);
    return rows;
  }

  function applyMonthsMultiView(fallbackMonthObj) {
    const wholeMonths = Array.from(state.selectedMonths.keys());
    const subEntries = Array.from(state.selectedMonthChats.entries());

    if (wholeMonths.length > 0 || subEntries.length > 0) {
      const titleParts = [];
      if (wholeMonths.length) titleParts.push(`${wholeMonths.length} 个整月`);
      if (subEntries.length) titleParts.push(`${subEntries.length} 个月内会话`);
      const detailLabels = [
        ...wholeMonths.slice(0, 3),
        ...subEntries.slice(0, 3).map(([, s]) => `${s.month} ${s.name}`),
      ];
      selectView({
        kind: "multi_months",
        id: "multi",
        wholeMonths,
        monthChats: subEntries.map(([k]) => k),
        title: `多选联合展示（${titleParts.join(" + ")}）`,
        sub: detailLabels.join("、") + (wholeMonths.length + subEntries.length > detailLabels.length ? " 等" : ""),
      });
      return;
    }

    if (fallbackMonthObj) {
      selectView({
        kind: "disk",
        id: fallbackMonthObj.month,
        monthObj: fallbackMonthObj,
        title: `${fallbackMonthObj.month} 全部本地媒体`,
        sub: "点左侧 ▸ 可展开该月各会话占比；勾选多个月份或子会话即可联合展示与清理",
      });
    }
  }

  /* ==================== Month Tree Delete Helpers (Red Delete Checkboxes) ==================== */
  function isMonthWholeMarkedDelete(month) {
    for (const entry of state.planItems.values()) {
      if (entry.payload?.type === "month" && entry.payload.month === month) return true;
    }
    return false;
  }

  function getMonthSubMarkedDeleteSet(month) {
    const out = new Set();
    for (const entry of state.planItems.values()) {
      const p = entry.payload;
      if (p?.type === "month_chat" && p.month === month) {
        out.add(`${p.kind}:${p.id}`);
      }
    }
    return out;
  }

  function isSubchatMarkedDelete(month, kind, id) {
    if (isMonthWholeMarkedDelete(month)) return true;
    for (const entry of state.planItems.values()) {
      const p = entry.payload;
      if (p?.type === "month_chat" && p.month === month && p.kind === kind && p.id === id) return true;
    }
    return false;
  }

  function clearMonthDeletePlans(month) {
    for (const [k, entry] of Array.from(state.planItems.entries())) {
      const p = entry.payload;
      if ((p?.type === "month" || p?.type === "month_chat") && p.month === month) {
        state.planItems.delete(k);
      }
    }
    pruneOrphanExclusions();
  }

  function removeSubchatDeletePlan(month, kind, id) {
    for (const [k, entry] of Array.from(state.planItems.entries())) {
      const p = entry.payload;
      if (p?.type === "month_chat" && p.month === month && p.kind === kind && p.id === id) {
        state.planItems.delete(k);
      }
    }
    pruneOrphanExclusions();
  }

  function makeMonthPlanEntry(month, mObj, folders) {
    const fKey = folders.slice().sort().join(",");
    let est = 0;
    if (mObj) folders.forEach((f) => { est += mObj[f] || 0; });
    return {
      key: `month|${month}|${fKey}|all`,
      tag: "月",
      tagCls: "group",
      title: `${month} 整月媒体`,
      scope: `${folders.join(", ")} · ${variantLabel("all")}`,
      estBytes: est,
      payload: { type: "month", month, folders: folders.slice(), variant: "all" },
    };
  }

  function makeMonthChatPlanEntry(month, scObj, folders, includeShared = false) {
    const fKey = folders.slice().sort().join(",");
    const tok = `${month}|${scObj.kind}:${scObj.id}`;
    return {
      key: `month_chat|${tok}|${fKey}|all`,
      tag: scObj.kind === "group" ? "群" : scObj.kind === "friend" ? "友" : scObj.kind === "legacy_unmatched" ? "旧" : "孤",
      tagCls: scObj.kind,
      title: `${month} · ${scObj.name}`,
      scope: `${folders.join(", ")} · ${variantLabel("all")}`,
      estBytes: includeShared ? (scObj.bytes || 0) : (scObj.unique_bytes || scObj.bytes || 0),
      payload: {
        type: "month_chat",
        month,
        kind: scObj.kind,
        id: scObj.id,
        name: scObj.name,
        folders: folders.slice(),
        variant: "all",
        include_shared: Boolean(includeShared),
      },
    };
  }

  function pruneRedundantManualPicks() {
    for (const [rel, item] of Array.from(state.pickedFiles.entries())) {
      if (isItemDeletedByBulkPlan(item, false)) state.pickedFiles.delete(rel);
    }
    syncManualPlanEntry();
  }

  function updateSidebarLegend() {
    const el = document.getElementById("sidebarLegend");
    if (!el) return;
    const chatReady = Boolean(state.overview?.chat_ready);
    if ((state.tab === "groups" || state.tab === "friends") && chatReady) {
      el.classList.remove("hidden");
      el.innerHTML = `
        <span class="legend-pill is-view"><i class="legend-dot is-view"></i>蓝=查看</span>
        <span class="legend-pill is-del"><i class="legend-dot is-del"></i>红=删独享</span>
        <span class="legend-pill is-gold"><i class="legend-dot is-gold"></i>✦ 金=含跨会话共用</span>`;
    } else if (state.tab === "months") {
      el.classList.remove("hidden");
      el.innerHTML = `
        <span class="legend-pill is-view"><i class="legend-dot is-view"></i>蓝框 = 筛选查看</span>
        <span class="legend-pill is-del">红框 = 标记删除<i class="legend-dot is-del"></i></span>`;
    } else {
      el.classList.add("hidden");
      el.innerHTML = "";
    }
  }

  async function renderMonthsTree() {
    const listEl = document.getElementById("sidebarList");
    const prevScrollTop = listEl.scrollTop;
    const months = state.overview?.months || [];
    if (!months.length) {
      listEl.innerHTML = `<div class="empty-hint">未在 nt_data 中找到分月媒体目录。</div>`;
      return;
    }
    const maxBytes = Math.max(1, ...months.map((m) => m.bytes));
    const chatReady = Boolean(state.overview?.chat_ready);
    const folders = getSidebarFolders();
    const effFolders = folders.length ? folders : ALL_FOLDERS.slice();
    const fKey = effFolders.join(",");

    listEl.innerHTML = months.map((m) => {
      const isWhole = state.selectedMonths.has(m.month);
      const selectedSubCount = Array.from(state.selectedMonthChats.keys()).filter((k) => k.startsWith(`${m.month}|`)).length;
      const active = (state.activeView?.kind === "disk" && state.activeView?.id === m.month)
        || (state.activeView?.kind === "multi_months" && (isWhole || selectedSubCount > 0));
      const checked = isWhole;
      const delWhole = isMonthWholeMarkedDelete(m.month);
      const delSubSet = getMonthSubMarkedDeleteSet(m.month);
      const delSubCount = delSubSet.size;
      const expanded = state.expandedMonths.has(m.month);
      const cachedSubs = expanded ? state.monthChatsCache.get(`${m.month}::${fKey}`) : null;

      let subHtml = "";
      if (expanded) {
        if (!chatReady) {
          subHtml = `<div class="month-sublist"><div class="subchat-hint">需先解锁数据库快照，才可按会话展开</div></div>`;
        } else if (!cachedSubs) {
          subHtml = `<div class="month-sublist"><div class="subchat-hint">正在统计该月各会话占比...</div></div>`;
        } else if (!cachedSubs.length) {
          subHtml = `<div class="month-sublist"><div class="subchat-hint">该月在所选目录下无媒体记录</div></div>`;
        } else {
          const checkedInMonth = isWhole ? cachedSubs.length : selectedSubCount;
          const delInMonth = delWhole ? cachedSubs.length : cachedSubs.filter((sc) => delSubSet.has(`${sc.kind}:${sc.id}`)).length;
          const barHtml = cachedSubs.length > 1
            ? `<div class="month-sublist-bar">
                <span class="month-sublist-actions">
                  <span>看 ${checkedInMonth}/${cachedSubs.length}</span>
                  <button class="btn-text subchat-invert-btn" data-month="${escapeHtml(m.month)}" type="button">反选</button>
                </span>
                <span class="month-sublist-actions">
                  <span style="color:var(--danger)">删 ${delInMonth}/${cachedSubs.length}</span>
                  <button class="btn-text btn-text-danger subchat-del-invert-btn" data-month="${escapeHtml(m.month)}" type="button">反选</button>
                </span>
              </div>`
            : "";
          subHtml = `<div class="month-sublist">${barHtml}` + cachedSubs.map((sc) => {
            const subKey = `${m.month}|${sc.kind}:${sc.id}`;
            const scChecked = isWhole || state.selectedMonthChats.has(subKey);
            const scDel = delWhole || delSubSet.has(`${sc.kind}:${sc.id}`);
            const scActive = state.activeView?.kind === "multi_months" && state.activeView.monthChats?.length === 1 && state.activeView.monthChats[0] === subKey && !state.activeView.wholeMonths?.length;
            const tagText = sc.kind === "group" ? "群" : sc.kind === "friend" ? "友" : sc.kind === "legacy_unmatched" ? "旧" : "孤";
            return `
              <div class="subchat-row ${scActive ? "active" : ""} ${scDel ? "is-del" : ""}" data-subkey="${escapeHtml(subKey)}" data-month="${escapeHtml(m.month)}">
                <input type="checkbox" class="chat-check subchat-check" data-subkey="${escapeHtml(subKey)}" title="蓝框：筛选查看该会话" ${scChecked ? "checked" : ""} />
                <span class="subchat-tag ${sc.kind}">${tagText}</span>
                <span class="subchat-name" title="${escapeHtml(sc.name)}">${escapeHtml(sc.name)}</span>
                <span class="subchat-size">${fmtBytes(sc.bytes)}</span>
                <label class="month-del-slot ${scDel ? "is-checked" : ""}" title="红框：标记/取消删除该月此会话">
                  <input type="checkbox" class="del-check subchat-del-check" data-subkey="${escapeHtml(subKey)}" data-month="${escapeHtml(m.month)}" ${scDel ? "checked" : ""} />
                </label>
              </div>`;
          }).join("") + `</div>`;
        }
      }

      return `
        <div class="month-group-wrap">
          <div class="chat-row month-row-grid ${active ? "active" : ""} ${delWhole || delSubCount > 0 ? "is-del" : ""}" data-month="${escapeHtml(m.month)}">
            <button class="month-expand-btn ${expanded ? "expanded" : ""}" data-expand="${escapeHtml(m.month)}" title="展开该月会话占比" type="button">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><path d="m9 18 6-6-6-6"/></svg>
            </button>
            <input type="checkbox" class="chat-check month-check" data-month="${escapeHtml(m.month)}" title="蓝框：筛选查看该月" ${checked ? "checked" : ""} />
            <div class="avatar" style="width:28px;height:28px;font-size:11px;background:${hashColor(m.month)}">${escapeHtml(m.month.slice(-2))}</div>
            <div class="chat-main">
              <div class="chat-name">${escapeHtml(m.month)}</div>
              <div class="chat-meta">图 ${fmtBytes(m.Pic)} · 表 ${fmtBytes(m.Emoji)} · 视 ${fmtBytes(m.Video)}</div>
              <div class="chat-bar-wrap"><div class="chat-bar-uniq" style="width:${(m.bytes / maxBytes * 100).toFixed(1)}%"></div></div>
            </div>
            <div class="chat-size">
              <span class="chat-size-main">${fmtBytes(m.bytes)}</span>
              <span class="chat-size-sub">${m.files.toLocaleString()} 项</span>
            </div>
            <label class="month-del-slot ${delWhole || delSubCount > 0 ? "is-checked" : ""}" title="红框：标记/取消整月加入清理计划">
              <input type="checkbox" class="del-check month-del-check" data-month="${escapeHtml(m.month)}" ${delWhole ? "checked" : ""} />
            </label>
          </div>
          ${subHtml}
        </div>`;
    }).join("");

    // Set tri-state indeterminate status on partially selected view & delete checkboxes
    listEl.querySelectorAll(".month-check").forEach((cb) => {
      const month = cb.dataset.month;
      const isWhole = state.selectedMonths.has(month);
      const hasSub = Array.from(state.selectedMonthChats.keys()).some((k) => k.startsWith(`${month}|`));
      cb.indeterminate = !isWhole && hasSub;
    });
    listEl.querySelectorAll(".month-del-check").forEach((cb) => {
      const month = cb.dataset.month;
      const isWholeDel = isMonthWholeMarkedDelete(month);
      const hasSubDel = getMonthSubMarkedDeleteSet(month).size > 0;
      cb.indeterminate = !isWholeDel && hasSubDel;
    });

    // Bind expand buttons
    listEl.querySelectorAll(".month-expand-btn").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const month = btn.dataset.expand;
        if (state.expandedMonths.has(month)) {
          state.expandedMonths.delete(month);
          renderMonthsTree();
        } else {
          state.expandedMonths.add(month);
          renderMonthsTree();
          if (chatReady) {
            try {
              await loadMonthSubChats(month);
              renderMonthsTree();
            } catch (err) {
              showToast(`展开失败：${err.message}`);
            }
          }
        }
      });
    });

    // Bind per-month VIEW invert button (blue)
    listEl.querySelectorAll(".subchat-invert-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const month = btn.dataset.month;
        const mObj = months.find((x) => x.month === month);
        const subs = state.monthChatsCache.get(`${month}::${fKey}`) || [];
        if (!subs.length) return;
        const wasWhole = state.selectedMonths.has(month);
        const curSet = new Set();
        if (wasWhole) {
          subs.forEach((s) => curSet.add(`${month}|${s.kind}:${s.id}`));
        } else {
          for (const k of state.selectedMonthChats.keys()) {
            if (k.startsWith(`${month}|`)) curSet.add(k);
          }
        }
        state.selectedMonths.delete(month);
        for (const k of Array.from(state.selectedMonthChats.keys())) {
          if (k.startsWith(`${month}|`)) state.selectedMonthChats.delete(k);
        }
        const nextSubs = subs.filter((s) => !curSet.has(`${month}|${s.kind}:${s.id}`));
        if (nextSubs.length === subs.length && mObj) {
          state.selectedMonths.set(month, mObj);
        } else {
          nextSubs.forEach((s) => state.selectedMonthChats.set(`${month}|${s.kind}:${s.id}`, s));
        }
        updateSelectionDock();
        applyMonthsMultiView(mObj || months[0]);
        renderMonthsTree();
      });
    });

    // Bind per-month DELETE invert button (red)
    listEl.querySelectorAll(".subchat-del-invert-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const month = btn.dataset.month;
        const mObj = months.find((x) => x.month === month);
        const subs = state.monthChatsCache.get(`${month}::${fKey}`) || [];
        if (!subs.length) return;
        const wasWholeDel = isMonthWholeMarkedDelete(month);
        const curDel = wasWholeDel ? new Set(subs.map((s) => `${s.kind}:${s.id}`)) : getMonthSubMarkedDeleteSet(month);
        clearMonthDeletePlans(month);
        const nextDel = subs.filter((s) => !curDel.has(`${s.kind}:${s.id}`));
        if (nextDel.length === subs.length) {
          const entry = makeMonthPlanEntry(month, mObj, effFolders);
          state.planItems.set(entry.key, entry);
        } else {
          nextDel.forEach((s) => {
            const entry = makeMonthChatPlanEntry(month, s, effFolders);
            state.planItems.set(entry.key, entry);
          });
        }
        pruneRedundantManualPicks();
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        renderMonthsTree();
      });
    });

    // Bind month row click + VIEW checkbox (blue) + DELETE checkbox (red)
    listEl.querySelectorAll(".month-row-grid").forEach((row) => {
      const month = row.dataset.month;
      const mObj = months.find((x) => x.month === month);
      row.addEventListener("click", (e) => {
        if (e.target.closest(".month-expand-btn") || e.target.closest(".month-del-slot") || e.target.classList.contains("chat-check")) return;
        selectView({
          kind: "disk",
          id: month,
          monthObj: mObj,
          title: `${month} 全部本地媒体`,
          sub: "蓝框 = 筛选查看 · 红框 = 加入清理计划（点左侧 ▸ 可展开该月各会话）",
        });
        renderMonthsTree();
      });

      const viewCb = row.querySelector(".month-check");
      viewCb.addEventListener("change", () => {
        for (const k of Array.from(state.selectedMonthChats.keys())) {
          if (k.startsWith(`${month}|`)) state.selectedMonthChats.delete(k);
        }
        if (viewCb.checked && mObj) state.selectedMonths.set(month, mObj);
        else state.selectedMonths.delete(month);
        updateSelectionDock();
        applyMonthsMultiView(mObj || months[0]);
        renderMonthsTree();
      });

      const delSlot = row.querySelector(".month-del-slot");
      const delCb = row.querySelector(".month-del-check");
      delSlot.addEventListener("click", (e) => e.stopPropagation());
      delCb.addEventListener("change", () => {
        clearMonthDeletePlans(month);
        if (delCb.checked) {
          const entry = makeMonthPlanEntry(month, mObj, effFolders);
          state.planItems.set(entry.key, entry);
          clearExclusionsForPayload(entry.payload);
          state.gallery.folders = new Set(effFolders);
          syncGalleryFolderCheckboxes();
          pruneRedundantManualPicks();
          if (state.activeView?.kind === "disk" && state.activeView?.id === month) {
            loadGallery(false);
          } else {
            selectView({
              kind: "disk",
              id: month,
              monthObj: mObj,
              title: `${month} 全部本地媒体`,
              sub: "蓝框 = 筛选查看 · 红框 = 加入清理计划（点左侧 ▸ 可展开该月各会话）",
            });
          }
        }
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        renderMonthsTree();
      });
    });

    // Bind 2nd-level subchat rows: VIEW checkbox (blue) + DELETE checkbox (red)
    listEl.querySelectorAll(".subchat-row").forEach((row) => {
      const subKey = row.dataset.subkey;
      const month = row.dataset.month;
      const mObj = months.find((x) => x.month === month);
      const subs = state.monthChatsCache.get(`${month}::${fKey}`) || [];
      const scObj = subs.find((s) => `${month}|${s.kind}:${s.id}` === subKey);
      if (!scObj) return;

      row.addEventListener("click", (e) => {
        if (e.target.closest(".month-del-slot") || e.target.classList.contains("chat-check")) return;
        selectView({
          kind: "multi_months",
          id: subKey,
          wholeMonths: [],
          monthChats: [subKey],
          singleSubObj: scObj,
          title: `${month} · ${scObj.name}`,
          sub: `${scObj.kind === "group" ? "群聊" : scObj.kind === "friend" ? "好友" : scObj.kind === "legacy_unmatched" ? "旧版 QQ 未对齐" : "QQNT 孤儿"} · 该月占用 ${fmtBytes(scObj.bytes)}（独享 ${fmtBytes(scObj.unique_bytes)}）· ${scObj.files.toLocaleString()} 项`,
        });
        renderMonthsTree();
      });

      const viewCb = row.querySelector(".subchat-check");
      viewCb.addEventListener("change", () => {
        if (state.selectedMonths.has(month)) {
          state.selectedMonths.delete(month);
          subs.forEach((s) => {
            const k = `${month}|${s.kind}:${s.id}`;
            if (k !== subKey) state.selectedMonthChats.set(k, s);
          });
        } else if (viewCb.checked) {
          state.selectedMonthChats.set(subKey, scObj);
          const allChecked = subs.length > 0 && subs.every((s) => state.selectedMonthChats.has(`${month}|${s.kind}:${s.id}`));
          if (allChecked && mObj) {
            subs.forEach((s) => state.selectedMonthChats.delete(`${month}|${s.kind}:${s.id}`));
            state.selectedMonths.set(month, mObj);
          }
        } else {
          state.selectedMonthChats.delete(subKey);
        }
        updateSelectionDock();
        applyMonthsMultiView(mObj || months[0]);
        renderMonthsTree();
      });

      const delSlot = row.querySelector(".month-del-slot");
      const delCb = row.querySelector(".subchat-del-check");
      delSlot.addEventListener("click", (e) => e.stopPropagation());
      delCb.addEventListener("change", () => {
        if (isMonthWholeMarkedDelete(month)) {
          // Whole month was marked for deletion -> unchecking 1 subchat splits into all OTHER subchats
          clearMonthDeletePlans(month);
          subs.forEach((s) => {
            if (!(s.kind === scObj.kind && s.id === scObj.id)) {
              const entry = makeMonthChatPlanEntry(month, s, effFolders);
              state.planItems.set(entry.key, entry);
            }
          });
        } else if (delCb.checked) {
          const entry = makeMonthChatPlanEntry(month, scObj, effFolders);
          state.planItems.set(entry.key, entry);
          clearExclusionsForPayload(entry.payload);
          const delSet = getMonthSubMarkedDeleteSet(month);
          if (subs.length > 0 && subs.every((s) => delSet.has(`${s.kind}:${s.id}`))) {
            clearMonthDeletePlans(month);
            const wholeEntry = makeMonthPlanEntry(month, mObj, effFolders);
            state.planItems.set(wholeEntry.key, wholeEntry);
            clearExclusionsForPayload(wholeEntry.payload);
          }
          state.gallery.folders = new Set(effFolders);
          syncGalleryFolderCheckboxes();
          pruneRedundantManualPicks();
        } else {
          removeSubchatDeletePlan(month, scObj.kind, scObj.id);
        }
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        renderMonthsTree();
      });
    });
    listEl.scrollTop = prevScrollTop;
    if (anchorKey) {
      const newAnchorEl = listEl.querySelector(`.chat-row[data-key="${CSS.escape(anchorKey)}"]`);
      if (newAnchorEl) {
        const newOffsetTop = newAnchorEl.getBoundingClientRect().top - listEl.getBoundingClientRect().top;
        const delta = newOffsetTop - anchorOffsetTop;
        if (Math.abs(delta) > 0.5) {
          listEl.scrollTop = Math.max(0, prevScrollTop + delta);
        }
      }
    }
  }

  function isLegacyBucketMarkedDelete(bucket) {
    for (const entry of state.planItems.values()) {
      const p = entry.payload;
      if (p?.type === "legacy_unmatched" && (p.bucket === "all" || p.bucket === bucket) && (!p.months || p.months.length === 0)) {
        return true;
      }
    }
    return false;
  }

  function clearLegacyBucketDeletePlans(bucket) {
    for (const [k, entry] of Array.from(state.planItems.entries())) {
      const p = entry.payload;
      if (p?.type === "legacy_unmatched" && (bucket === "all" || p.bucket === bucket)) {
        state.planItems.delete(k);
      }
    }
    pruneOrphanExclusions();
  }

  function makeLegacyBucketPlanEntry(bucket, label, estBytes) {
    return {
      key: `legacy_unmatched|${bucket}|ALL|${ALL_FOLDERS.slice().sort().join(",")}|all`,
      tag: "旧",
      tagCls: "legacy_unmatched",
      title: bucket === "all" ? "全部老 QQ 未对齐媒体" : `老 QQ 未对齐 · ${label}`,
      scope: `全部月份 · 全部类型 · 原图+缩略图`,
      estBytes: estBytes || 0,
      payload: {
        type: "legacy_unmatched",
        bucket,
        months: [],
        folders: ALL_FOLDERS.slice(),
        variant: "all",
      },
    };
  }

  function renderLegacySidebar() {
    const listEl = document.getElementById("sidebarList");
    const ov = state.overview || {};
    const chatReady = Boolean(ov.chat_ready);
    const totalBytes = ov.legacy_unmatched_bytes || 0;
    const totalFiles = ov.legacy_unmatched_files || 0;
    const matchedBytes = ov.legacy_matched_bytes || 0;
    const matchedFiles = ov.legacy_matched_files || 0;
    const buckets = ov.legacy_buckets || [];
    const activeBucket = state.activeView?.kind === "legacy_unmatched" ? (state.activeView.id || "all") : "";

    const bannerText = chatReady
      ? `此处仅展示老 QQ 9.x（Image / Video / Audio）中<strong>未能命中现存 QQNT 聊天记录</strong>的历史文件，与新 QQ「孤儿」分开统计。<br/>已成功对齐的 <strong>${fmtBytes(matchedBytes)}</strong>（${matchedFiles.toLocaleString()} 项）已自动归入「群聊 / 好友」并标注 <code>QQ9</code>。`
      : `当前尚未解锁 QQNT 数据库快照，暂展示全部老 QQ 9.x 媒体（<strong>${fmtBytes(totalBytes)}</strong>）。解锁快照后会自动把能命中的历史图/视频归入「群聊 / 好友」。`;

    const bucketIcons = {
      all: ["旧", "var(--c-legacy)"],
      group2: ["群", "#7c3aed"],
      c2c: ["友", "#9333ea"],
      video: ["视", "#d97706"],
      audio: ["音", "#e11d48"],
      image_other: ["图", "#6366f1"],
    };

    const rows = [
      {
        bucket: "all",
        label: chatReady ? "全部老 QQ 未对齐媒体" : "全部老 QQ 9.x 媒体",
        sub: "包含下方所有分类（仅清理媒体，不触碰 Msg3.0.db）",
        bytes: totalBytes,
        files: totalFiles,
      },
      ...buckets.map((b) => ({
        bucket: b.bucket,
        label: b.label,
        sub: b.bucket === "group2"
          ? "旧版群聊图片与 _tmb 缩略图"
          : b.bucket === "c2c"
            ? "旧版好友私聊图片缓存"
            : b.bucket === "video"
              ? "旧版短视频与封面图"
              : b.bucket === "audio"
                ? "旧版 SILK v3 语音（可直接试听）"
                : "旧版 Image 目录下的其他图片",
        bytes: b.bytes,
        files: b.files,
      })),
    ];

    listEl.innerHTML = `<div class="legacy-info-banner">${bannerText}</div>` + rows.map((r) => {
      const [ico, bg] = bucketIcons[r.bucket] || ["旧", "var(--c-legacy)"];
      const isAct = activeBucket === r.bucket;
      const isDel = isLegacyBucketMarkedDelete(r.bucket);
      return `
        <div class="chat-row legacy-bucket-row ${isAct ? "active" : ""} ${isDel ? "is-del" : ""}" data-bucket="${escapeHtml(r.bucket)}">
          <div class="avatar" style="background:${bg}">${ico}</div>
          <div class="chat-main">
            <div class="chat-name">${escapeHtml(r.label)}</div>
            <div class="chat-meta">${escapeHtml(r.sub)}</div>
          </div>
          <div class="chat-size">
            <span class="chat-size-main">${fmtBytes(r.bytes)}</span>
            <span class="chat-size-sub">${r.files.toLocaleString()} 项</span>
          </div>
          <label class="month-del-slot ${isDel ? "is-checked" : ""}" title="红框：标记/取消该分类加入清理计划">
            <input type="checkbox" class="del-check legacy-del-check" data-bucket="${escapeHtml(r.bucket)}" ${isDel ? "checked" : ""} />
          </label>
        </div>`;
    }).join("");

    listEl.querySelectorAll(".legacy-bucket-row").forEach((row) => {
      const bucket = row.dataset.bucket;
      const rObj = rows.find((x) => x.bucket === bucket);
      if (!rObj) return;
      row.addEventListener("click", (e) => {
        if (e.target.closest(".month-del-slot")) return;
        selectView({
          kind: "legacy_unmatched",
          id: bucket,
          bucketObj: rObj,
          title: rObj.label,
          sub: `共 ${rObj.files.toLocaleString()} 个文件（${fmtBytes(rObj.bytes)}）· ${chatReady ? "未能匹配到现存 nt_msg.db 聊天记录的老 QQ 9.x 历史媒体" : "老 QQ 9.x 历史媒体（未解锁数据库对齐）"}`,
        });
        renderLegacySidebar();
      });

      const delSlot = row.querySelector(".month-del-slot");
      const delCb = row.querySelector(".legacy-del-check");
      delSlot.addEventListener("click", (e) => e.stopPropagation());
      delCb.addEventListener("change", () => {
        if (bucket === "all") {
          clearLegacyBucketDeletePlans("all");
          if (delCb.checked) {
            const entry = makeLegacyBucketPlanEntry("all", rObj.label, rObj.bytes);
            state.planItems.set(entry.key, entry);
            clearExclusionsForPayload(entry.payload);
            pruneRedundantManualPicks();
          }
        } else {
          if (isLegacyBucketMarkedDelete("all")) {
            clearLegacyBucketDeletePlans("all");
            buckets.forEach((b) => {
              if (b.bucket !== bucket) {
                const entry = makeLegacyBucketPlanEntry(b.bucket, b.label, b.bytes);
                state.planItems.set(entry.key, entry);
              }
            });
          } else if (delCb.checked) {
            const entry = makeLegacyBucketPlanEntry(bucket, rObj.label, rObj.bytes);
            state.planItems.set(entry.key, entry);
            clearExclusionsForPayload(entry.payload);
            if (buckets.length > 0 && buckets.every((b) => isLegacyBucketMarkedDelete(b.bucket))) {
              clearLegacyBucketDeletePlans("all");
              const allEntry = makeLegacyBucketPlanEntry("all", rows[0].label, totalBytes);
              state.planItems.set(allEntry.key, allEntry);
              clearExclusionsForPayload(allEntry.payload);
            }
            pruneRedundantManualPicks();
          } else {
            clearLegacyBucketDeletePlans(bucket);
          }
        }
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        renderLegacySidebar();
      });
    });
  }

  async function loadSidebar() {
    const listEl = document.getElementById("sidebarList");
    const controls = document.getElementById("sidebarControls");
    const tab = state.tab;
    const chatReady = Boolean(state.overview?.chat_ready);
    updateSidebarLegend();

    if (tab === "legacy") {
      controls.classList.add("hidden");
      renderLegacySidebar();
      if (!state.activeView || state.activeView.kind !== "legacy_unmatched") {
        const ov = state.overview || {};
        selectView({
          kind: "legacy_unmatched",
          id: "all",
          title: chatReady ? "全部老 QQ 未对齐媒体" : "全部老 QQ 9.x 媒体",
          sub: `共 ${(ov.legacy_unmatched_files || 0).toLocaleString()} 个文件（${fmtBytes(ov.legacy_unmatched_bytes || 0)}）· 与新 QQ 孤儿分开管理，仅清理媒体缓存`,
        });
        renderLegacySidebar();
      }
      return;
    }

    if (tab === "months") {
      controls.classList.remove("hidden");
      document.querySelector(".search-wrap").classList.add("hidden");
      document.querySelector(".control-row").classList.remove("hidden");
      document.getElementById("chatSortSelect").classList.add("hidden");
      await renderMonthsTree();
      if (!state.activeView || (state.activeView.kind !== "disk" && state.activeView.kind !== "multi_months")) {
        const first = (state.overview?.months || [])[0];
        if (first) applyMonthsMultiView(first);
      }
      updateSelectionDock();
      return;
    }

    if (!chatReady) {
      controls.classList.add("hidden");
      listEl.innerHTML = `
        <div class="unlock-panel">
          <h4>按群 / 好友对齐尚未解锁</h4>
          <p>当前尚未在 <code>${escapeHtml(state.workPath || "工作目录")}</code> 生成解密快照。输入 16 位本地数据库密钥后，即可查看每个群聊和好友的图片/视频空间排行，并勾选定向清理（自动保护共用文件）。</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-primary" id="inlineUnlockBtn">输入密钥解锁</button>
            <button class="btn btn-subtle" id="inlineBrowseMonthBtn">先按月份看图</button>
          </div>
        </div>`;
      document.getElementById("inlineUnlockBtn").onclick = () => openModal("analyzeModal");
      document.getElementById("inlineBrowseMonthBtn").onclick = () => switchTab("months");
      return;
    }

    if (tab === "orphans") {
      controls.classList.add("hidden");
      const ob = state.overview?.orphan_bytes || 0;
      const oc = state.overview?.orphan_files || 0;
      listEl.innerHTML = `
        <div class="chat-row no-check active" id="orphanRow">
          <div class="avatar" style="background:var(--c-orphan)">孤</div>
          <div class="chat-main">
            <div class="chat-name">未被任何消息引用的孤儿媒体</div>
            <div class="chat-meta">通常来自已退群或已清空记录的会话</div>
          </div>
          <div class="chat-size">
            <span class="chat-size-main">${fmtBytes(ob)}</span>
            <span class="chat-size-sub">${oc.toLocaleString()} 项</span>
          </div>
        </div>`;
      selectView({
        kind: "orphan",
        id: "all",
        title: "孤儿未引用媒体",
        sub: `共 ${oc.toLocaleString()} 个文件（${fmtBytes(ob)}），未被 nt_msg.db 现存消息引用`,
      });
      return;
    }

    // groups or friends
    controls.classList.remove("hidden");
    document.querySelector(".search-wrap").classList.remove("hidden");
    document.querySelector(".control-row").classList.remove("hidden");
    document.getElementById("chatSortSelect").classList.remove("hidden");
    const q = document.getElementById("chatSearchInput").value.trim();
    const sort = document.getElementById("chatSortSelect").value;
    const folders = getSidebarFolders();
    const params = new URLSearchParams({
      mode: tab,
      q,
      sort,
      folders: (folders.length ? folders : ALL_FOLDERS).join(","),
    });

    listEl.innerHTML = `<div class="empty-hint">加载会话排行...</div>`;
    try {
      const data = await apiGet(`/api/chats?${params}`);
      state.chats = data.chats || [];
      renderChatList();
      const expectedKind = tab === "groups" ? "group" : "friend";
      const validForTab = state.activeView && (
        state.activeView.kind === expectedKind
        || (state.activeView.kind === "multi_chats" && (
          (state.activeView.wholeChats || []).some((k) => k.startsWith(`${expectedKind}:`))
          || (state.activeView.chatMonths || []).some((k) => k.startsWith(`${expectedKind}:`))
        ))
      );
      if (state.chats.length > 0 && !validForTab) {
        const preferred = state.chats.find((c) => state.viewedChats.has(`${c.kind}:${c.id}`) || state.selectedChats.has(`${c.kind}:${c.id}`)) || state.chats[0];
        applyChatsMultiView(preferred);
      }
    } catch (err) {
      listEl.innerHTML = `<div class="empty-hint">加载失败：${escapeHtml(err.message)}</div>`;
    }
  }

  /* ==================== Expandable Chat -> Months Tree (Groups / Friends) ==================== */
  async function loadChatSubMonths(chat) {
    const folders = getSidebarFolders();
    const fKey = (folders.length ? folders : ALL_FOLDERS).join(",");
    const chatKey = `${chat.kind}:${chat.id}`;
    const cacheKey = `${chatKey}::${fKey}`;
    if (state.chatMonthsCache.has(cacheKey)) return state.chatMonthsCache.get(cacheKey);
    const data = await apiGet(`/api/chat-months?kind=${encodeURIComponent(chat.kind)}&id=${encodeURIComponent(chat.id)}&folders=${encodeURIComponent(fKey)}`);
    const rows = data.months || [];
    state.chatMonthsCache.set(cacheKey, rows);
    return rows;
  }

  function isChatWholeMarkedDelete(kind, id) {
    for (const entry of state.planItems.values()) {
      const p = entry.payload;
      if (p?.type === "chat" && p.kind === kind && p.id === id && (!p.months || p.months.length === 0)) {
        return true;
      }
    }
    return false;
  }

  function getChatMarkedDeleteMonths(kind, id) {
    const out = new Set();
    for (const entry of state.planItems.values()) {
      const p = entry.payload;
      if (p?.type === "chat" && p.kind === kind && p.id === id && p.months?.length) {
        p.months.forEach((m) => out.add(m));
      } else if (p?.type === "month_chat" && p.kind === kind && p.id === id && p.month) {
        out.add(p.month);
      }
    }
    return out;
  }

  function isChatForceShared(kind, id) {
    for (const entry of state.planItems.values()) {
      const p = entry.payload;
      if ((p?.type === "chat" || p?.type === "month_chat") && p.kind === kind && p.id === id && Boolean(p.include_shared)) {
        return true;
      }
    }
    return false;
  }

  function toggleChatProtected(chat, wantProtect) {
    if (!chat) return;
    const key = `${chat.kind}:${chat.id}`;
    if (wantProtect) {
      state.protectedChats.set(key, { kind: chat.kind, id: chat.id, name: chat.name || chat.id });
      // Mutual exclusion: remove any delete plan targeting this protected chat
      clearChatDeletePlans(chat.kind, chat.id);
      for (const [rel, item] of Array.from(state.pickedFiles.entries())) {
        const srcs = Array.isArray(item.sources) ? item.sources : [];
        if (item._originChatKey === key || srcs.some((s) => `${s.kind}:${s.id}` === key)) {
          state.pickedFiles.delete(rel);
        }
      }
      syncManualPlanEntry();
      showToast(`🛡 已锁定「${chat.name || chat.id}」完整保护：与其共用的文件将自动跳过不删`);
    } else {
      state.protectedChats.delete(key);
      showToast(`已解除「${chat.name || chat.id}」的完整性保护`);
    }
    syncVisibleCardSelections();
    updateSelectionDock();
    renderInspectorActions();
    if (state.tab === "groups" || state.tab === "friends") renderChatList();
    else if (state.tab === "months") renderMonthsTree();
  }

  function clearChatDeletePlans(kind, id) {
    const syncKey = `${kind}:${id}`;
    for (const [k, entry] of Array.from(state.planItems.entries())) {
      const p = entry.payload;
      if ((p?.type === "chat" || p?.type === "month_chat") && p.kind === kind && p.id === id) {
        state.planItems.delete(k);
      }
    }
    state.selectedChats.delete(syncKey);
    pruneOrphanExclusions();
  }

  function setChatDeleteScope(chat, monthsArr, folders, includeShared = undefined) {
    const syncKey = `${chat.kind}:${chat.id}`;
    const effGold = includeShared === undefined ? isChatForceShared(chat.kind, chat.id) : Boolean(includeShared);
    clearChatDeletePlans(chat.kind, chat.id);
    if (monthsArr === null) {
      state.selectedChats.set(syncKey, chat);
      addChatToPlan(chat, [], folders, "all", effGold);
      clearExclusionsForPayload({ type: "chat", kind: chat.kind, id: chat.id, months: [], folders, variant: "all", include_shared: effGold });
    } else if (monthsArr.length > 0) {
      state.selectedChats.set(syncKey, chat);
      addChatToPlan(chat, monthsArr, folders, "all", effGold);
      clearExclusionsForPayload({ type: "chat", kind: chat.kind, id: chat.id, months: monthsArr, folders, variant: "all", include_shared: effGold });
    }
  }

  function setChatIncludeShared(chat, wantGold, effFolders) {
    const syncKey = `${chat.kind}:${chat.id}`;
    const existingEntries = [];
    for (const entry of state.planItems.values()) {
      const p = entry.payload;
      if ((p?.type === "chat" || p?.type === "month_chat") && p.kind === chat.kind && p.id === chat.id) {
        existingEntries.push(entry);
      }
    }
    if (existingEntries.length > 0) {
      existingEntries.forEach((entry) => {
        entry.payload.include_shared = Boolean(wantGold);
        if (entry.payload.type === "chat" && (!entry.payload.months || entry.payload.months.length === 0)) {
          entry.estBytes = wantGold ? (chat.bytes || 0) : (chat.unique_bytes || 0);
        }
        if (wantGold) clearExclusionsForPayload(entry.payload);
      });
      if (wantGold) pruneRedundantManualPicks();
    } else if (wantGold) {
      state.gallery.folders = new Set(effFolders);
      syncGalleryFolderCheckboxes();
      setChatDeleteScope(chat, null, effFolders, true);
      pruneRedundantManualPicks();
      if (state.activeView?.kind === chat.kind && state.activeView?.id === chat.id) {
        loadGallery(false);
      } else {
        openChatView(chat);
      }
    }
    syncVisibleCardSelections();
    updateSelectionDock();
    renderInspectorActions();
    if (state.tab === "groups" || state.tab === "friends") renderChatList();
    else if (state.tab === "months") renderMonthsTree();
  }

  function applyChatsMultiView(fallbackChat) {
    const expectedKind = state.tab === "friends" ? "friend" : "group";
    const wholeChats = Array.from(state.viewedChats.entries()).filter(([k]) => k.startsWith(`${expectedKind}:`));
    const subMonths = Array.from(state.viewedChatMonths.entries()).filter(([k]) => k.startsWith(`${expectedKind}:`));

    if (wholeChats.length > 0 || subMonths.length > 0) {
      const titleParts = [];
      if (wholeChats.length) titleParts.push(`${wholeChats.length} 个完整${expectedKind === "group" ? "群聊" : "好友"}`);
      if (subMonths.length) titleParts.push(`${subMonths.length} 个会话内月份`);
      const detailLabels = [
        ...wholeChats.slice(0, 3).map(([, c]) => c.name),
        ...subMonths.slice(0, 3).map(([, s]) => `${s.chat.name} ${s.month}`),
      ];
      selectView({
        kind: "multi_chats",
        id: "multi_chats",
        wholeChats: wholeChats.map(([k]) => k),
        chatMonths: subMonths.map(([k]) => k),
        title: `多选联合展示（${titleParts.join(" + ")}）`,
        sub: detailLabels.join("、") + (wholeChats.length + subMonths.length > detailLabels.length ? " 等" : ""),
      });
      return;
    }

    if (fallbackChat) {
      openChatView(fallbackChat);
    }
  }

  function openChatView(chat) {
    if (!chat) return;
    selectView({
      kind: chat.kind,
      id: chat.id,
      chat,
      title: chat.name,
      sub: `${chat.kind === "group" ? "群号" : "账号"} ${chat.qq_number || chat.id} · 总计 ${fmtBytes(chat.bytes)} · 独享可释放 ${fmtBytes(chat.unique_bytes)} · 共用受保护 MD5 ${chat.shared_md5s} 个`,
    });
    const activeKey = `${chat.kind}:${chat.id}`;
    document.querySelectorAll("#sidebarList .chat-row").forEach((r) => {
      r.classList.toggle("active", r.dataset.key === activeKey);
    });
  }

  function renderChatList() {
    const listEl = document.getElementById("sidebarList");
    const prevScrollTop = listEl.scrollTop;
    if (!state.chats.length) {
      listEl.innerHTML = `<div class="empty-hint">没有匹配的会话记录。</div>`;
      return;
    }
    let anchorKey = "";
    let anchorOffsetTop = 0;
    const listRect = listEl.getBoundingClientRect();
    const isInViewport = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.bottom > listRect.top + 4 && r.top < listRect.bottom - 4;
    };
    const preferredKeys = [];
    if (lastSidebarAnchorKey) preferredKeys.push(lastSidebarAnchorKey);
    if (state.activeView && (state.activeView.kind === "group" || state.activeView.kind === "friend")) {
      preferredKeys.push(`${state.activeView.kind}:${state.activeView.id}`);
    }
    let anchorEl = null;
    for (const k of preferredKeys) {
      const cand = listEl.querySelector(`.chat-row[data-key="${CSS.escape(k)}"]`);
      if (isInViewport(cand)) {
        anchorEl = cand;
        break;
      }
    }
    if (!anchorEl) {
      for (const r of listEl.querySelectorAll(".chat-row[data-key]")) {
        if (isInViewport(r)) {
          anchorEl = r;
          break;
        }
      }
    }
    if (anchorEl) {
      anchorKey = anchorEl.dataset.key || "";
      anchorOffsetTop = anchorEl.getBoundingClientRect().top - listRect.top;
    }
    const maxBytes = Math.max(1, ...state.chats.map((c) => c.bytes));
    const folders = getSidebarFolders();
    const effFolders = folders.length ? folders : ALL_FOLDERS.slice();
    const fKey = effFolders.join(",");

    listEl.innerHTML = state.chats.map((c) => {
      const key = `${c.kind}:${c.id}`;
      const viewWhole = state.viewedChats.has(key);
      const viewSubCount = Array.from(state.viewedChatMonths.keys()).filter((k) => k.startsWith(`${key}|`)).length;
      const delWhole = isChatWholeMarkedDelete(c.kind, c.id);
      const delMonthsSet = getChatMarkedDeleteMonths(c.kind, c.id);
      const delSubCount = delMonthsSet.size;
      const isDelAny = delWhole || delSubCount > 0;
      const isGold = isChatForceShared(c.kind, c.id);
      const isShielded = state.protectedChats.has(key);
      const imp = state.planImpact?.by_chat?.[key] || null;
      const shImp = state.planImpact?.shielded_by_chat?.[key] || null;
      const active = (state.activeView?.kind === c.kind && state.activeView?.id === c.id)
        || (state.activeView?.kind === "multi_chats" && (viewWhole || viewSubCount > 0));
      const expanded = state.expandedChats.has(key);
      const cachedMonths = expanded ? state.chatMonthsCache.get(`${key}::${fKey}`) : null;

      const sharedTotal = Math.max(0, (c.bytes || 0) - (c.unique_bytes || 0));
      const uniqDel = isShielded ? 0 : (imp ? Math.min(c.unique_bytes || 0, imp.unique_del_bytes || 0) : (delWhole ? (c.unique_bytes || 0) : 0));
      const uniqKeep = Math.max(0, (c.unique_bytes || 0) - uniqDel);
      const sharedDel = isShielded ? 0 : (imp ? Math.min(sharedTotal, imp.shared_del_bytes || 0) : (delWhole && isGold ? sharedTotal : 0));
      const sharedKeep = Math.max(0, sharedTotal - sharedDel);
      const hasSpillover = !isShielded && !isGold && sharedDel > 0;

      const uniqDelPct = (uniqDel / maxBytes * 100).toFixed(2);
      const uniqKeepPct = (uniqKeep / maxBytes * 100).toFixed(2);
      const sharedDelPct = (sharedDel / maxBytes * 100).toFixed(2);
      const sharedKeepPct = (sharedKeep / maxBytes * 100).toFixed(2);

      const barSegs = [
        uniqDel > 0 ? `<div class="chat-bar-uniq-del" style="width:${uniqDelPct}%"></div>` : "",
        uniqKeep > 0 ? `<div class="chat-bar-uniq" style="width:${uniqKeepPct}%"></div>` : "",
        sharedDel > 0 ? `<div class="chat-bar-shared-del" style="width:${sharedDelPct}%"></div>` : "",
        sharedKeep > 0 ? `<div class="chat-bar-shared" style="width:${sharedKeepPct}%"></div>` : "",
      ].join("");

      const barTitleParts = [
        isShielded ? "🛡 已保护完整：本会话所有文件（含共用）均跳过不删" : "",
        uniqDel > 0 ? `红色：待删独享 ${fmtBytes(uniqDel)}` : "",
        uniqKeep > 0 ? `蓝色：保留独享 ${fmtBytes(uniqKeep)}` : "",
        sharedDel > 0 ? `金色：待删跨会话共用 ${fmtBytes(sharedDel)}${hasSpillover ? "（由其他会话连带影响）" : ""}` : "",
        sharedKeep > 0 ? `灰色：受保护共用 ${fmtBytes(sharedKeep)}` : "",
      ].filter(Boolean);
      const barTitle = barTitleParts.join(" · ") || "深色为该会话独享，浅色为与其他会话共用";

      let impactTagHtml = "";
      if (isShielded) {
        impactTagHtml = "";
      } else if (isGold && (uniqDel + sharedDel) > 0) {
        impactTagHtml = `<div class="chat-impact-line"><span class="chat-impact-tag is-gold" title="金色强制清理：包含独享与跨会话共用">✦ 含共用将删 ${fmtBytes(uniqDel + sharedDel)}</span></div>`;
      } else if (isDelAny && uniqDel > 0 && sharedDel > 0) {
        impactTagHtml = `<div class="chat-impact-line"><span class="chat-impact-tag is-red">删独享 ${fmtBytes(uniqDel)}</span><span class="chat-impact-tag is-gold" title="同时受跨会话共用清理连带影响">✦ 连带 ${fmtBytes(sharedDel)}</span></div>`;
      } else if (hasSpillover) {
        impactTagHtml = `<div class="chat-impact-line"><span class="chat-impact-tag is-gold" title="其他会话勾选了跨会话共用或单选了共用文件，本会话中对应共用内容也将一并被删">✦ 跨会话连带删 ${fmtBytes(sharedDel)}</span></div>`;
      } else if (isDelAny && uniqDel > 0) {
        impactTagHtml = `<div class="chat-impact-line"><span class="chat-impact-tag is-red" title="安全红框：仅删独享部分，跨会话共用自动受保护">删独享 ${fmtBytes(uniqDel)}</span></div>`;
      }

      const shieldSavedBytes = isShielded && shImp && shImp.bytes > 0 ? shImp.bytes : 0;
      const shieldBtnCls = [
        "chat-shield-btn",
        isShielded ? "is-active" : "",
        isShielded && shieldSavedBytes <= 0 ? "is-icon-only" : "",
      ].filter(Boolean).join(" ");
      const shieldTitle = isShielded
        ? `已开启「保护此会话完整」：本会话所有独享与跨会话共用内容均不会被删除${shieldSavedBytes > 0 ? `（当前已避开交集 ${fmtBytes(shieldSavedBytes)}）` : ""} · 单击解除保护`
        : "保护此会话完整：单击锁定后，即使其他会话勾选了金色「含跨会话共用」或整月清理，与本会话共用的文件也会自动跳过不删";
      const shieldBtnHtml = `<button class="${shieldBtnCls}" data-shield-key="${escapeHtml(key)}" type="button" title="${escapeHtml(shieldTitle)}" aria-pressed="${isShielded ? "true" : "false"}">${isShielded ? SHIELD_SOLID_SVG : SHIELD_OUTLINE_SVG}${shieldSavedBytes > 0 ? `<span>保护 ${fmtBytes(shieldSavedBytes)}</span>` : ""}</button>`;

      const hasShared = (c.shared_md5s || 0) > 0 || sharedTotal > 0;
      const initial = (Array.from((c.name || "?").trim())[0] || "?").toUpperCase();

      let subHtml = "";
      if (expanded) {
        if (!cachedMonths) {
          subHtml = `<div class="month-sublist"><div class="subchat-hint">正在统计该会话各月占比...</div></div>`;
        } else if (!cachedMonths.length) {
          subHtml = `<div class="month-sublist"><div class="subchat-hint">该会话在所选目录下无媒体记录</div></div>`;
        } else {
          const viewInChat = viewWhole ? cachedMonths.length : viewSubCount;
          const delInChat = delWhole ? cachedMonths.length : cachedMonths.filter((m) => delMonthsSet.has(m.month)).length;
          const barHtml = cachedMonths.length > 1
            ? `<div class="month-sublist-bar">
                <span class="month-sublist-actions">
                  <span>看 ${viewInChat}/${cachedMonths.length}</span>
                  <button class="btn-text chatmonth-view-invert-btn" data-key="${escapeHtml(key)}" type="button">反选</button>
                </span>
                <span class="month-sublist-actions">
                  <span style="color:${isGold ? "var(--gold)" : "var(--danger)"}">删 ${delInChat}/${cachedMonths.length}</span>
                  <button class="btn-text btn-text-danger chatmonth-del-invert-btn" data-key="${escapeHtml(key)}" type="button">反选</button>
                </span>
              </div>`
            : "";
          subHtml = `<div class="month-sublist">${barHtml}` + cachedMonths.map((cm) => {
            const subKey = `${key}|${cm.month}`;
            const cmView = viewWhole || state.viewedChatMonths.has(subKey);
            const cmDel = delWhole || delMonthsSet.has(cm.month);
            const cmGold = cmDel && isGold;
            const cmActive = state.activeView?.kind === "multi_chats"
              && state.activeView.chatMonths?.length === 1
              && state.activeView.chatMonths[0] === subKey
              && !state.activeView.wholeChats?.length;
            return `
              <div class="subchat-row ${cmActive ? "active" : ""} ${cmGold ? "is-gold" : (cmDel ? "is-del" : "")}" data-subkey="${escapeHtml(subKey)}" data-chatkey="${escapeHtml(key)}" data-month="${escapeHtml(cm.month)}">
                <input type="checkbox" class="chat-check chatmonth-view-check" data-subkey="${escapeHtml(subKey)}" title="蓝框：筛选查看该月" ${cmView ? "checked" : ""} />
                <span class="subchat-tag group">月</span>
                <span class="subchat-name" title="${escapeHtml(cm.month)} · ${cm.files} 项">${escapeHtml(cm.month)} <small style="color:var(--text-3);font-weight:400">· ${cm.files.toLocaleString()} 项</small></span>
                <span class="subchat-size">${fmtBytes(cm.bytes)}</span>
                <label class="month-del-slot ${cmGold ? "is-gold" : (cmDel ? "is-checked" : "")}" title="${cmGold ? "金色：该月含跨会话共用待清理" : "红框：标记/取消删除该会话此月份"}">
                  <input type="checkbox" class="del-check chatmonth-del-check" data-subkey="${escapeHtml(subKey)}" ${cmDel ? "checked" : ""} />
                </label>
              </div>`;
          }).join("") + `</div>`;
        }
      }

      const rowCls = [
        "chat-row",
        "month-row-grid",
        active ? "active" : "",
        isShielded ? "is-shielded" : (isGold ? "is-gold" : (isDelAny ? "is-del" : "")),
        hasSpillover ? "is-gold-spillover" : "",
      ].filter(Boolean).join(" ");

      return `
        <div class="month-group-wrap">
          <div class="${rowCls}" data-key="${escapeHtml(key)}">
            <button class="month-expand-btn ${expanded ? "expanded" : ""}" data-expand-chat="${escapeHtml(key)}" title="展开该会话各月占比" type="button">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><path d="m9 18 6-6-6-6"/></svg>
            </button>
            <input type="checkbox" class="chat-check chat-view-check" data-key="${escapeHtml(key)}" title="蓝框：筛选查看该会话" ${viewWhole ? "checked" : ""} />
            <div class="avatar" style="width:28px;height:28px;font-size:11.5px;background:${hashColor(c.id)}">${escapeHtml(initial)}</div>
            <div class="chat-main">
              <div class="chat-name-row">
                <div class="chat-name" title="${escapeHtml(c.name)}">${escapeHtml(c.name)}</div>
                ${shieldBtnHtml}
              </div>
              <div class="chat-meta">${escapeHtml(c.qq_number || c.id)} · 独享 ${fmtBytes(c.unique_bytes)}</div>
              <div class="chat-bar-wrap" title="${escapeHtml(barTitle)}">${barSegs}</div>
              ${impactTagHtml}
            </div>
            <div class="chat-size">
              <span class="chat-size-main">${fmtBytes(c.bytes)}</span>
              <span class="chat-size-sub">${c.files.toLocaleString()} 项</span>
            </div>
            <label class="month-del-slot ${isGold ? "is-gold" : (isDelAny ? "is-checked" : "")}" title="${isGold ? "金色模式（含跨会话共用）· 再点取消清理" : (isDelAny && hasShared ? "红框模式（仅删独享）· 再点升级为金色（含跨会话共用）" : "点 1 下红框仅删独享，再点升级金色含跨会话共用")}">
              <input type="checkbox" class="del-check chat-del-check" data-key="${escapeHtml(key)}" ${delWhole ? "checked" : ""} />
            </label>
          </div>
          ${subHtml}
        </div>`;
    }).join("");

    // Tri-state indeterminate on partially selected blue (view) and red (delete) parent checkboxes
    listEl.querySelectorAll(".chat-view-check").forEach((cb) => {
      const key = cb.dataset.key;
      const isWhole = state.viewedChats.has(key);
      const hasSub = Array.from(state.viewedChatMonths.keys()).some((k) => k.startsWith(`${key}|`));
      cb.indeterminate = !isWhole && hasSub;
    });
    listEl.querySelectorAll(".chat-del-check").forEach((cb) => {
      const key = cb.dataset.key;
      const [ck, cid] = key.split(":");
      const isWholeDel = isChatWholeMarkedDelete(ck, cid);
      const hasSubDel = getChatMarkedDeleteMonths(ck, cid).size > 0;
      cb.indeterminate = !isWholeDel && hasSubDel;
    });

    // Bind expand buttons
    listEl.querySelectorAll(".month-expand-btn[data-expand-chat]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const key = btn.dataset.expandChat;
        const chat = state.chats.find((c) => `${c.kind}:${c.id}` === key);
        if (!chat) return;
        if (state.expandedChats.has(key)) {
          state.expandedChats.delete(key);
          renderChatList();
        } else {
          state.expandedChats.add(key);
          renderChatList();
          try {
            await loadChatSubMonths(chat);
            renderChatList();
          } catch (err) {
            showToast(`展开失败：${err.message}`);
          }
        }
      });
    });

    // Bind per-chat VIEW invert button (blue)
    listEl.querySelectorAll(".chatmonth-view-invert-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const key = btn.dataset.key;
        const chat = state.chats.find((c) => `${c.kind}:${c.id}` === key);
        const monthsList = state.chatMonthsCache.get(`${key}::${fKey}`) || [];
        if (!chat || !monthsList.length) return;
        const wasWhole = state.viewedChats.has(key);
        const curSet = new Set();
        if (wasWhole) monthsList.forEach((m) => curSet.add(`${key}|${m.month}`));
        else {
          for (const k of state.viewedChatMonths.keys()) {
            if (k.startsWith(`${key}|`)) curSet.add(k);
          }
        }
        state.viewedChats.delete(key);
        for (const k of Array.from(state.viewedChatMonths.keys())) {
          if (k.startsWith(`${key}|`)) state.viewedChatMonths.delete(k);
        }
        const nextMonths = monthsList.filter((m) => !curSet.has(`${key}|${m.month}`));
        if (nextMonths.length === monthsList.length) {
          state.viewedChats.set(key, chat);
        } else {
          nextMonths.forEach((m) => state.viewedChatMonths.set(`${key}|${m.month}`, { ...m, chat }));
        }
        applyChatsMultiView(chat);
        renderChatList();
      });
    });

    // Bind per-chat DELETE invert button (red)
    listEl.querySelectorAll(".chatmonth-del-invert-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const key = btn.dataset.key;
        const chat = state.chats.find((c) => `${c.kind}:${c.id}` === key);
        const monthsList = state.chatMonthsCache.get(`${key}::${fKey}`) || [];
        if (!chat || !monthsList.length) return;
        const wasWholeDel = isChatWholeMarkedDelete(chat.kind, chat.id);
        const curDel = wasWholeDel ? new Set(monthsList.map((m) => m.month)) : getChatMarkedDeleteMonths(chat.kind, chat.id);
        const nextMonths = monthsList.map((m) => m.month).filter((ym) => !curDel.has(ym));
        if (nextMonths.length === monthsList.length) {
          setChatDeleteScope(chat, null, effFolders);
        } else {
          setChatDeleteScope(chat, nextMonths, effFolders);
        }
        pruneRedundantManualPicks();
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        renderChatList();
      });
    });

    // Bind 1st-level chat rows: click, blue view checkbox, 3-state delete checkbox (none -> red -> gold -> none)
    listEl.querySelectorAll(".chat-row[data-key]").forEach((row) => {
      const key = row.dataset.key;
      const chat = state.chats.find((c) => `${c.kind}:${c.id}` === key);
      if (!chat) return;
      row.addEventListener("click", (e) => {
        if (e.target.closest(".month-expand-btn") || e.target.closest(".month-del-slot") || e.target.closest(".chat-shield-btn") || e.target.classList.contains("chat-check")) return;
        lastSidebarAnchorKey = key;
        openChatView(chat);
        renderChatList();
      });

      const shieldBtn = row.querySelector(".chat-shield-btn");
      if (shieldBtn) {
        shieldBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          lastSidebarAnchorKey = key;
          toggleChatProtected(chat, !state.protectedChats.has(key));
        });
      }

      const viewCb = row.querySelector(".chat-view-check");
      viewCb.addEventListener("change", () => {
        lastSidebarAnchorKey = key;
        for (const k of Array.from(state.viewedChatMonths.keys())) {
          if (k.startsWith(`${key}|`)) state.viewedChatMonths.delete(k);
        }
        if (viewCb.checked) state.viewedChats.set(key, chat);
        else state.viewedChats.delete(key);
        applyChatsMultiView(chat);
        renderChatList();
      });

      const delSlot = row.querySelector(".month-del-slot");
      const delCb = row.querySelector(".chat-del-check");
      delSlot.addEventListener("click", (e) => e.stopPropagation());
      delCb.addEventListener("change", () => {
        lastSidebarAnchorKey = key;
        if (state.protectedChats.has(key)) {
          state.protectedChats.delete(key);
        }
        const wasWhole = isChatWholeMarkedDelete(chat.kind, chat.id);
        const wasSub = getChatMarkedDeleteMonths(chat.kind, chat.id).size > 0;
        const wasGold = isChatForceShared(chat.kind, chat.id);
        const hasShared = (chat.shared_md5s || 0) > 0 || ((chat.bytes || 0) > (chat.unique_bytes || 0));

        if (!wasWhole && !wasSub) {
          // Tier 0 -> Tier 1 (Safe Red: unique-only)
          state.gallery.folders = new Set(effFolders);
          syncGalleryFolderCheckboxes();
          setChatDeleteScope(chat, null, effFolders, false);
          pruneRedundantManualPicks();
          if (state.activeView?.kind === chat.kind && state.activeView?.id === chat.id) {
            loadGallery(false);
          } else {
            openChatView(chat);
          }
        } else if (!wasGold && hasShared) {
          // Tier 1 (Red) -> Tier 2 (24K Gold: include cross-chat shared!)
          delCb.checked = true;
          guardFirstGoldAction(() => {
            setChatIncludeShared(chat, true, effFolders);
            showToast(`✦ 已升级为金色清理：${chat.name} 含跨会话共用一并加入清单`);
          }, () => {
            renderChatList();
          });
          return;
        } else {
          // Tier 2 (Gold) or Red (no shared) -> Tier 0 (Off)
          clearChatDeletePlans(chat.kind, chat.id);
        }
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        renderChatList();
      });
    });

    // Bind 2nd-level chat-month rows: click, blue view checkbox, red delete checkbox
    listEl.querySelectorAll(".subchat-row[data-chatkey]").forEach((row) => {
      const subKey = row.dataset.subkey;
      const chatKey = row.dataset.chatkey;
      const ym = row.dataset.month;
      const chat = state.chats.find((c) => `${c.kind}:${c.id}` === chatKey);
      const monthsList = state.chatMonthsCache.get(`${chatKey}::${fKey}`) || [];
      const cmObj = monthsList.find((m) => m.month === ym);
      if (!chat || !cmObj) return;

      row.addEventListener("click", (e) => {
        if (e.target.closest(".month-del-slot") || e.target.classList.contains("chat-check")) return;
        selectView({
          kind: "multi_chats",
          id: subKey,
          wholeChats: [],
          chatMonths: [subKey],
          singleChatObj: chat,
          singleMonthObj: cmObj,
          title: `${chat.name} · ${ym}`,
          sub: `${chat.kind === "group" ? "群聊" : "好友"} · 该月占用 ${fmtBytes(cmObj.bytes)}（独享 ${fmtBytes(cmObj.unique_bytes)}）· ${cmObj.files.toLocaleString()} 项`,
        });
        renderChatList();
      });

      const viewCb = row.querySelector(".chatmonth-view-check");
      viewCb.addEventListener("change", () => {
        if (state.viewedChats.has(chatKey)) {
          state.viewedChats.delete(chatKey);
          monthsList.forEach((m) => {
            const k = `${chatKey}|${m.month}`;
            if (k !== subKey) state.viewedChatMonths.set(k, { ...m, chat });
          });
        } else if (viewCb.checked) {
          state.viewedChatMonths.set(subKey, { ...cmObj, chat });
          const allChecked = monthsList.length > 0 && monthsList.every((m) => state.viewedChatMonths.has(`${chatKey}|${m.month}`));
          if (allChecked) {
            monthsList.forEach((m) => state.viewedChatMonths.delete(`${chatKey}|${m.month}`));
            state.viewedChats.set(chatKey, chat);
          }
        } else {
          state.viewedChatMonths.delete(subKey);
        }
        applyChatsMultiView(chat);
        renderChatList();
      });

      const delSlot = row.querySelector(".month-del-slot");
      const delCb = row.querySelector(".chatmonth-del-check");
      delSlot.addEventListener("click", (e) => e.stopPropagation());
      delCb.addEventListener("change", () => {
        if (isChatWholeMarkedDelete(chat.kind, chat.id)) {
          // Parent chat was whole-selected for delete -> unchecking 1 month splits into all OTHER months
          const others = monthsList.map((m) => m.month).filter((x) => x !== ym);
          setChatDeleteScope(chat, others, effFolders);
        } else if (delCb.checked) {
          const cur = getChatMarkedDeleteMonths(chat.kind, chat.id);
          cur.add(ym);
          const nextArr = Array.from(cur);
          if (monthsList.length > 0 && monthsList.every((m) => cur.has(m.month))) {
            setChatDeleteScope(chat, null, effFolders);
          } else {
            setChatDeleteScope(chat, nextArr, effFolders);
          }
          state.gallery.folders = new Set(effFolders);
          syncGalleryFolderCheckboxes();
          pruneRedundantManualPicks();
        } else {
          const cur = getChatMarkedDeleteMonths(chat.kind, chat.id);
          cur.delete(ym);
          setChatDeleteScope(chat, Array.from(cur), effFolders);
        }
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        renderChatList();
      });
    });

    listEl.scrollTop = prevScrollTop;
    if (anchorKey) {
      const newAnchorEl = listEl.querySelector(`.chat-row[data-key="${CSS.escape(anchorKey)}"]`);
      if (newAnchorEl) {
        const newOffsetTop = newAnchorEl.getBoundingClientRect().top - listEl.getBoundingClientRect().top;
        const delta = newOffsetTop - anchorOffsetTop;
        if (Math.abs(delta) > 0.5) {
          listEl.scrollTop = Math.max(0, prevScrollTop + delta);
        }
      }
    }
  }

  function variantLabel(v) {
    return v === "ori" ? "仅原图" : v === "thumb" ? "仅缩略图" : "原图+缩略图";
  }

  function matchVariantClient(fileVariant, wanted) {
    if (wanted === "ori") return fileVariant === "ori";
    if (wanted === "thumb") return String(fileVariant || "").startsWith("thumb");
    return true;
  }

  function itemMatchesPlanPayload(item, p, useActiveViewFallback = true) {
    if (!item || !p || p.type === "files") return false;
    const itemMonth = item.month || "未分月";
    const folders = p.folders || ALL_FOLDERS;
    if (!folders.includes(item.folder)) return false;
    if (!matchVariantClient(item.variant, p.variant || "all")) return false;
    const v = useActiveViewFallback ? state.activeView : null;

    if (p.type === "month") {
      return itemMonth === p.month;
    }
    if (p.type === "orphans") {
      if (item.source === "qq9") return false;
      const months = p.months || [];
      if (months.length && !months.includes(itemMonth)) return false;
      return item.shared_count === 0 || v?.kind === "orphan" || item._originViewKind === "orphan";
    }
    if (p.type === "legacy_unmatched") {
      if (item.source !== "qq9") return false;
      const bucket = p.bucket || "all";
      if (bucket !== "all" && item.legacy_bucket !== bucket) return false;
      const months = p.months || [];
      if (months.length && !months.includes(itemMonth)) return false;
      return item.shared_count === 0 || v?.kind === "legacy_unmatched" || item._originViewKind === "legacy_unmatched";
    }
    if (p.type === "chat") {
      const months = p.months || [];
      if (months.length && !months.includes(itemMonth)) return false;
      const key = `${p.kind}:${p.id}`;
      const inView = v && v.kind === p.kind && v.id === p.id;
      const inOrigin = item._originChatKey === key;
      const inSrc = (item.sources || []).some((s) => s.kind === p.kind && s.id === p.id);
      return Boolean(inView || inOrigin || inSrc);
    }
    if (p.type === "month_chat") {
      if (itemMonth !== p.month) return false;
      if (p.kind === "orphan") {
        return item.shared_count === 0 && item.source !== "qq9";
      }
      if (p.kind === "legacy_unmatched") {
        return item.shared_count === 0 && item.source === "qq9";
      }
      const key = `${p.kind}:${p.id}`;
      const tok = `${p.month}|${key}`;
      const inView = v?.kind === "multi_months" && (v.monthChats || []).includes(tok);
      const inOrigin = item._originChatKey === key;
      const inSrc = (item.sources || []).some((s) => s.kind === p.kind && s.id === p.id);
      return Boolean(inView || inOrigin || inSrc);
    }
    return false;
  }

  function isItemCoveredByBulkPlan(item, useActiveViewFallback = true) {
    if (!item) return false;
    for (const entry of state.planItems.values()) {
      if (itemMatchesPlanPayload(item, entry.payload, useActiveViewFallback)) return true;
    }
    return false;
  }

  function isItemDeletedByBulkPlan(item, useActiveViewFallback = true) {
    if (!item) return false;
    const matchedPayloads = [];
    for (const entry of state.planItems.values()) {
      if (itemMatchesPlanPayload(item, entry.payload, useActiveViewFallback)) {
        matchedPayloads.push(entry.payload);
      }
    }
    if (!matchedPayloads.length) return false;
    const sharedCount = Number(item.shared_count || 0);
    if (sharedCount <= 1) return true;

    for (const p of matchedPayloads) {
      if (p.type === "month" || p.type === "orphans" || p.type === "legacy_unmatched") return true;
      if (Boolean(p.include_shared)) return true;
    }

    // Check if ALL referencing chats are selected (mutual red deletion deletes shared files)
    const srcs = Array.isArray(item.sources) ? item.sources : [];
    const totalRefs = Number(item.sources_total || sharedCount);
    if (srcs.length >= totalRefs && totalRefs > 0) {
      const allSelectedChats = new Set();
      for (const entry of state.planItems.values()) {
        const ep = entry.payload;
        if ((ep?.type === "chat" || ep?.type === "month_chat") && (ep.kind === "group" || ep.kind === "friend")) {
          allSelectedChats.add(`${ep.kind}:${ep.id}`);
        }
      }
      if (srcs.every((s) => allSelectedChats.has(`${s.kind}:${s.id}`))) {
        return true;
      }
    }
    return false;
  }

  function isItemShieldedByProtectedChat(item) {
    if (!item || state.protectedChats.size === 0) return false;
    const srcs = Array.isArray(item.sources) ? item.sources : [];
    if (srcs.some((s) => state.protectedChats.has(`${s.kind}:${s.id}`))) return true;
    const v = state.activeView;
    if (v && (v.kind === "group" || v.kind === "friend") && state.protectedChats.has(`${v.kind}:${v.id}`)) {
      return true;
    }
    return false;
  }

  function getItemSelectionState(item) {
    if (!item) return "none";
    if (isItemShieldedByProtectedChat(item)) return "shielded";
    const isShared = Number(item.shared_count || 0) > 1;
    if (state.pickedFiles.has(item.rel)) {
      return isShared ? "gold" : "red";
    }
    if (isItemDeletedByBulkPlan(item, true)) {
      if (state.excludedFiles.has(item.rel)) return "none";
      return isShared ? "gold" : "red";
    }
    if (isShared && isItemCoveredByBulkPlan(item, true)) {
      return "protected";
    }
    return "none";
  }

  function pruneOrphanExclusions() {
    for (const [rel, item] of Array.from(state.excludedFiles.entries())) {
      if (!isItemDeletedByBulkPlan(item, false)) {
        state.excludedFiles.delete(rel);
      }
    }
  }

  function clearExclusionsForPayload(p) {
    for (const [rel, item] of Array.from(state.excludedFiles.entries())) {
      if (itemMatchesPlanPayload(item, p, false)) {
        state.excludedFiles.delete(rel);
      }
    }
  }

  function getExcludedInCurrentView() {
    const entries = buildCurrentViewPlanEntries();
    if (!entries.length || state.excludedFiles.size === 0) return [];
    const matched = [];
    for (const [rel, item] of state.excludedFiles.entries()) {
      if (entries.some((e) => itemMatchesPlanPayload(item, e.payload, false))) {
        matched.push(rel);
      }
    }
    return matched;
  }

  function isItemSelected(item) {
    const st = getItemSelectionState(item);
    return st === "red" || st === "gold";
  }

  function syncManualPlanEntry() {
    if (state.pickedFiles.size > 0) {
      let sumBytes = 0;
      state.pickedFiles.forEach((it) => { sumBytes += it.bytes || 0; });
      state.planItems.set("__manual_files__", {
        key: "__manual_files__",
        tag: "选",
        tagCls: "friend",
        title: `手动单选 ${state.pickedFiles.size} 个文件`,
        scope: "逐张勾选的指定媒体文件",
        estBytes: sumBytes,
        payload: { type: "files", rels: Array.from(state.pickedFiles.keys()) },
      });
    } else {
      state.planItems.delete("__manual_files__");
    }
  }

  function applyCardSelectionClasses(card, item) {
    const st = getItemSelectionState(item);
    const sel = st === "red" || st === "gold";
    card.classList.toggle("is-selected", st === "red");
    card.classList.toggle("is-selected-gold", st === "gold");
    card.classList.toggle("is-protected", st === "protected");
    card.classList.toggle("is-shielded", st === "shielded");
    const cb = card.querySelector(".card-select-cb");
    if (cb) {
      cb.checked = sel;
      cb.disabled = st === "shielded";
    }
    const wrap = card.querySelector(".card-select-wrap");
    if (wrap) {
      wrap.title = st === "shielded"
        ? "🛡 该文件关联的会话已设为「保护完整」，本次清理将自动跳过"
        : st === "gold"
          ? "✦ 已标记清理（含跨会话共用，将同步从其他会话移除）· 点击取消"
          : st === "protected"
            ? "🔒 跨会话共用已受安全保护（当前不会被删）· 点击可单独强选加入清理"
            : st === "red"
              ? "已加入清理（独享文件）· 点击取消保留"
              : "勾选/取消该文件（支持 Shift 连选）";
    }
  }

  function syncVisibleCardSelections() {
    const grid = document.getElementById("galleryGrid");
    if (!grid) return;
    grid.querySelectorAll(".media-card").forEach((card) => {
      const idx = Number(card.dataset.idx);
      const item = state.gallery.items[idx];
      if (!item) return;
      applyCardSelectionClasses(card, item);
    });
    updateLightboxSelectBtn();
  }

  function setItemSelected(item, wantSelected, silent = false) {
    if (!item) return;
    if (wantSelected && isItemShieldedByProtectedChat(item)) {
      if (!silent) {
        syncVisibleCardSelections();
        showToast("该文件关联的会话已开启「🛡 保护完整」，请先解除保护后再勾选");
      }
      return;
    }
    const rels = (Array.isArray(item.collapsed_rels) && item.collapsed_rels.length > 1)
      ? item.collapsed_rels
      : [item.rel];
    const coveredByDelete = isItemDeletedByBulkPlan(item, true);
    const v = state.activeView;
    const originViewKind = v?.kind || "";
    const originChatKey = (v && (v.kind === "group" || v.kind === "friend")) ? `${v.kind}:${v.id}` : "";

    for (const rel of rels) {
      const targetItem = rel === item.rel ? item : { ...item, rel };
      if (wantSelected) {
        if (coveredByDelete) {
          state.excludedFiles.delete(rel);
          state.pickedFiles.delete(rel);
        } else {
          state.pickedFiles.set(rel, targetItem);
        }
      } else {
        state.pickedFiles.delete(rel);
        if (coveredByDelete) {
          state.excludedFiles.set(rel, {
            ...targetItem,
            _originViewKind: originViewKind,
            _originChatKey: originChatKey,
          });
        }
      }
    }
    if (!silent) {
      syncManualPlanEntry();
      syncVisibleCardSelections();
      updateSelectionDock();
      renderInspectorActions();
    }
  }

  function addPlanItem(entry) {
    state.planItems.set(entry.key, entry);
    if (state.tab === "months") renderMonthsTree();
    else if (state.tab === "groups" || state.tab === "friends") renderChatList();
    else if (state.tab === "legacy") renderLegacySidebar();
    syncVisibleCardSelections();
    updateSelectionDock();
    renderInspectorActions();
  }

  function removePlanItem(key) {
    const it = state.planItems.get(key);
    state.planItems.delete(key);
    if (key === "__manual_files__") {
      state.pickedFiles.clear();
    }
    if (it && it.chatSyncKey) {
      // Only uncheck sidebar chat if no other plan entry targets that chat
      const stillHas = Array.from(state.planItems.values()).some((x) => x.chatSyncKey === it.chatSyncKey);
      if (!stillHas) state.selectedChats.delete(it.chatSyncKey);
    }
    pruneOrphanExclusions();
    if (state.tab === "months") renderMonthsTree();
    else if (state.tab === "groups" || state.tab === "friends") renderChatList();
    else if (state.tab === "legacy") renderLegacySidebar();
    syncVisibleCardSelections();
    updateSelectionDock();
    renderInspectorActions();
  }

  function addChatToPlan(chat, months, folders, variant, includeShared = false) {
    const syncKey = `${chat.kind}:${chat.id}`;
    const mKey = months.length ? months.slice().sort().join(",") : "ALL";
    const fKey = folders.slice().sort().join(",");
    const planKey = `chat|${syncKey}|${mKey}|${fKey}|${variant}`;
    const mDesc = months.length ? `${months.length} 个月` : "全部月份";
    addPlanItem({
      key: planKey,
      chatSyncKey: syncKey,
      tag: chat.kind === "group" ? "群" : "友",
      tagCls: chat.kind,
      title: chat.name,
      scope: `${mDesc} · ${folders.join(", ")} · ${variantLabel(variant)}`,
      estBytes: months.length ? 0 : (includeShared ? (chat.bytes || 0) : (chat.unique_bytes || 0)),
      payload: {
        type: "chat",
        kind: chat.kind,
        id: chat.id,
        name: chat.name,
        months,
        folders,
        variant,
        include_shared: Boolean(includeShared),
      },
    });
  }

  function removeChatFromPlan(syncKey) {
    for (const [k, v] of Array.from(state.planItems.entries())) {
      if (v.chatSyncKey === syncKey) state.planItems.delete(k);
    }
    pruneOrphanExclusions();
    syncVisibleCardSelections();
  }

  function buildCurrentViewPlanEntries() {
    const v = state.activeView;
    if (!v) return [];
    const folders = getGalleryFoldersList();
    if (!folders.length) return [];
    const variant = (state.gallery.variant === "ori" || state.gallery.variant === "thumb") ? state.gallery.variant : "all";
    const fKey = folders.slice().sort().join(",");

    if (v.kind === "group" || v.kind === "friend") {
      const months = state.gallery.selectedMonths === null ? [] : Array.from(state.gallery.selectedMonths);
      const mKey = months.length ? months.slice().sort().join(",") : "ALL";
      const syncKey = `${v.kind}:${v.id}`;
      return [{
        key: `chat|${syncKey}|${mKey}|${fKey}|${variant}`,
        chatSyncKey: syncKey,
        tag: v.kind === "group" ? "群" : "友",
        tagCls: v.kind,
        title: v.title,
        scope: `${months.length ? `${months.length} 个月` : "全部月份"} · ${folders.join(", ")} · ${variantLabel(variant)}`,
        estBytes: state.gallery.uniqueBytes || 0,
        payload: { type: "chat", kind: v.kind, id: v.id, name: v.title, months, folders, variant },
      }];
    }

    if (v.kind === "orphan") {
      const months = state.gallery.selectedMonths === null ? [] : Array.from(state.gallery.selectedMonths);
      const mKey = months.length ? months.slice().sort().join(",") : "ALL";
      return [{
        key: `orphans|${mKey}|${fKey}|${variant}`,
        tag: "孤",
        tagCls: "orphan",
        title: "孤儿未引用媒体 (QQNT)",
        scope: `${months.length ? `${months.length} 个月` : "全部月份"} · ${folders.join(", ")} · ${variantLabel(variant)}`,
        estBytes: state.gallery.totalBytes || 0,
        payload: { type: "orphans", months, folders, variant },
      }];
    }

    if (v.kind === "legacy_unmatched") {
      const bucket = v.id || "all";
      const months = state.gallery.selectedMonths === null ? [] : Array.from(state.gallery.selectedMonths);
      const mKey = months.length ? months.slice().sort().join(",") : "ALL";
      return [{
        key: `legacy_unmatched|${bucket}|${mKey}|${fKey}|${variant}`,
        tag: "旧",
        tagCls: "legacy_unmatched",
        title: v.title || "老 QQ 未对齐媒体",
        scope: `${months.length ? `${months.length} 个月` : "全部月份"} · ${folders.join(", ")} · ${variantLabel(variant)}`,
        estBytes: state.gallery.totalBytes || 0,
        payload: { type: "legacy_unmatched", bucket, months, folders, variant },
      }];
    }

    if (v.kind === "disk") {
      return [{
        key: `month|${v.id}|${fKey}|${variant}`,
        tag: "月",
        tagCls: "group",
        title: `${v.id} 整月媒体`,
        scope: `${folders.join(", ")} · ${variantLabel(variant)}`,
        estBytes: state.gallery.totalBytes || 0,
        payload: { type: "month", month: v.id, folders, variant },
      }];
    }

    if (v.kind === "multi_months") {
      const entries = [];
      (v.wholeMonths || []).forEach((m) => {
        const mObj = state.selectedMonths.get(m);
        let est = 0;
        if (mObj) folders.forEach((f) => { est += mObj[f] || 0; });
        entries.push({
          key: `month|${m}|${fKey}|${variant}`,
          tag: "月",
          tagCls: "group",
          title: `${m} 整月媒体`,
          scope: `${folders.join(", ")} · ${variantLabel(variant)}`,
          estBytes: est,
          payload: { type: "month", month: m, folders, variant },
        });
      });
      (v.monthChats || []).forEach((tok) => {
        const [mp, cp] = tok.split("|");
        const [ck, cid] = cp.split(":");
        const scObj = state.selectedMonthChats.get(tok) || v.singleSubObj;
        const scName = scObj ? scObj.name : cid;
        entries.push({
          key: `month_chat|${tok}|${fKey}|${variant}`,
          tag: ck === "group" ? "群" : ck === "friend" ? "友" : "孤",
          tagCls: ck,
          title: `${mp} · ${scName}`,
          scope: `${folders.join(", ")} · ${variantLabel(variant)}`,
          estBytes: scObj ? (scObj.unique_bytes || scObj.bytes || 0) : 0,
          payload: { type: "month_chat", month: mp, kind: ck, id: cid, name: scName, folders, variant },
        });
      });
      return entries;
    }

    if (v.kind === "multi_chats") {
      const entries = [];
      (v.wholeChats || []).forEach((ckey) => {
        const [ck, cid] = ckey.split(":");
        const cObj = state.viewedChats.get(ckey) || state.chats.find((c) => `${c.kind}:${c.id}` === ckey);
        const cname = cObj ? cObj.name : cid;
        entries.push({
          key: `chat|${ckey}|ALL|${fKey}|${variant}`,
          chatSyncKey: ckey,
          tag: ck === "group" ? "群" : "友",
          tagCls: ck,
          title: cname,
          scope: `全部月份 · ${folders.join(", ")} · ${variantLabel(variant)}`,
          estBytes: cObj ? (cObj.unique_bytes || 0) : 0,
          payload: { type: "chat", kind: ck, id: cid, name: cname, months: [], folders, variant },
        });
      });
      // Group chatMonths by chatKey into clean per-chat entries
      const byChat = new Map();
      (v.chatMonths || []).forEach((tok) => {
        const [ckey, ym] = tok.split("|");
        if (!byChat.has(ckey)) byChat.set(ckey, []);
        byChat.get(ckey).push(ym);
      });
      byChat.forEach((mList, ckey) => {
        const [ck, cid] = ckey.split(":");
        const cObj = v.singleChatObj && `${v.singleChatObj.kind}:${v.singleChatObj.id}` === ckey
          ? v.singleChatObj
          : state.chats.find((c) => `${c.kind}:${c.id}` === ckey)
            || state.viewedChatMonths.get(`${ckey}|${mList[0]}`)?.chat;
        const cname = cObj ? cObj.name : cid;
        const sortedM = mList.slice().sort();
        entries.push({
          key: `chat|${ckey}|${sortedM.join(",")}|${fKey}|${variant}`,
          chatSyncKey: ckey,
          tag: ck === "group" ? "群" : "友",
          tagCls: ck,
          title: cname,
          scope: `${sortedM.length} 个月 · ${folders.join(", ")} · ${variantLabel(variant)}`,
          estBytes: sortedM.length === 1 && v.singleMonthObj ? (v.singleMonthObj.unique_bytes || v.singleMonthObj.bytes || 0) : 0,
          payload: { type: "chat", kind: ck, id: cid, name: cname, months: sortedM, folders, variant },
        });
      });
      return entries;
    }

    return [];
  }

  function isPlanEntryCovered(targetEntry) {
    if (state.planItems.has(targetEntry.key)) return true;
    const tp = targetEntry.payload;
    if (!tp) return false;
    const tFolders = tp.folders || ALL_FOLDERS;
    const tMonths = tp.months || [];
    const tVariant = tp.variant || "all";

    for (const existing of state.planItems.values()) {
      const ep = existing.payload;
      if (!ep || ep.type !== tp.type) continue;
      const eFolders = ep.folders || ALL_FOLDERS;
      const eMonths = ep.months || [];
      const eVariant = ep.variant || "all";

      const sameTarget =
        (tp.type === "chat" && ep.kind === tp.kind && ep.id === tp.id)
        || (tp.type === "month" && ep.month === tp.month)
        || (tp.type === "month_chat" && ep.month === tp.month && ep.kind === tp.kind && ep.id === tp.id)
        || (tp.type === "orphans")
        || (tp.type === "legacy_unmatched" && (ep.bucket === "all" || ep.bucket === tp.bucket));
      if (!sameTarget) continue;

      const foldersCovered = tFolders.every((f) => eFolders.includes(f));
      const variantCovered = eVariant === "all" || eVariant === tVariant;
      const monthsCovered = eMonths.length === 0 || (tMonths.length > 0 && tMonths.every((m) => eMonths.includes(m)));
      if (foldersCovered && variantCovered && monthsCovered) return true;
    }
    return false;
  }

  function removeCoveredPlanEntries(targetEntries) {
    for (const te of targetEntries) {
      if (state.planItems.has(te.key)) {
        removePlanItem(te.key);
        continue;
      }
      const tp = te.payload;
      if (!tp) continue;
      for (const [k, existing] of Array.from(state.planItems.entries())) {
        const ep = existing.payload;
        if (!ep || ep.type !== tp.type) continue;
        const sameTarget =
          (tp.type === "chat" && ep.kind === tp.kind && ep.id === tp.id)
          || (tp.type === "month" && ep.month === tp.month)
          || (tp.type === "month_chat" && ep.month === tp.month && ep.kind === tp.kind && ep.id === tp.id)
          || (tp.type === "orphans")
          || (tp.type === "legacy_unmatched" && (ep.bucket === tp.bucket || ep.bucket === "all"));
        if (!sameTarget) continue;
        // Shrink folders if existing entry covers extra folders outside the current filter, else remove whole entry
        const remainingFolders = (ep.folders || ALL_FOLDERS).filter((f) => !(tp.folders || []).includes(f));
        if (remainingFolders.length > 0 && remainingFolders.length < (ep.folders || ALL_FOLDERS).length) {
          ep.folders = remainingFolders;
          const mDesc = (ep.months || []).length ? `${ep.months.length} 个月` : "全部月份";
          existing.scope = ep.type === "month" || ep.type === "month_chat"
            ? `${remainingFolders.join(", ")} · ${variantLabel(ep.variant || "all")}`
            : `${mDesc} · ${remainingFolders.join(", ")} · ${variantLabel(ep.variant || "all")}`;
        } else {
          removePlanItem(k);
        }
      }
    }
    pruneOrphanExclusions();
    if (state.tab === "months") renderMonthsTree();
    else if (state.tab === "groups" || state.tab === "friends") renderChatList();
    else if (state.tab === "legacy") renderLegacySidebar();
    syncVisibleCardSelections();
    updateSelectionDock();
    renderInspectorActions();
  }

  function isPlanEntryCoveredWithGold(targetEntry) {
    const tp = targetEntry?.payload;
    if (!tp || (tp.type !== "chat" && tp.type !== "month_chat")) return false;
    const tFolders = tp.folders || ALL_FOLDERS;
    const tMonths = tp.months || [];
    const tVariant = tp.variant || "all";

    for (const existing of state.planItems.values()) {
      const ep = existing.payload;
      if (!ep || ep.type !== tp.type || !ep.include_shared) continue;
      const eFolders = ep.folders || ALL_FOLDERS;
      const eMonths = ep.months || [];
      const eVariant = ep.variant || "all";

      const sameTarget =
        (tp.type === "chat" && ep.kind === tp.kind && ep.id === tp.id)
        || (tp.type === "month_chat" && ep.month === tp.month && ep.kind === tp.kind && ep.id === tp.id);
      if (!sameTarget) continue;

      const foldersCovered = tFolders.every((f) => eFolders.includes(f));
      const variantCovered = eVariant === "all" || eVariant === tVariant;
      const monthsCovered = eMonths.length === 0 || (tMonths.length > 0 && tMonths.every((m) => eMonths.includes(m)));
      if (foldersCovered && variantCovered && monthsCovered) return true;
    }
    return false;
  }

  function renderInspectorActions() {
    const el = document.getElementById("inspectorActions");
    const v = state.activeView;
    if (!v) {
      el.innerHTML = "";
      return;
    }
    const entries = buildCurrentViewPlanEntries();
    if (!entries.length) {
      el.innerHTML = `<button class="btn btn-subtle" disabled>请先勾选媒体类型</button>`;
      return;
    }
    const allInPlan = entries.every((e) => isPlanEntryCovered(e));
    const chatEntries = entries.filter((e) =>
      (e.payload?.type === "chat" || e.payload?.type === "month_chat")
      && (e.payload.kind === "group" || e.payload.kind === "friend")
    );
    const hasSharedPotential = chatEntries.length > 0 && (
      (v.chat?.shared_md5s || 0) > 0
      || (v.singleMonthObj?.shared_md5s || 0) > 0
      || state.gallery.totalBytes > state.gallery.uniqueBytes
      || chatEntries.some((e) => isPlanEntryCoveredWithGold(e))
    );
    const allGold = chatEntries.length > 0 && chatEntries.every((e) => isPlanEntryCoveredWithGold(e));

    const viewExcludedRels = getExcludedInCurrentView();
    const exclCount = viewExcludedRels.length;
    const pickedCount = state.pickedFiles.size;
    let label = "";
    let redBtnCls = allInPlan ? "btn-danger" : "btn-danger-outline";
    if (allInPlan && allGold) {
      label = `🗑 移出清理计划`;
      redBtnCls = "btn-danger-outline";
    } else if (allInPlan) {
      label = `${hasSharedPotential ? "🗑 已选独享加入清理 ✓" : "🗑 已加入清理 ✓"}${exclCount ? `（排除 ${exclCount} 张）` : ""}`;
    } else if (entries.length > 1) {
      label = hasSharedPotential ? `🗑 仅删独享 (${entries.length} 项)` : `🗑 全选当前 ${entries.length} 项加入清理`;
    } else {
      label = hasSharedPotential ? "🗑 仅删独享加入清理" : "🗑 全选当前类型加入清理";
    }

    const extraBtns = [];
    if (exclCount > 0) {
      extraBtns.push(`<button class="btn btn-ghost" id="clearExclBtn" type="button" title="恢复当前视图中手动取消勾选保留的文件">恢复已排除 (${exclCount})</button>`);
    }
    if (pickedCount > 0) {
      extraBtns.push(`<button class="btn btn-ghost" id="clearPickedBtn" type="button" title="清空逐张勾选的单张文件">清空单选 (${pickedCount})</button>`);
    }

    const isSingleChat = v.kind === "group" || v.kind === "friend";
    const singleChatKey = isSingleChat ? `${v.kind}:${v.id}` : "";
    const isSingleShielded = isSingleChat && state.protectedChats.has(singleChatKey);
    const shieldBtnHtml = isSingleChat
      ? `<button class="btn ${isSingleShielded ? "btn-shield" : "btn-shield-outline"}" id="toggleShieldChatBtn" type="button" title="${isSingleShielded ? "已锁定此会话完整：其他会话的跨会话清理也会自动跳过与本会话交集的文件 · 点击解除" : "保护此会话完整：即使其他会话勾选了金色跨会话清理，也会自动跳过本会话的共用交集"}">${isSingleShielded ? "🛡 已保护完整 ✓" : "🛡 保护此会话完整"}</button>`
      : "";

    const goldBtnHtml = hasSharedPotential
      ? `<button class="btn ${allGold ? "btn-gold" : "btn-gold-outline"}" id="toggleGoldPlanBtn" type="button" title="${allGold ? "已开启金色模式：连同跨会话共用内容一并清理，点击降级回仅删独享" : "金色等级：连同此会话被其他群聊/好友共用的媒体一并加入清理清单"}">${allGold ? `✦ 已含跨会话共用 ✓${exclCount ? `（排除 ${exclCount} 张）` : ""}` : (allInPlan ? "✦ 升级：含跨会话共用一起删" : "✦ 含跨会话共用一起删")}</button>`
      : "";

    el.innerHTML = `
      ${extraBtns.join("")}
      ${shieldBtnHtml}
      <button class="btn ${redBtnCls}" id="toggleActivePlanBtn" type="button">${label}</button>
      ${goldBtnHtml}`;

    const toggleShieldBtn = document.getElementById("toggleShieldChatBtn");
    if (toggleShieldBtn && isSingleChat) {
      toggleShieldBtn.onclick = () => {
        const chatObj = v.chat || state.chats.find((c) => `${c.kind}:${c.id}` === singleChatKey) || { kind: v.kind, id: v.id, name: v.title };
        toggleChatProtected(chatObj, !isSingleShielded);
      };
    }

    const clearExclBtn = document.getElementById("clearExclBtn");
    if (clearExclBtn) {
      clearExclBtn.onclick = () => {
        viewExcludedRels.forEach((rel) => state.excludedFiles.delete(rel));
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        showToast("已恢复当前视图排除保留的文件");
      };
    }
    const clearPickedBtn = document.getElementById("clearPickedBtn");
    if (clearPickedBtn) {
      clearPickedBtn.onclick = () => {
        state.pickedFiles.clear();
        syncManualPlanEntry();
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        showToast("已清空单张勾选");
      };
    }

    const applyViewEntries = (wantGold) => {
      entries.forEach((e) => {
        if (e.chatSyncKey && state.protectedChats.has(e.chatSyncKey)) {
          state.protectedChats.delete(e.chatSyncKey);
        }
        const tp = e.payload;
        const isChatTarget = (tp?.type === "chat" || tp?.type === "month_chat") && (tp.kind === "group" || tp.kind === "friend");
        if (isChatTarget) {
          tp.include_shared = Boolean(wantGold);
          if (wantGold && v.kind === tp.kind && v.id === tp.id) {
            e.estBytes = state.gallery.totalBytes || v.chat?.bytes || e.estBytes;
          }
        }
        if (tp && tp.type === "chat") {
          for (const [k, ex] of Array.from(state.planItems.entries())) {
            const ep = ex.payload;
            if (ep && ep.type === "chat" && ep.kind === tp.kind && ep.id === tp.id
              && (ep.variant || "all") === (tp.variant || "all")
              && JSON.stringify((ep.months || []).slice().sort()) === JSON.stringify((tp.months || []).slice().sort())) {
              state.planItems.delete(k);
            }
          }
        } else if (tp && tp.type === "month_chat") {
          for (const [k, ex] of Array.from(state.planItems.entries())) {
            const ep = ex.payload;
            if (ep && ep.type === "month_chat" && ep.month === tp.month && ep.kind === tp.kind && ep.id === tp.id
              && (ep.variant || "all") === (tp.variant || "all")) {
              state.planItems.delete(k);
            }
          }
        }
        state.planItems.set(e.key, e);
        if (e.chatSyncKey) {
          const chatObj = v.chat || state.chats.find((c) => `${c.kind}:${c.id}` === e.chatSyncKey);
          if (chatObj) state.selectedChats.set(e.chatSyncKey, chatObj);
        }
        clearExclusionsForPayload(e.payload);
      });
      pruneRedundantManualPicks();
      if (state.tab === "groups" || state.tab === "friends") renderChatList();
      else if (state.tab === "months") renderMonthsTree();
      else if (state.tab === "legacy") renderLegacySidebar();
      syncVisibleCardSelections();
      updateSelectionDock();
      renderInspectorActions();
    };

    document.getElementById("toggleActivePlanBtn").onclick = () => {
      if (allInPlan) {
        removeCoveredPlanEntries(entries);
        showToast("已取消当前筛选全选");
      } else {
        applyViewEntries(false);
        showToast(hasSharedPotential
          ? "已加入安全红框清理（仅删独享，跨会话共用自动受保护）"
          : "已全选当前筛选类型加入清理，可在卡片左上角逐张取消保留");
      }
    };

    const goldBtn = document.getElementById("toggleGoldPlanBtn");
    if (goldBtn) {
      goldBtn.onclick = () => {
        if (allGold) {
          // Downgrade covering chat/month_chat entries back to Safe Red (include_shared = false)
          chatEntries.forEach((te) => {
            const tp = te.payload;
            for (const existing of state.planItems.values()) {
              const ep = existing.payload;
              if (!ep || ep.type !== tp.type) continue;
              const sameTarget =
                (tp.type === "chat" && ep.kind === tp.kind && ep.id === tp.id)
                || (tp.type === "month_chat" && ep.month === tp.month && ep.kind === tp.kind && ep.id === tp.id);
              if (sameTarget) {
                ep.include_shared = false;
                if (ep.type === "chat" && (!ep.months || ep.months.length === 0)) {
                  const cObj = state.chats.find((c) => c.kind === ep.kind && c.id === ep.id) || v.chat;
                  if (cObj) existing.estBytes = cObj.unique_bytes || 0;
                }
              }
            }
          });
          pruneOrphanExclusions();
          if (state.tab === "groups" || state.tab === "friends") renderChatList();
          else if (state.tab === "months") renderMonthsTree();
          syncVisibleCardSelections();
          updateSelectionDock();
          renderInspectorActions();
          showToast("已降级为安全红框（仅删独享，跨会话共用恢复保护）");
        } else {
          guardFirstGoldAction(() => {
            applyViewEntries(true);
            showToast("✦ 已开启金色强制清理：跨会话共用文件也将一并删除（左侧所有关联会话将同步标金）");
          });
        }
      };
    }
  }

  function renderPlanCartList() {
    const listEl = document.getElementById("planCartList");
    if (state.planItems.size === 0) {
      listEl.innerHTML = `<div class="empty-hint" style="padding:14px">清理计划为空</div>`;
      return;
    }
    const exclNote = state.excludedFiles.size > 0
      ? `<div class="cart-item" style="background:var(--accent-soft);border-color:transparent">
          <span class="subchat-tag group">留</span>
          <div class="cart-item-main">
            <div class="cart-item-title">单张微调排除保留 ${state.excludedFiles.size} 个文件</div>
            <div class="cart-item-sub">生成计划时将自动跳过你取消勾选的这些文件</div>
          </div>
          <button class="cart-remove-btn" id="cartClearExclBtn" title="清空所有排除列表" type="button">&times;</button>
        </div>`
      : "";
    const shieldNotes = Array.from(state.protectedChats.entries()).map(([sKey, meta]) => {
      const shImp = state.planImpact?.shielded_by_chat?.[sKey];
      const savedTxt = shImp && shImp.bytes > 0 ? ` · 自动避开交集 ${fmtBytes(shImp.bytes)} (${shImp.files} 项)` : " · 跳过其全部独享与共用文件";
      return `<div class="cart-item is-shield-item">
          <span class="subchat-tag shield">🛡</span>
          <div class="cart-item-main">
            <div class="cart-item-title" title="${escapeHtml(meta.name)}">保护完整 · ${escapeHtml(meta.name)}</div>
            <div class="cart-item-sub">保留此会话完整性${savedTxt}</div>
          </div>
          <button class="cart-remove-btn cart-unshield-btn" data-unshield-key="${escapeHtml(sKey)}" title="解除此会话保护" type="button">&times;</button>
        </div>`;
    }).join("");
    listEl.innerHTML = Array.from(state.planItems.values()).map((it) => {
      const goldTag = it.payload?.include_shared
        ? `<span class="cart-gold-tag" title="金色等级：含跨会话共用文件">✦ 含共用</span>`
        : "";
      return `
      <div class="cart-item">
        <span class="subchat-tag ${escapeHtml(it.tagCls || "")}">${escapeHtml(it.tag || "项")}</span>
        <div class="cart-item-main">
          <div class="cart-item-title" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}${goldTag}</div>
          <div class="cart-item-sub">${escapeHtml(it.scope)}${it.estBytes > 0 ? ` · 约 ${fmtBytes(it.estBytes)}` : ""}</div>
        </div>
        <button class="cart-remove-btn" data-remove-key="${escapeHtml(it.key)}" title="移出计划" type="button">&times;</button>
      </div>`;
    }).join("") + shieldNotes + exclNote;

    listEl.querySelectorAll(".cart-remove-btn[data-remove-key]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        removePlanItem(btn.dataset.removeKey);
      });
    });
    listEl.querySelectorAll(".cart-unshield-btn[data-unshield-key]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const meta = state.protectedChats.get(btn.dataset.unshieldKey);
        if (meta) toggleChatProtected(meta, false);
      });
    });
    const exclBtn = document.getElementById("cartClearExclBtn");
    if (exclBtn) {
      exclBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.excludedFiles.clear();
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        if (state.tab === "groups" || state.tab === "friends") renderChatList();
        else if (state.tab === "months") renderMonthsTree();
      });
    }
  }

  function renderDockSummary() {
    const dock = document.getElementById("selectionDock");
    const count = state.planItems.size;
    if (count === 0) {
      dock.classList.add("hidden");
      dock.classList.remove("has-gold");
      document.getElementById("planCartPopover").classList.add("hidden");
      return;
    }
    dock.classList.remove("hidden");
    let estBytes = 0;
    let hasGoldRule = false;
    const typeCounts = { chat: 0, month: 0, month_chat: 0, orphans: 0, legacy_unmatched: 0, files: 0 };
    state.planItems.forEach((it) => {
      estBytes += it.estBytes || 0;
      const t = it.payload?.type;
      if (it.payload?.include_shared) hasGoldRule = true;
      if (t === "files") typeCounts.files += (it.payload.rels || []).length;
      else if (t && t in typeCounts) typeCounts[t]++;
    });
    const imp = state.planImpact;
    const sharedBytes = imp ? (imp.shared_bytes || 0) : 0;
    const displayBytes = imp ? (imp.total_bytes || 0) : estBytes;
    const hasGold = hasGoldRule || sharedBytes > 0;
    dock.classList.toggle("has-gold", hasGold);

    const parts = [];
    if (typeCounts.chat) parts.push(`${typeCounts.chat} 个会话`);
    if (typeCounts.month) parts.push(`${typeCounts.month} 个整月`);
    if (typeCounts.month_chat) parts.push(`${typeCounts.month_chat} 个月内会话`);
    if (typeCounts.orphans) parts.push(`${typeCounts.orphans} 项孤儿`);
    if (typeCounts.legacy_unmatched) parts.push(`${typeCounts.legacy_unmatched} 项老QQ未对齐`);
    if (typeCounts.files) parts.push(`单选 ${typeCounts.files} 文件`);
    if (state.excludedFiles.size) parts.push(`排除保留 ${state.excludedFiles.size} 张`);

    const sizeTxt = imp
      ? ` · ${(imp.total_files || 0).toLocaleString()} 项 (${fmtBytes(displayBytes)})`
      : (displayBytes > 0 ? ` · 约 ${fmtBytes(displayBytes)}` : "");
    const goldPill = sharedBytes > 0
      ? `<span class="dock-gold-pill" title="包含跨会话共用文件，删除后所有相关会话中该文件均会移除">✦ 含共用 ${fmtBytes(sharedBytes)}</span>`
      : "";
    const shieldPill = state.protectedChats.size > 0
      ? `<span class="dock-shield-pill" title="已锁定保留完整性的会话，交集文件将自动跳过不删">🛡 保 ${state.protectedChats.size} 会话${imp?.shielded_bytes > 0 ? ` (-${fmtBytes(imp.shielded_bytes)})` : ""}</span>`
      : "";

    document.getElementById("dockCount").textContent = `清理计划 · ${count} 项`;
    document.getElementById("dockMeta").innerHTML = `${escapeHtml(parts.join(" + ") + sizeTxt)}${goldPill}${shieldPill}`;
  }

  function schedulePlanImpactRefresh(immediate = false) {
    clearTimeout(planImpactTimer);
    if (state.planItems.size === 0) {
      planImpactSeq += 1;
      const hadImpact = Boolean(state.planImpact);
      state.planImpact = null;
      if (hadImpact && (state.tab === "groups" || state.tab === "friends")) {
        renderChatList();
      }
      return;
    }
    const seq = ++planImpactSeq;
    const run = async () => {
      const items = Array.from(state.planItems.values()).map((it) => it.payload);
      const excludeRels = Array.from(state.excludedFiles.keys());
      const protectedChats = Array.from(state.protectedChats.keys());
      const sbFolders = getSidebarFolders();
      const folders = sbFolders.length ? sbFolders : ALL_FOLDERS;
      try {
        const res = await apiPost("/api/plan-impact", {
          items,
          exclude_rels: excludeRels,
          protected_chats: protectedChats,
          folders,
        });
        if (seq !== planImpactSeq) return;
        state.planImpact = res;
        renderDockSummary();
        renderPlanCartList();
        if (state.tab === "groups" || state.tab === "friends") {
          renderChatList();
        }
      } catch {
        // Non-fatal: fallback to local estimates
      }
    };
    if (immediate) run();
    else planImpactTimer = setTimeout(run, 60);
  }

  function updateSelectionDock() {
    renderDockSummary();
    renderPlanCartList();
    schedulePlanImpactRefresh();
  }

  function selectView(view) {
    state.activeView = view;
    state.gallery.offset = 0;
    state.gallery.items = [];
    state.gallery.selectedMonths = null; // Reset month multi-select to All when switching chats
    document.getElementById("inspectorTitle").textContent = view.title;
    document.getElementById("inspectorSub").textContent = view.sub;
    const hideMonthPicker = view.kind === "disk" || view.kind === "multi_months" || view.kind === "multi_chats";
    document.getElementById("monthPickerWrap").classList.toggle("hidden", hideMonthPicker);
    document.getElementById("monthPickerPopover").classList.add("hidden");
    renderInspectorActions();
    loadGallery(false);
  }

  async function jumpToSourceChat(src) {
    if (!src || (src.kind !== "group" && src.kind !== "friend")) return;
    closeLightbox();
    const targetTab = src.kind === "group" ? "groups" : "friends";
    state.tab = targetTab;
    document.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === targetTab));
    await loadSidebar();
    const matched = state.chats.find((c) => c.kind === src.kind && c.id === src.id);
    if (matched) {
      selectView({
        kind: matched.kind,
        id: matched.id,
        chat: matched,
        title: matched.name,
        sub: `${matched.kind === "group" ? "群号" : "账号"} ${matched.qq_number || matched.id} · 总计 ${fmtBytes(matched.bytes)} · 独享可释放 ${fmtBytes(matched.unique_bytes)} · 共用受保护 MD5 ${matched.shared_md5s} 个`,
      });
      renderChatList();
      const row = document.querySelector(`.chat-row[data-key="${CSS.escape(`${matched.kind}:${matched.id}`)}"]`);
      row?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    } else {
      selectView({
        kind: src.kind,
        id: src.id,
        chat: src,
        title: src.name,
        sub: `${src.kind === "group" ? "群号" : "账号"} ${src.qq_number || src.id}`,
      });
    }
  }

  function disconnectGalleryObserver() {
    if (galleryObserver) {
      galleryObserver.disconnect();
      galleryObserver = null;
    }
  }

  function setupGalleryObserver() {
    disconnectGalleryObserver();
    const sentinel = document.getElementById("gallerySentinel");
    const scrollRoot = document.getElementById("galleryScroll");
    if (!sentinel || !scrollRoot || typeof IntersectionObserver === "undefined") return;
    galleryObserver = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && !state.gallery.loading && state.gallery.items.length < state.gallery.total) {
        state.gallery.offset = state.gallery.items.length;
        loadGallery(true);
      }
    }, { root: scrollRoot, rootMargin: "340px 0px" });
    galleryObserver.observe(sentinel);
  }

  function createMediaCardElement(item, idx, showSourceStrip) {
    const card = document.createElement("div");
    const selState = getItemSelectionState(item);
    const selected = selState === "red" || selState === "gold";
    card.className = "media-card";
    card.dataset.idx = String(idx);

    const mediaUrl = `/api/media?rel=${encodeURIComponent(item.rel)}`;
    const thumbUrl = `${mediaUrl}&thumb=1`;
    const dispExt = (item.real_ext || item.ext || "").toLowerCase();
    const isAnimImg = item.media_kind === "image" && (Boolean(item.is_animated) || dispExt === ".gif");
    let thumbHtml = "";
    let gifHoverSrc = "";

    if (item.media_kind === "image") {
      if (isAnimImg) {
        const gMode = state.settings.gifMode;
        const withinLimit = canAutoplayGif(item.bytes);
        if (gMode === "auto" && withinLimit) {
          thumbHtml = `<img loading="lazy" decoding="async" src="${mediaUrl}" alt="${escapeHtml(item.name)}" />`;
        } else {
          const hint = gMode === "hover" ? "GIF · 悬停播" : gMode === "static" ? "GIF · 点开播" : "GIF · 超上限";
          if (gMode === "hover" && withinLimit) gifHoverSrc = mediaUrl;
          thumbHtml = `
            <img class="gif-cover-img" loading="lazy" decoding="async" src="${thumbUrl}" alt="${escapeHtml(item.name)}" />
            <span class="gif-paused-pill">${hint}</span>`;
        }
      } else {
        thumbHtml = `<img loading="lazy" decoding="async" src="${thumbUrl}" alt="${escapeHtml(item.name)}" />`;
      }
    } else if (item.media_kind === "video") {
      const extLabel = (item.ext || ".mp4").replace(".", "").toUpperCase();
      const vMode = state.settings.videoMode;
      const allowAuto = canAutoplayVideo(item.bytes);
      const canInlineAuto = vMode === "inline" && allowAuto;
      const canHoverAuto = vMode === "hover" && allowAuto;
      const pillText = !allowAuto && vMode !== "poster"
        ? `${extLabel} · 超上限，点开播放`
        : canHoverAuto
          ? `${extLabel} · 悬停预览`
          : `${extLabel} · 点开播放`;
      thumbHtml = `
        <div class="video-poster" data-video-src="${mediaUrl}" data-video-auto="${canInlineAuto ? "1" : "0"}" data-video-hover="${canHoverAuto ? "1" : "0"}">
          <img class="video-poster-img" loading="lazy" decoding="async" src="${thumbUrl}" alt="${escapeHtml(item.name)}" onerror="this.style.display='none'" />
          <div class="video-overlay-ui">
            <div class="video-play-ring" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="8 5 19 12 8 19 8 5"/></svg>
            </div>
            <span class="video-ext-pill">${escapeHtml(pillText)}</span>
          </div>
          ${canInlineAuto ? `<span class="video-live-dot">预览</span>` : ""}
        </div>`;
    } else if (item.media_kind === "audio") {
      const defStatus = "点击试听语音";
      thumbHtml = `
        <div class="audio-thumb">
          <button class="audio-play-btn" type="button" title="直接试听该语音">${PLAY_SVG}</button>
          <div class="audio-wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>
          <span class="audio-card-status" data-default-text="${defStatus}">${defStatus}</span>
          <div class="audio-card-progress"><i></i></div>
        </div>`;
    } else {
      thumbHtml = `<div class="media-placeholder"><strong>${escapeHtml((item.ext || item.folder).toUpperCase())}</strong><span>${escapeHtml(item.name.slice(0, 20))}</span></div>`;
    }

    const badgeMap = {
      ori: ["原图", "ori"],
      thumb_0: ["缩略 _0", ""],
      thumb_720: ["缩略 _720", ""],
      thumb: ["缩略图", ""],
      video: ["视频", "video"],
      video_thumb: ["视频封面", ""],
      emoji: ["表情", "emoji"],
      file: ["文件", ""],
      ptt: ["语音", "ptt"],
    };
    const [bLabel, bCls] = badgeMap[item.variant] || [item.folder, ""];
    const isQQ9 = item.source === "qq9";
    const badgeHtml = isQQ9
      ? `${escapeHtml(bLabel)}<span class="qq9-mini-tag" title="来自老 QQ 9.x 历史目录（Image / Video / Audio）">QQ9</span>`
      : escapeHtml(bLabel);
    const sharedBadge = item.shared_count > 1
      ? `<span class="badge-tr" title="同时被 ${item.shared_count} 个会话引用，按会话清理时自动保护">🔒 ×${item.shared_count}</span>`
      : "";
    const dupFoldBadge = (item.collapsed_count || 1) > 1
      ? `<span class="badge-dup-fold${item.collapsed_hardlinked ? " is-hardlink" : ""}" title="${item.collapsed_hardlinked ? `已 NTFS 硬链接合并：当前视图中 ${item.collapsed_count} 份路径共享同一物理文件，已折叠为 1 张` : `当前视图中有 ${item.collapsed_count} 份完全相同的副本，已折叠为 1 张（勾选或取消将同步作用于这 ${item.collapsed_count} 份）`}">${item.collapsed_hardlinked ? "🔗 " : ""}×${item.collapsed_count}</span>`
      : "";

    const rawExt = (item.real_ext || item.ext || "").replace(/^\./, "").toUpperCase();
    const origExt = (item.ext || "").replace(/^\./, "").toUpperCase();
    const extCls = rawExt === "GIF" || item.is_animated ? "is-gif"
      : item.media_kind === "video" ? "is-video"
      : item.media_kind === "audio" ? "is-audio" : "";
    const extTip = rawExt && origExt && rawExt !== origExt
      ? `实际格式 ${rawExt}（磁盘原后缀 .${origExt.toLowerCase()}）`
      : `文件类型 .${rawExt.toLowerCase()}`;
    const extHtml = rawExt
      ? `<span class="media-ext ${extCls}" title="${escapeHtml(extTip)}">${escapeHtml(rawExt)}</span>`
      : `<span></span>`;

    let sourceHtml = "";
    if (showSourceStrip) {
      const srcs = item.sources || [];
      const srcTotal = item.sources_total || srcs.length;
      if (srcs.length > 0) {
        const primary = srcs[0];
        const tag = primary.kind === "group" ? "群" : "友";
        const more = srcTotal > 1 ? `<span class="media-source-more">+${srcTotal - 1}</span>` : "";
        const tip = "来自：" + srcs.map((s) => `${s.kind === "group" ? "群" : "友"} ${s.name}`).join("、") + (srcTotal > srcs.length ? ` 等共 ${srcTotal} 个会话` : "") + "（点击跳转该会话）";
        sourceHtml = `
          <div class="media-source clickable" data-jump-src="1" title="${escapeHtml(tip)}">
            <span class="subchat-tag ${primary.kind}">${tag}</span>
            <span class="media-source-name">${escapeHtml(primary.name)}</span>
            ${more}
          </div>`;
      } else if (isQQ9) {
        sourceHtml = `
          <div class="media-source is-orphan" title="老 QQ 9.x 历史文件，未能匹配到现存 nt_msg.db 消息">
            <span class="subchat-tag legacy_unmatched">旧</span>
            <span class="media-source-name">老 QQ 未对齐</span>
          </div>`;
      } else {
        sourceHtml = `
          <div class="media-source is-orphan" title="未被 nt_msg.db 现存消息引用（孤儿文件）">
            <span class="subchat-tag orphan">孤</span>
            <span class="media-source-name">未归属 / 孤儿</span>
          </div>`;
      }
    }

    card.innerHTML = `
      <div class="media-thumb">
        <label class="card-select-wrap" title="勾选/取消该文件（支持 Shift 连选）">
          <input type="checkbox" class="card-select-cb" ${selected ? "checked" : ""} />
        </label>
        ${thumbHtml}
        <span class="badge-tl ${bCls}${isQQ9 ? " is-qq9" : ""}">${badgeHtml}</span>
        ${sharedBadge}
        ${dupFoldBadge}
      </div>
      <div class="media-foot">
        <span class="media-size">${fmtBytes(item.bytes)}</span>
        ${extHtml}
        <span class="media-month">${escapeHtml(item.month || fmtDate(item.mtime))}</span>
      </div>
      ${sourceHtml}`;
    applyCardSelectionClasses(card, item);

    // Single-file selection checkbox (supports Shift+Click range selection)
    const selWrap = card.querySelector(".card-select-wrap");
    const selCb = card.querySelector(".card-select-cb");
    selWrap.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.target === selWrap) {
        e.preventDefault();
        selCb.checked = !selCb.checked;
        selCb.dispatchEvent(new Event("change"));
      }
    });
    selCb.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.shiftKey && state.lastPickedIdx >= 0 && state.lastPickedIdx < state.gallery.items.length) {
        const want = selCb.checked;
        const lo = Math.min(state.lastPickedIdx, idx);
        const hi = Math.max(state.lastPickedIdx, idx);
        for (let k = lo; k <= hi; k++) {
          setItemSelected(state.gallery.items[k], want, true);
        }
        state.lastPickedIdx = idx;
        syncManualPlanEntry();
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
      }
    });
    selCb.addEventListener("change", () => {
      state.lastPickedIdx = idx;
      setItemSelected(item, selCb.checked);
    });

    // Hover preview for videos in hover mode
    if (item.media_kind === "video") {
      const poster = card.querySelector(".video-poster");
      if (poster?.dataset.videoHover === "1") {
        let hoverTimer = null;
        card.addEventListener("mouseenter", () => {
          clearTimeout(hoverTimer);
          hoverTimer = setTimeout(() => {
            if (state.lightboxIndex < 0) startInlineVideo(poster);
          }, 160);
        });
        card.addEventListener("mouseleave", () => {
          clearTimeout(hoverTimer);
          stopInlineVideo(poster);
        });
      }
    }

    // Hover preview for GIFs in hover mode
    if (gifHoverSrc) {
      const img = card.querySelector(".gif-cover-img");
      const pill = card.querySelector(".gif-paused-pill");
      let gifTimer = null;
      card.addEventListener("mouseenter", () => {
        clearTimeout(gifTimer);
        gifTimer = setTimeout(() => {
          if (img) img.src = gifHoverSrc;
          if (pill) pill.style.display = "none";
        }, 120);
      });
      card.addEventListener("mouseleave", () => {
        clearTimeout(gifTimer);
        if (img) img.src = thumbUrl;
        if (pill) pill.style.display = "";
      });
    }

    // Inline audio play button
    if (item.media_kind === "audio") {
      const playBtn = card.querySelector(".audio-play-btn");
      playBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleGridAudioPlay(item, card);
      });
    }

    const srcEl = card.querySelector("[data-jump-src]");
    if (srcEl && item.sources?.length) {
      srcEl.addEventListener("click", (e) => {
        e.stopPropagation();
        jumpToSourceChat(item.sources[0]);
      });
    }
    card.addEventListener("click", () => openLightbox(idx));
    return card;
  }

  function shouldShowSourceStrip(v) {
    if (!state.overview?.chat_ready || !v) return false;
    if (v.kind === "disk" || v.kind === "multi_months") return true;
    if (v.kind === "multi_chats") {
      const chatKeys = new Set([
        ...(v.wholeChats || []),
        ...(v.chatMonths || []).map((t) => t.split("|")[0]),
      ]);
      return chatKeys.size > 1;
    }
    return false;
  }

  function rerenderLoadedGallery() {
    const grid = document.getElementById("galleryGrid");
    const v = state.activeView;
    if (!grid || !v || !state.gallery.items.length) return;
    const showSourceStrip = shouldShowSourceStrip(v);
    teardownMediaElements(grid);
    grid.innerHTML = "";
    const frag = document.createDocumentFragment();
    state.gallery.items.forEach((item, idx) => {
      frag.appendChild(createMediaCardElement(item, idx, showSourceStrip));
    });
    grid.appendChild(frag);
    setupVideoObserver();
  }

  async function loadGallery(append) {
    const v = state.activeView;
    const grid = document.getElementById("galleryGrid");
    const footer = document.getElementById("galleryFooter");
    const scrollEl = document.getElementById("galleryScroll");
    if (!v) return;

    if (append && state.gallery.loading) return;

    if (!append) {
      gallerySeq += 1;
      state.lastPickedIdx = -1;
      disconnectGalleryObserver();
      if (galleryAbort) {
        galleryAbort.abort();
        galleryAbort = null;
      }
      teardownMediaElements(grid);
      state.gallery.offset = 0;
      if (scrollEl) scrollEl.scrollTop = 0;
      grid.innerHTML = `<div class="empty-hint" style="grid-column:1/-1">正在读取媒体文件...</div>`;
      footer.innerHTML = "";
    }
    const reqSeq = gallerySeq;

    const foldersList = getGalleryFoldersList();
    if (foldersList.length === 0) {
      disconnectGalleryObserver();
      grid.innerHTML = `<div class="empty-hint" style="grid-column:1/-1">请至少勾选一个媒体类型（Pic / Video / Emoji / File / Ptt）。</div>`;
      footer.innerHTML = "";
      return;
    }

    let monthParam = "All";
    let monthChatsParam = "";
    let chatsParam = "";
    let chatMonthsParam = "";
    if (v.kind === "disk") {
      monthParam = v.id;
    } else if (v.kind === "multi_months") {
      monthParam = (v.wholeMonths || []).join(",");
      monthChatsParam = (v.monthChats || []).join(",");
    } else if (v.kind === "multi_chats") {
      chatsParam = (v.wholeChats || []).join(",");
      chatMonthsParam = (v.chatMonths || []).join(",");
    } else {
      monthParam = getEffectiveMonthParam();
      if (monthParam === "__NONE__") {
        disconnectGalleryObserver();
        grid.innerHTML = `<div class="empty-hint" style="grid-column:1/-1">未勾选任何月份，请在右上角「月份」多选框中选择月份。</div>`;
        footer.innerHTML = "";
        return;
      }
    }

    const params = new URLSearchParams({
      kind: v.kind,
      id: v.id || "",
      folder: foldersList.join(","),
      month: monthParam,
      month_chats: monthChatsParam,
      chats: chatsParam,
      chat_months: chatMonthsParam,
      variant: state.gallery.variant,
      sort: state.gallery.sort,
      offset: String(state.gallery.offset),
      limit: String(state.gallery.limit),
      collapse: state.settings.collapseDuplicates ? "1" : "0",
    });

    const controller = new AbortController();
    if (!append) galleryAbort = controller;
    state.gallery.loading = true;
    if (append) {
      const stEl = document.querySelector("#gallerySentinel .sentinel-text");
      if (stEl) stEl.textContent = `正在自动加载更多（已显示 ${state.gallery.items.length} / ${state.gallery.total.toLocaleString()} 项）...`;
    }

    try {
      const data = await apiGet(`/api/chat-media?${params}`, controller.signal);
      if (reqSeq !== gallerySeq) return;
      state.gallery.total = data.total;
      state.gallery.totalBytes = data.total_bytes;
      state.gallery.uniqueBytes = data.unique_bytes;

      if (!append) {
        renderInspectorActions();
        state.gallery.items = data.items || [];
        updateGalleryFolderBadges(data.folder_counts);
        const dupLbl = document.getElementById("collapseDupsLabel");
        if (dupLbl) {
          const hidden = Number(data.collapsed_hidden || 0);
          dupLbl.textContent = (state.settings.collapseDuplicates && hidden > 0)
            ? `合并重复 (-${hidden})`
            : "合并重复显示";
        }
        if (v.kind !== "disk" && v.kind !== "multi_months" && v.kind !== "multi_chats") {
          state.gallery.monthStats = data.month_stats || [];
          renderMonthPicker();
        }
        teardownMediaElements(grid);
        grid.innerHTML = "";
      } else {
        state.gallery.items = state.gallery.items.concat(data.items || []);
      }

      if (!state.gallery.items.length) {
        disconnectGalleryObserver();
        grid.innerHTML = `<div class="empty-hint" style="grid-column:1/-1">当前筛选条件下没有媒体文件。</div>`;
        footer.innerHTML = "";
        return;
      }

      const showSourceStrip = shouldShowSourceStrip(v);
      const startIdx = append ? state.gallery.items.length - (data.items || []).length : 0;
      const frag = document.createDocumentFragment();
      (data.items || []).forEach((item, i) => {
        frag.appendChild(createMediaCardElement(item, startIdx + i, showSourceStrip));
      });
      grid.appendChild(frag);
      setupVideoObserver();

      const loaded = state.gallery.items.length;
      const hiddenNote = (state.settings.collapseDuplicates && Number(data.collapsed_hidden || 0) > 0)
        ? ` · 已折叠 ${Number(data.collapsed_hidden).toLocaleString()} 份重复副本`
        : "";
      if (loaded < state.gallery.total) {
        footer.innerHTML = `
          <div class="gallery-sentinel" id="gallerySentinel">
            <span class="sentinel-text">向下滑动自动加载更多（已显示 ${loaded} / ${state.gallery.total.toLocaleString()} 项 · 共 ${fmtBytes(state.gallery.totalBytes)}${hiddenNote}）</span>
            <button class="btn btn-mini" id="loadMoreBtn" type="button">立即加载</button>
          </div>`;
        document.getElementById("loadMoreBtn").onclick = () => {
          if (state.gallery.loading) return;
          state.gallery.offset = state.gallery.items.length;
          loadGallery(true);
        };
        setupGalleryObserver();
      } else {
        disconnectGalleryObserver();
        footer.innerHTML = `<span class="empty-hint" style="padding:8px">已显示全部 ${state.gallery.total.toLocaleString()} 项（合计 ${fmtBytes(state.gallery.totalBytes)}${hiddenNote}）</span>`;
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (!append) {
        grid.innerHTML = `<div class="empty-hint" style="grid-column:1/-1">读取失败：${escapeHtml(err.message)}</div>`;
      } else {
        showToast(`加载更多失败：${err.message}`);
      }
    } finally {
      if (!append && galleryAbort === controller) galleryAbort = null;
      if (reqSeq === gallerySeq) state.gallery.loading = false;
    }
  }

  /* ==================== Lightbox & Modals ==================== */
  function updateLightboxSelectBtn() {
    const btn = document.getElementById("lbToggleSelectBtn");
    if (!btn || state.lightboxIndex < 0) return;
    const item = state.gallery.items[state.lightboxIndex];
    if (!item) return;
    const st = getItemSelectionState(item);
    btn.classList.toggle("is-selected", st === "red");
    btn.classList.toggle("is-selected-gold", st === "gold");
    btn.classList.toggle("is-protected", st === "protected");
    btn.classList.toggle("is-shielded", st === "shielded");
    btn.disabled = st === "shielded";
    btn.textContent = st === "shielded"
      ? "🛡 关联会话已保护（不可删）"
      : st === "gold"
        ? "✦ 已标记清理（含共用）"
        : st === "red"
          ? "☑ 已标记待删"
          : st === "protected"
            ? "🔒 共用受保护 · 强选清理"
            : "☐ 标记删除";
  }

  function openLightbox(idx) {
    if (idx < 0 || idx >= state.gallery.items.length) return;
    state.lightboxIndex = idx;
    const item = state.gallery.items[idx];
    const lb = document.getElementById("lightbox");
    const stage = document.getElementById("lbStage");
    const meta = document.getElementById("lbMeta");
    const sourcesEl = document.getElementById("lbSources");
    const url = `/api/media?rel=${encodeURIComponent(item.rel)}`;

    stopGridAudio();
    stopAllInlineVideos();
    teardownMediaElements(stage);

    if (item.media_kind === "image") {
      stage.innerHTML = `<img src="${url}" alt="${escapeHtml(item.name)}" />`;
    } else if (item.media_kind === "video") {
      const auto = shouldLightboxAutoplayVideo(item.bytes);
      stage.innerHTML = `<video controls ${auto ? "autoplay" : ""} preload="${auto ? "auto" : "metadata"}" poster="${url}&thumb=1" src="${url}"></video>`;
    } else if (item.media_kind === "audio") {
      const audioUrl = `/api/audio?rel=${encodeURIComponent(item.rel)}`;
      const auto = Boolean(state.settings.audioAutoplay);
      stage.innerHTML = `
        <div class="lb-audio-card">
          <div class="lb-audio-icon" aria-hidden="true">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/>
              <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
              <line x1="12" x2="12" y1="19" y2="22"/>
            </svg>
          </div>
          <div class="lb-audio-title">${escapeHtml(item.rel)}</div>
          <div class="lb-audio-sub" id="lbAudioStatus">正在解码语音文件（支持 QQ SILK v3 / AMR / MP3 / WAV）...</div>
          <audio class="lb-audio-el" id="lbAudioEl" controls ${auto ? "autoplay" : ""} preload="auto" src="${audioUrl}"></audio>
          <div class="lb-audio-actions">
            <a class="btn btn-primary" href="${audioUrl}&download=1">导出可播音频</a>
            <a class="btn btn-subtle" href="${url}" target="_blank">下载原始文件</a>
          </div>
        </div>`;
      const aud = document.getElementById("lbAudioEl");
      const stEl = document.getElementById("lbAudioStatus");
      aud?.addEventListener("loadedmetadata", () => {
        if (stEl) {
          const durTxt = Number.isFinite(aud.duration) ? `时长 ${fmtClock(aud.duration)} · ` : "";
          stEl.textContent = `${durTxt}解码就绪，支持自由拖动进度条`;
        }
      });
      aud?.addEventListener("error", async () => {
        if (!stEl) return;
        try {
          const r = await fetch(audioUrl);
          const d = await r.json();
          stEl.textContent = d.error || "音频解码失败，请尝试下载原文件。";
        } catch {
          stEl.textContent = "音频解码失败或文件已损坏。";
        }
      });
    } else {
      stage.innerHTML = `<div style="color:#fff;text-align:center"><p>${escapeHtml(item.rel)}</p><a class="btn btn-primary" href="${url}" target="_blank">下载 / 打开文件</a></div>`;
    }

    const dispRel = item.rel.startsWith("__legacy__/") ? `[老QQ] ${item.rel.slice("__legacy__/".length)}` : item.rel;
    const shareTxt = item.shared_count > 1 ? ` · 🔒 被 ${item.shared_count} 个会话共用` : "";
    const foldTxt = (item.collapsed_count || 1) > 1 ? ` · ${item.collapsed_hardlinked ? "🔗 硬链接合并" : "已折叠"} ${item.collapsed_count} 份副本` : "";
    const extBadge = (item.real_ext || item.ext) ? ` · ${(item.real_ext || item.ext).replace(/^\./, "").toUpperCase()}` : "";
    meta.textContent = `${dispRel} · ${fmtBytes(item.bytes)}${extBadge} · ${fmtDate(item.mtime)}${shareTxt}${foldTxt}`;

    if (state.overview?.chat_ready) {
      const srcs = item.sources || [];
      const srcTotal = item.sources_total || srcs.length;
      sourcesEl.classList.remove("hidden");
      if (srcs.length > 0) {
        const chipsHtml = srcs.map((s, si) => `
          <button class="lb-source-chip" data-src-idx="${si}" type="button" title="点击跳转到该会话">
            <span class="subchat-tag ${s.kind}">${s.kind === "group" ? "群" : "友"}</span>
            <span>${escapeHtml(s.name)}</span>
          </button>`).join("");
        const extra = srcTotal > srcs.length ? `<span class="lb-source-label">等共 ${srcTotal} 个会话</span>` : "";
        sourcesEl.innerHTML = `<span class="lb-source-label">来源：</span>${chipsHtml}${extra}`;
        sourcesEl.querySelectorAll(".lb-source-chip").forEach((btn) => {
          btn.addEventListener("click", () => {
            const s = srcs[Number(btn.dataset.srcIdx)];
            if (s) jumpToSourceChat(s);
          });
        });
      } else if (item.source === "qq9") {
        sourcesEl.innerHTML = `<span class="lb-source-label">来源：</span><span class="lb-source-chip is-static"><span class="subchat-tag legacy_unmatched">旧</span><span>老 QQ 9.x 历史文件（未在现存 nt_msg.db 中找到引用）</span></span>`;
      } else {
        sourcesEl.innerHTML = `<span class="lb-source-label">来源：</span><span class="lb-source-chip is-static"><span class="subchat-tag orphan">孤</span><span>未被现存消息引用（QQNT 孤儿文件）</span></span>`;
      }
    } else {
      sourcesEl.classList.add("hidden");
      sourcesEl.innerHTML = "";
    }

    document.getElementById("lbCopyPathBtn").onclick = () => {
      const baseNtqq = state.overview?.snapshot?.ntqq || document.getElementById("ntqqPathLabel").textContent;
      let full = "";
      if (item.rel.startsWith("__legacy__/")) {
        const parentDir = baseNtqq.replace(/[\\/]nt_qq[\\/]?$/i, "");
        full = `${parentDir}\\${item.rel.slice("__legacy__/".length).replaceAll("/", "\\")}`;
      } else {
        full = `${baseNtqq}\\nt_data\\${item.rel.replaceAll("/", "\\")}`;
      }
      navigator.clipboard?.writeText(full);
      showToast("已复制文件完整路径");
    };
    document.getElementById("lbToggleSelectBtn").onclick = () => {
      setItemSelected(item, !isItemSelected(item));
    };
    updateLightboxSelectBtn();
    lb.classList.remove("hidden");
  }

  function closeLightbox() {
    const stage = document.getElementById("lbStage");
    teardownMediaElements(stage);
    document.getElementById("lightbox").classList.add("hidden");
    stage.innerHTML = "";
    state.lightboxIndex = -1;
    setupVideoObserver();
  }

  function openModal(id) { document.getElementById(id).classList.remove("hidden"); }
  function closeModal(id) {
    if (id === "workSetupModal") {
      closeWorkSetup();
      return;
    }
    if (id === "guideModal" && guideForcedLocked) {
      return;
    }
    document.getElementById(id).classList.add("hidden");
  }

  function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    updateSelectionDock();
    return loadSidebar();
  }

  async function runAnalyze() {
    const key = document.getElementById("passphraseInput").value.trim();
    const hmac = document.getElementById("hmacSelect").value;
    const errBox = document.getElementById("analyzeErrorBox");
    const logBox = document.getElementById("analyzeLogBox");
    const btn = document.getElementById("startAnalyzeBtn");
    errBox.classList.add("hidden");

    if (key.length !== 16) {
      errBox.textContent = "密钥长度必须为 16 位字符。";
      errBox.classList.remove("hidden");
      return;
    }
    btn.disabled = true;
    logBox.classList.remove("hidden");
    logBox.textContent = "正在提交分析任务...\n";

    try {
      await apiPost("/api/analyze", { key, hmac });
      document.getElementById("passphraseInput").value = "";
      pollAnalyzeJob();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
      btn.disabled = false;
    }
  }

  async function pollAnalyzeJob() {
    clearTimeout(state.analyzeTimer);
    try {
      const st = await apiGet("/api/status");
      updateQqStatus(Boolean(st.qq_running));
      const job = st.analyze_job || {};
      const logBox = document.getElementById("analyzeLogBox");
      const errBox = document.getElementById("analyzeErrorBox");
      const btn = document.getElementById("startAnalyzeBtn");
      if (job.logs?.length) {
        logBox.textContent = job.logs.join("\n");
        logBox.scrollTop = logBox.scrollHeight;
      }
      if (job.running) {
        state.analyzeTimer = setTimeout(pollAnalyzeJob, 1200);
        return;
      }
      btn.disabled = false;
      if (job.status === "done") {
        showToast("数据库解密与会话对齐完成！");
        state.monthChatsCache.clear();
        state.chatMonthsCache.clear();
        await initData();
        switchTab("groups");
        setTimeout(() => closeModal("analyzeModal"), 600);
      } else if (job.status === "failed") {
        errBox.textContent = job.error || "分析失败，请确认密钥与 QQ 已关闭。";
        errBox.classList.remove("hidden");
      }
    } catch (err) {
      state.analyzeTimer = setTimeout(pollAnalyzeJob, 2000);
    }
  }

  function renderPlanModal(res) {
    planModalDone = false;
    document.getElementById("planErrorBox").classList.add("hidden");
    document.getElementById("planSuccessBox").classList.add("hidden");
    const cancelBtn = document.getElementById("planCancelBtn");
    if (cancelBtn) cancelBtn.classList.remove("hidden");
    const confirmBtn = document.getElementById("confirmDeleteBtn");
    confirmBtn.className = "btn btn-danger";
    confirmBtn.textContent = "确认执行物理删除";
    confirmBtn.disabled = res.file_count === 0 || state.qqRunning;

    const hasShielded = (res.shielded_files || 0) > 0;
    const thirdTile = hasShielded
      ? `<div class="stat-tile is-shield"><span>🛡 已保护完整会话跳过</span><strong>${res.shielded_files.toLocaleString()} 项 · ${fmtBytes(res.shielded_bytes || 0)}</strong></div>`
      : res.plan_kind === "orphans"
        ? `<div class="stat-tile"><span>清理模式</span><strong>孤儿未引用</strong></div>`
        : res.plan_kind === "months" && !res.protected_shared_md5s
          ? `<div class="stat-tile"><span>清理模式</span><strong>按月筛选</strong></div>`
          : `<div class="stat-tile"><span>已自动保护共用 MD5</span><strong>${(res.protected_shared_md5s || 0).toLocaleString()} 个</strong></div>`;

    const hasForcedGold = (res.forced_shared_files || 0) > 0;
    const goldTile = hasForcedGold
      ? `<div class="stat-tile is-gold"><span>✦ 含跨会话共用（金色强制）</span><strong>${res.forced_shared_files.toLocaleString()} 项 · ${fmtBytes(res.forced_shared_bytes || 0)}</strong></div>`
      : "";

    const statsEl = document.getElementById("planStats");
    statsEl.classList.toggle("has-4", hasForcedGold);
    statsEl.innerHTML = `
      <div class="stat-tile"><span>预计删除文件</span><strong>${res.file_count.toLocaleString()} 个</strong></div>
      <div class="stat-tile"><span>预计释放空间</span><strong>${fmtBytes(res.total_bytes)}</strong></div>
      ${thirdTile}
      ${goldTile}`;

    const bannerEl = document.getElementById("planProtectBanner");
    bannerEl.classList.toggle("is-gold-warn", hasForcedGold);
    bannerEl.classList.toggle("info", !hasForcedGold);
    bannerEl.textContent = res.banner ||
      `安全校验通过：已跳过 ${(res.protected_shared_md5s || 0).toLocaleString()} 个被其他未选中群聊/好友引用的共享 MD5 文件，不会影响其他会话显示，且绝不触碰文字数据库。`;
    document.getElementById("planCsvPath").textContent = res.csv_path;

    const tbody = document.getElementById("planTableBody");
    if (!res.sample.length) {
      tbody.innerHTML = `<tr><td colspan="4" class="empty-hint">当前筛选范围内没有可删除的文件。</td></tr>`;
    } else {
      tbody.innerHTML = res.sample.map((s) => {
        const dispRel = s.rel.startsWith("__legacy__/") ? `[老QQ] ${s.rel.slice("__legacy__/".length)}` : s.rel;
        const folderLabel = s.source === "qq9" ? `${s.folder} (QQ9)` : s.folder;
        return `
        <tr>
          <td>${s.is_image ? `<img class="plan-mini-img" loading="lazy" src="/api/media?rel=${encodeURIComponent(s.rel)}&thumb=1" />` : "—"}</td>
          <td>${escapeHtml(folderLabel)}</td>
          <td style="font-family:var(--font-mono);font-size:11px;word-break:break-all">${escapeHtml(dispRel)}</td>
          <td class="num">${fmtBytes(s.bytes)}</td>
        </tr>`;
      }).join("");
    }
    openModal("planModal");
  }

  async function openMediaPlanPreview(payload, triggerBtn) {
    const oldText = triggerBtn ? triggerBtn.textContent : "";
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "正在生成预览...";
    }
    try {
      const res = await apiPost("/api/plan-media", payload);
      renderPlanModal(res);
    } catch (err) {
      showToast(`生成计划失败：${err.message}`);
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = oldText;
      }
    }
  }

  async function openPlanPreview() {
    const btn = document.getElementById("generatePlanBtn");
    const items = Array.from(state.planItems.values()).map((it) => it.payload);
    if (!items.length) {
      showToast("清理计划为空，请先加入至少一项。");
      return;
    }
    btn.disabled = true;
    btn.textContent = "正在计算统一安全计划...";

    try {
      const res = await apiPost("/api/plan-unified", {
        items,
        exclude_rels: Array.from(state.excludedFiles.keys()),
        protected_chats: Array.from(state.protectedChats.keys()),
      });
      document.getElementById("planCartPopover").classList.add("hidden");
      renderPlanModal(res);
    } catch (err) {
      showToast(`生成计划失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = "生成清理预览 (Dry-Run)";
    }
  }

  async function applyDelete() {
    const btn = document.getElementById("confirmDeleteBtn");
    const cancelBtn = document.getElementById("planCancelBtn");
    const errBox = document.getElementById("planErrorBox");
    const okBox = document.getElementById("planSuccessBox");
    errBox.classList.add("hidden");
    okBox.classList.add("hidden");
    btn.disabled = true;
    btn.textContent = "正在安全删除...";
    try {
      const res = await apiPost("/api/delete", { confirm: true });
      const incTag = res.incremental_updated ? "（已实时减量更新索引）" : "";
      okBox.textContent = `清理完成！已删除 ${res.deleted_files.toLocaleString()} 个文件，共释放 ${fmtBytes(res.deleted_bytes)}${incTag}。审计日志：${res.log_path}`;
      okBox.classList.remove("hidden");
      planModalDone = true;
      if (cancelBtn) cancelBtn.classList.add("hidden");
      btn.className = "btn btn-primary";
      btn.textContent = "确认";
      btn.disabled = false;

      state.planItems.clear();
      state.planImpact = null;
      state.protectedChats.clear();
      state.pickedFiles.clear();
      state.excludedFiles.clear();
      state.selectedChats.clear();
      state.viewedChats.clear();
      state.viewedChatMonths.clear();
      state.chatMonthsCache.clear();
      state.selectedMonths.clear();
      state.selectedMonthChats.clear();
      state.monthChatsCache.clear();
      updateSelectionDock();
      await initData();
      if (state.activeView) await loadGallery(false);
      showToast(`已释放 ${fmtBytes(res.deleted_bytes)}${incTag}`);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
      btn.disabled = false;
      btn.textContent = "确认执行物理删除";
    }
  }

  function renderIndexProgress(prog) {
    const box = document.getElementById("indexProgressBox");
    const bar = document.getElementById("storageBar");
    const legend = document.getElementById("categoryLegend");
    const stageEl = document.getElementById("indexProgressStage");
    const pctEl = document.getElementById("indexProgressPct");
    const fillEl = document.getElementById("indexProgressFill");
    const detailEl = document.getElementById("indexProgressDetail");

    const pct = Math.max(0, Math.min(100, Number(prog?.percent || 0)));
    const elapsed = Number(prog?.elapsed_sec || 0);
    const stage = prog?.stage_label || "正在建立索引...";
    const detail = prog?.detail || "正在扫描本地目录与对齐聊天记录...";

    box?.classList.remove("hidden");
    bar?.classList.add("hidden");
    legend?.classList.add("hidden");

    if (stageEl) stageEl.textContent = stage;
    if (pctEl) pctEl.textContent = `${pct.toFixed(0)}%${elapsed > 0 ? ` · ${elapsed.toFixed(1)}s` : ""}`;
    if (fillEl) fillEl.style.width = `${Math.max(2, pct).toFixed(1)}%`;
    if (detailEl) detailEl.textContent = detail;

    if (prog?.bytes_scanned > 0) {
      document.getElementById("totalBytesLabel").textContent = fmtBytes(prog.bytes_scanned);
    }
    if (prog?.files_scanned > 0) {
      document.getElementById("totalFilesLabel").textContent = prog.phase === "chat"
        ? `${prog.files_scanned.toLocaleString()} 个文件 · 正在对齐会话引用...`
        : `已扫描 ${prog.files_scanned.toLocaleString()} 个文件...`;
    }

    const listEl = document.getElementById("sidebarList");
    if (listEl && (!state.overview || prog?.phase !== "ready")) {
      listEl.innerHTML = `
        <div class="sidebar-progress-card">
          <strong>正在建立本地索引 <span>${pct.toFixed(0)}%</span></strong>
          <div class="index-progress-track"><div class="index-progress-fill" style="width:${Math.max(2, pct).toFixed(1)}%"></div></div>
          <div>${escapeHtml(stage)}</div>
          <div style="font-size:11px;color:var(--text-3);font-variant-numeric:tabular-nums">${escapeHtml(detail)}</div>
        </div>`;
    }
  }

  function hideIndexProgress() {
    document.getElementById("indexProgressBox")?.classList.add("hidden");
    document.getElementById("storageBar")?.classList.remove("hidden");
    document.getElementById("categoryLegend")?.classList.remove("hidden");
  }

  async function waitForIndexReady() {
    while (true) {
      const prog = await apiGet("/api/index-progress");
      if (prog.phase === "ready") {
        hideIndexProgress();
        return prog;
      }
      if (prog.phase === "error") {
        hideIndexProgress();
        throw new Error(prog.error || "索引构建失败");
      }
      renderIndexProgress(prog);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  async function initData() {
    const st = await apiGet("/api/status");
    state.workPath = st.work || "";
    document.getElementById("ntqqPathLabel").textContent = st.ntqq;
    const workEl = document.getElementById("workPathLabel");
    if (workEl && st.work) workEl.textContent = st.work;
    updateQqStatus(Boolean(st.qq_running));
    loadAccounts().catch(() => {});

    if (!st.index_progress || st.index_progress.phase !== "ready") {
      if (st.index_progress) renderIndexProgress(st.index_progress);
      await waitForIndexReady();
    } else {
      hideIndexProgress();
    }

    const ov = await apiGet("/api/overview");
    renderOverview(ov);

    if (!ov.chat_ready && state.tab === "groups") {
      switchTab("months");
    } else {
      await loadSidebar();
    }
  }

  /* ==================== Event Bindings ==================== */
  document.querySelectorAll(".seg-btn").forEach((b) => {
    b.addEventListener("click", () => switchTab(b.dataset.tab));
  });

  let searchTimer = null;
  document.getElementById("chatSearchInput").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadSidebar, 180);
  });
  document.getElementById("chatSortSelect").addEventListener("change", loadSidebar);
  document.querySelectorAll("#cleanupFolderChips input").forEach((cb) => {
    cb.addEventListener("change", () => {
      updateSelectionDock();
      if (state.tab === "groups" || state.tab === "friends") {
        loadSidebar().then(() => {
          const toReload = state.chats.filter((c) => state.expandedChats.has(`${c.kind}:${c.id}`));
          if (toReload.length) Promise.all(toReload.map((c) => loadChatSubMonths(c))).then(renderChatList);
        });
      } else if (state.tab === "months") {
        Promise.all(Array.from(state.expandedMonths).map((m) => loadMonthSubChats(m))).then(renderMonthsTree);
      }
    });
  });

  /* ==================== Batch Range Picker (Top/Bottom N) ==================== */
  let batchDir = "top"; // "top" | "bottom"

  function getBatchSourceList() {
    if (state.tab === "months") return state.overview?.months || [];
    if (state.tab === "groups" || state.tab === "friends") return state.chats || [];
    return [];
  }

  function getBatchTargetSlice() {
    const list = getBatchSourceList();
    if (!list.length) return [];
    const rawVal = parseInt(document.getElementById("batchCountInput").value, 10);
    const n = Math.max(1, Math.min(list.length, Number.isFinite(rawVal) ? rawVal : 1));
    return batchDir === "bottom" ? list.slice(-n) : list.slice(0, n);
  }

  function updateBatchPreview() {
    const list = getBatchSourceList();
    const totalEl = document.getElementById("batchPopTotal");
    const previewEl = document.getElementById("batchPreviewText");
    const goldWrap = document.getElementById("batchGoldWrap");
    const goldCb = document.getElementById("batchIncludeSharedCb");
    const noun = state.tab === "months" ? "个月份" : state.tab === "friends" ? "位好友" : "个群聊";
    if (totalEl) totalEl.textContent = `当前列表共 ${list.length} ${noun}`;
    if (goldWrap) goldWrap.classList.toggle("hidden", state.tab === "months");

    const topBtn = document.querySelector('#batchDirSeg .batch-dir-btn[data-dir="top"]');
    const botBtn = document.querySelector('#batchDirSeg .batch-dir-btn[data-dir="bottom"]');
    if (topBtn && botBtn) {
      topBtn.textContent = state.tab === "months" ? "从新到旧（最近 N 个月）" : "从前往后（前 N 项）";
      botBtn.textContent = state.tab === "months" ? "从旧到新（最早 N 个月）" : "从后往前（后 N 项）";
    }

    if (!list.length) {
      if (previewEl) previewEl.textContent = "当前列表为空";
      return;
    }
    const slice = getBatchTargetSlice();
    const dirLabel = batchDir === "bottom"
      ? (state.tab === "months" ? "最早" : "末尾")
      : (state.tab === "months" ? "最近" : "前");
    if (state.tab === "months") {
      const sbFolders = getSidebarFolders();
      const effFolders = sbFolders.length ? sbFolders : ALL_FOLDERS;
      let sumB = 0;
      slice.forEach((m) => effFolders.forEach((f) => { sumB += m[f] || 0; }));
      const rangeTxt = slice.length > 1 ? `（${slice[0].month} ~ ${slice[slice.length - 1].month}）` : `（${slice[0].month}）`;
      previewEl.textContent = `将选中${dirLabel} ${slice.length} 个月 ${rangeTxt} · 所选类型合计约 ${fmtBytes(sumB)}`;
    } else {
      let sumB = 0;
      let uniqB = 0;
      slice.forEach((c) => { sumB += c.bytes || 0; uniqB += c.unique_bytes || 0; });
      const wantGold = Boolean(goldCb?.checked);
      previewEl.textContent = wantGold
        ? `将选中${dirLabel} ${slice.length} ${noun} · ✦ 金色含跨会话共用合计 ${fmtBytes(sumB)}`
        : `将选中${dirLabel} ${slice.length} ${noun} · 合计 ${fmtBytes(sumB)}（独享可释放 ${fmtBytes(uniqB)}）`;
    }
  }

  document.getElementById("batchSelectBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    const pop = document.getElementById("batchSelectPopover");
    const willOpen = pop.classList.contains("hidden");
    document.getElementById("monthPickerPopover").classList.add("hidden");
    document.getElementById("planCartPopover").classList.add("hidden");
    pop.classList.toggle("hidden", !willOpen);
    if (willOpen) updateBatchPreview();
  });
  document.getElementById("batchSelectPopover").addEventListener("click", (e) => e.stopPropagation());

  document.querySelectorAll("#batchDirSeg .batch-dir-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      batchDir = btn.dataset.dir;
      document.querySelectorAll("#batchDirSeg .batch-dir-btn").forEach((b) => b.classList.toggle("active", b === btn));
      updateBatchPreview();
    });
  });

  document.getElementById("batchCountInput").addEventListener("input", updateBatchPreview);
  document.getElementById("batchIncludeSharedCb")?.addEventListener("change", updateBatchPreview);
  document.querySelectorAll(".batch-preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const list = getBatchSourceList();
      const val = btn.dataset.n === "all" ? Math.max(1, list.length) : Number(btn.dataset.n);
      document.getElementById("batchCountInput").value = String(val);
      updateBatchPreview();
    });
  });

  document.getElementById("batchApplyDelBtn").addEventListener("click", () => {
    const slice = getBatchTargetSlice();
    if (!slice.length) return;
    const sbFolders = getSidebarFolders();
    const effFolders = sbFolders.length ? sbFolders : ALL_FOLDERS.slice();
    state.gallery.folders = new Set(effFolders);
    syncGalleryFolderCheckboxes();

    if (state.tab === "months") {
      slice.forEach((m) => {
        clearMonthDeletePlans(m.month);
        const entry = makeMonthPlanEntry(m.month, m, effFolders);
        state.planItems.set(entry.key, entry);
        clearExclusionsForPayload(entry.payload);
      });
      pruneRedundantManualPicks();
      renderMonthsTree();
    } else {
      const wantGold = Boolean(document.getElementById("batchIncludeSharedCb")?.checked);
      const runBatchChats = () => {
        slice.forEach((c) => {
          setChatDeleteScope(c, null, effFolders, wantGold);
        });
        pruneRedundantManualPicks();
        if (slice[0]) {
          if (state.activeView?.kind === slice[0].kind && state.activeView?.id === slice[0].id) {
            loadGallery(false);
          } else {
            openChatView(slice[0]);
          }
        }
        renderChatList();
        syncVisibleCardSelections();
        updateSelectionDock();
        renderInspectorActions();
        document.getElementById("batchSelectPopover").classList.add("hidden");
        showToast(wantGold
          ? `✦ 已将${batchDir === "bottom" ? "末尾" : "前"} ${slice.length} 项以金色模式（含跨会话共用）加入清理`
          : `已将${batchDir === "bottom" ? "末尾" : "前"} ${slice.length} 项加入清理计划`);
      };
      if (wantGold) {
        document.getElementById("batchSelectPopover").classList.add("hidden");
        guardFirstGoldAction(runBatchChats);
      } else {
        runBatchChats();
      }
      return;
    }
    syncVisibleCardSelections();
    updateSelectionDock();
    renderInspectorActions();
    document.getElementById("batchSelectPopover").classList.add("hidden");
    const wantGoldToast = state.tab !== "months" && Boolean(document.getElementById("batchIncludeSharedCb")?.checked);
    showToast(wantGoldToast
      ? `✦ 已将${batchDir === "bottom" ? "末尾" : "前"} ${slice.length} 项以金色模式（含跨会话共用）加入清理`
      : `已将${batchDir === "bottom" ? "末尾" : "前"} ${slice.length} 项加入清理计划`);
  });

  document.getElementById("batchCancelDelBtn").addEventListener("click", () => {
    const slice = getBatchTargetSlice();
    if (!slice.length) return;
    if (state.tab === "months") {
      slice.forEach((m) => clearMonthDeletePlans(m.month));
      renderMonthsTree();
    } else {
      slice.forEach((c) => clearChatDeletePlans(c.kind, c.id));
      renderChatList();
    }
    syncVisibleCardSelections();
    updateSelectionDock();
    renderInspectorActions();
    document.getElementById("batchSelectPopover").classList.add("hidden");
    showToast(`已取消这 ${slice.length} 项的待删标记`);
  });

  document.getElementById("batchApplyViewBtn").addEventListener("click", () => {
    const slice = getBatchTargetSlice();
    if (!slice.length) return;
    if (state.tab === "months") {
      state.selectedMonths.clear();
      state.selectedMonthChats.clear();
      slice.forEach((m) => state.selectedMonths.set(m.month, m));
      applyMonthsMultiView(slice[0]);
      renderMonthsTree();
    } else {
      const expectedKind = state.tab === "friends" ? "friend" : "group";
      for (const k of Array.from(state.viewedChats.keys())) {
        if (k.startsWith(`${expectedKind}:`)) state.viewedChats.delete(k);
      }
      for (const k of Array.from(state.viewedChatMonths.keys())) {
        if (k.startsWith(`${expectedKind}:`)) state.viewedChatMonths.delete(k);
      }
      slice.forEach((c) => state.viewedChats.set(`${c.kind}:${c.id}`, c));
      applyChatsMultiView(slice[0]);
      renderChatList();
    }
    document.getElementById("batchSelectPopover").classList.add("hidden");
    showToast(`已在右侧联合展示这 ${slice.length} 项`);
  });

  document.getElementById("clearSelectionBtn").addEventListener("click", () => {
    state.planItems.clear();
    state.planImpact = null;
    state.protectedChats.clear();
    state.pickedFiles.clear();
    state.excludedFiles.clear();
    state.selectedChats.clear();
    if (state.tab === "groups" || state.tab === "friends") renderChatList();
    else if (state.tab === "months") renderMonthsTree();
    else if (state.tab === "legacy") renderLegacySidebar();
    syncVisibleCardSelections();
    updateSelectionDock();
    renderInspectorActions();
    showToast("已清空清理计划与保护锁");
  });

  const legacyToggleCb = document.getElementById("legacyToggleCb");
  if (legacyToggleCb) {
    legacyToggleCb.addEventListener("change", async () => {
      const enabled = legacyToggleCb.checked;
      legacyToggleCb.disabled = true;
      showToast(enabled ? "正在开启并扫描老 QQ 9.x 媒体..." : "正在关闭老 QQ 9.x 媒体并重建索引...");
      try {
        const res = await apiPost("/api/toggle-legacy", { enabled, async: true });
        state.monthChatsCache.clear();
        state.chatMonthsCache.clear();
        state.planItems.clear();
        state.planImpact = null;
        state.protectedChats.clear();
        state.pickedFiles.clear();
        state.excludedFiles.clear();
        state.selectedChats.clear();
        updateSelectionDock();
        if (res.index_progress) renderIndexProgress(res.index_progress);
        await waitForIndexReady();
        const ov = await apiGet("/api/overview");
        renderOverview(ov);
        await loadSidebar();
        if (state.activeView) await loadGallery(false);
        showToast(enabled ? "已纳入老 QQ 9.x 媒体" : "已切换为仅管理 QQNT 媒体");
      } catch (err) {
        hideIndexProgress();
        legacyToggleCb.checked = !enabled;
        showToast(`切换失败：${err.message}`);
      } finally {
        legacyToggleCb.disabled = false;
      }
    });
  }

  document.getElementById("dockToggleCartBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("planCartPopover").classList.toggle("hidden");
  });
  document.getElementById("planCartPopover").addEventListener("click", (e) => e.stopPropagation());
  document.getElementById("cartPopCloseBtn").addEventListener("click", () => {
    document.getElementById("planCartPopover").classList.add("hidden");
  });

  // Gallery variant pills
  document.querySelectorAll("#variantPills .pill").forEach((p) => {
    p.addEventListener("click", () => {
      state.gallery.variant = p.dataset.variant;
      document.querySelectorAll("#variantPills .pill").forEach((x) => x.classList.toggle("active", x === p));
      renderInspectorActions();
      loadGallery(false);
    });
  });

  // Gallery multi-select folder chips (Requirement 3)
  document.querySelectorAll("#galleryFolderChips input[type=checkbox]").forEach((cb) => {
    cb.addEventListener("change", () => {
      if (cb.checked) state.gallery.folders.add(cb.value);
      else state.gallery.folders.delete(cb.value);
      renderInspectorActions();
      updateSelectionDock();
      loadGallery(false);
    });
  });
  document.getElementById("galleryFolderAllBtn").addEventListener("click", () => {
    state.gallery.folders = new Set(ALL_FOLDERS);
    syncGalleryFolderCheckboxes();
    renderInspectorActions();
    updateSelectionDock();
    loadGallery(false);
  });
  document.getElementById("galleryFolderInvertBtn").addEventListener("click", () => {
    const next = new Set();
    ALL_FOLDERS.forEach((f) => { if (!state.gallery.folders.has(f)) next.add(f); });
    state.gallery.folders = next;
    syncGalleryFolderCheckboxes();
    renderInspectorActions();
    updateSelectionDock();
    loadGallery(false);
  });

  // Month multi-select popover (Requirement 1)
  document.getElementById("monthPickerBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("monthPickerPopover").classList.toggle("hidden");
  });
  document.getElementById("monthPickerPopover").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => {
    document.getElementById("monthPickerPopover").classList.add("hidden");
    document.getElementById("planCartPopover").classList.add("hidden");
    document.getElementById("batchSelectPopover")?.classList.add("hidden");
    document.getElementById("accountPopover")?.classList.add("hidden");
  });
  document.getElementById("monthSelectAllBtn").addEventListener("click", () => {
    state.gallery.selectedMonths = null;
    renderMonthPicker();
    renderInspectorActions();
    loadGallery(false);
  });
  document.getElementById("monthInvertBtn").addEventListener("click", () => {
    const allM = (state.gallery.monthStats || []).map((m) => m.month);
    const cur = state.gallery.selectedMonths === null ? new Set(allM) : state.gallery.selectedMonths;
    const inv = new Set(allM.filter((m) => !cur.has(m)));
    state.gallery.selectedMonths = inv.size === allM.length ? null : inv;
    renderMonthPicker();
    renderInspectorActions();
    loadGallery(false);
  });
  document.getElementById("monthClearBtn").addEventListener("click", () => {
    state.gallery.selectedMonths = new Set();
    renderMonthPicker();
    renderInspectorActions();
    loadGallery(false);
  });

  document.getElementById("gallerySortSelect").addEventListener("change", (e) => {
    state.gallery.sort = e.target.value;
    loadGallery(false);
  });

  /* ==================== Preview Settings Modal ==================== */
  function syncSettingsForm() {
    const s = state.settings;
    document.getElementById("settingVideoMode").value = s.videoMode;
    document.getElementById("settingVideoMaxMB").value = String(s.videoMaxAutoMB);
    document.getElementById("settingLightboxVideo").value = s.lightboxVideoAutoplay;
    document.getElementById("settingGifMode").value = s.gifMode;
    document.getElementById("settingGifMaxMB").value = String(s.gifMaxAutoMB);
    document.getElementById("settingAudioAutoplay").checked = Boolean(s.audioAutoplay);
  }

  function applySettingsChange() {
    state.settings.videoMode = document.getElementById("settingVideoMode").value;
    state.settings.videoMaxAutoMB = Number(document.getElementById("settingVideoMaxMB").value);
    state.settings.lightboxVideoAutoplay = document.getElementById("settingLightboxVideo").value;
    state.settings.gifMode = document.getElementById("settingGifMode").value;
    state.settings.gifMaxAutoMB = Number(document.getElementById("settingGifMaxMB").value);
    state.settings.audioAutoplay = Boolean(document.getElementById("settingAudioAutoplay").checked);
    persistSettings();
    rerenderLoadedGallery();
    showToast("预览设置已保存并生效");
  }

  document.getElementById("settingsBtn").addEventListener("click", () => {
    syncSettingsForm();
    openModal("settingsModal");
    renderWorkInfo(null);
    refreshWorkInfo();
  });
  ["settingVideoMode", "settingVideoMaxMB", "settingLightboxVideo", "settingGifMode", "settingGifMaxMB", "settingAudioAutoplay"].forEach((id) => {
    document.getElementById(id).addEventListener("change", applySettingsChange);
  });
  document.getElementById("resetSettingsBtn").addEventListener("click", () => {
    state.settings = { ...DEFAULT_SETTINGS };
    persistSettings();
    syncSettingsForm();
    rerenderLoadedGallery();
    showToast("已恢复默认预览设置");
  });

  /* ==================== Lossless NTFS Hardlink Deduplication Modal ==================== */
  let dedupTimer = null;
  let dedupPlanDigest = "";

  function fmtDedupRel(rel) {
    return String(rel || "").startsWith("__legacy__/") ? `[老QQ] ${rel.slice("__legacy__/".length)}` : rel;
  }

  function renderDedupState(d) {
    const progBox = document.getElementById("dedupProgressBox");
    const errBox = document.getElementById("dedupErrorBox");
    const okBox = document.getElementById("dedupSuccessBox");
    const resWrap = document.getElementById("dedupResultsWrap");
    const scanBtn = document.getElementById("startDedupScanBtn");
    const applyBtn = document.getElementById("applyDedupBtn");

    if (typeof d.qq_running === "boolean") updateQqStatus(d.qq_running);
    const phase = d.phase || "idle";
    const busy = phase === "scanning" || phase === "applying";
    scanBtn.disabled = busy;

    if (busy) {
      progBox.classList.remove("hidden");
      const pct = Math.max(0, Math.min(100, Number(d.percent || 0)));
      const elapsed = Number(d.elapsed_sec || 0);
      document.getElementById("dedupProgressStage").textContent = d.stage_label || "正在处理...";
      document.getElementById("dedupProgressPct").textContent = `${pct.toFixed(0)}%${elapsed > 0 ? ` · ${elapsed.toFixed(1)}s` : ""}`;
      document.getElementById("dedupProgressFill").style.width = `${Math.max(2, pct).toFixed(1)}%`;
      document.getElementById("dedupProgressDetail").textContent = d.detail || "";
    } else {
      progBox.classList.add("hidden");
    }

    if (phase === "error" && d.error) {
      errBox.textContent = d.error;
      errBox.classList.remove("hidden");
    } else {
      errBox.classList.add("hidden");
    }

    if (phase === "done" && d.result) {
      const r = d.result;
      const skipTxt = (r.skipped_changed || r.skipped_locked)
        ? `（跳过已变化 ${r.skipped_changed || 0} / 占用 ${r.skipped_locked || 0}）`
        : "";
      okBox.textContent = `无损去重完成！已通过 NTFS 硬链接合并 ${r.merged_files.toLocaleString()} 份副本，释放 ${fmtBytes(r.freed_bytes)} 硬盘空间${skipTxt}。审计日志：${r.log_path}`;
      okBox.classList.remove("hidden");
      dedupPlanDigest = "";
      applyBtn.disabled = true;
    } else {
      okBox.classList.add("hidden");
    }

    if (d.summary && (phase === "ready" || phase === "applying" || phase === "done")) {
      resWrap.classList.remove("hidden");
      const s = d.summary;
      document.getElementById("dedupStats").innerHTML = `
        <div class="stat-tile"><span>可无损释放空间</span><strong style="color:var(--success)">${fmtBytes(s.saveable_bytes || 0)}</strong></div>
        <div class="stat-tile"><span>完全相同文件组</span><strong>${(s.groups_count || 0).toLocaleString()} 组</strong></div>
        <div class="stat-tile"><span>可合并冗余副本</span><strong>${(s.redundant_copies || 0).toLocaleString()} 份</strong></div>
        <div class="stat-tile"><span>当前硬链接已省</span><strong>${fmtBytes(s.already_saved_bytes || 0)}</strong></div>`;

      const byF = s.by_folder || {};
      const fParts = Object.entries(byF)
        .filter(([, v]) => v.bytes > 0)
        .sort((a, b) => b[1].bytes - a[1].bytes)
        .map(([k, v]) => `${k} ${fmtBytes(v.bytes)}`);
      document.getElementById("dedupFolderSummary").textContent = fParts.length ? `各目录可省：${fParts.join(" · ")}` : "";

      const groups = d.sample_groups || [];
      const tbody = document.getElementById("dedupTableBody");
      if (!groups.length) {
        tbody.innerHTML = `<tr><td colspan="4" class="empty-hint">未发现可进一步硬链接合并的重复文件（已全部最优或无重复）。</td></tr>`;
      } else {
        tbody.innerHTML = groups.map((g) => {
          const dupsHtml = (g.sample_dups || []).map((r) => `<div>↳ ${escapeHtml(fmtDedupRel(r))}</div>`).join("");
          const moreCnt = Math.max(0, (g.redundant_copies || 0) - (g.sample_dups || []).length);
          const moreHtml = moreCnt > 0 ? `<div>… 另有 ${moreCnt} 份相同副本</div>` : "";
          return `
            <tr>
              <td>${g.is_image ? `<img class="plan-mini-img" loading="lazy" src="/api/media?rel=${encodeURIComponent(g.keep_rel)}&thumb=1" />` : `<span style="font-size:11px;color:var(--text-3)">${escapeHtml(g.folder)}</span>`}</td>
              <td style="white-space:nowrap;font-variant-numeric:tabular-nums"><strong>${g.distinct_inodes} 份</strong> × ${fmtBytes(g.bytes)}<div style="font-size:10.5px;color:var(--text-3)">共 ${g.copies} 路径</div></td>
              <td>
                <div class="dedup-path-keep"><span class="dedup-badge-keep">主本</span>${escapeHtml(fmtDedupRel(g.keep_rel))}</div>
                <div class="dedup-path-dups">${dupsHtml}${moreHtml}</div>
              </td>
              <td class="num" style="color:var(--success);font-weight:600">${fmtBytes(g.wasted_bytes)}</td>
            </tr>`;
        }).join("");
      }

      if (phase === "ready") {
        dedupPlanDigest = d.plan_digest || "";
        applyBtn.disabled = !(dedupPlanDigest && (s.redundant_copies || 0) > 0 && !state.qqRunning);
      } else {
        applyBtn.disabled = true;
      }
    } else if (phase === "idle") {
      resWrap.classList.add("hidden");
      dedupPlanDigest = "";
      applyBtn.disabled = true;
    }
  }

  async function pollDedupStatus(refreshOnDone = false) {
    clearTimeout(dedupTimer);
    try {
      const d = await apiGet("/api/dedup/status");
      renderDedupState(d);
      if (d.phase === "scanning" || d.phase === "applying") {
        dedupTimer = setTimeout(() => pollDedupStatus(refreshOnDone || d.phase === "applying"), 350);
      } else if (d.phase === "done" && refreshOnDone) {
        showToast(`无损释放 ${fmtBytes(d.result?.freed_bytes || 0)}，正在刷新空间总览...`);
        state.monthChatsCache.clear();
        state.chatMonthsCache.clear();
        await waitForIndexReady();
        const ov = await apiGet("/api/overview");
        renderOverview(ov);
        await loadSidebar();
      }
    } catch (err) {
      showToast(`读取去重状态失败：${err.message}`);
    }
  }

  document.getElementById("openDedupBtn").addEventListener("click", async () => {
    const scopeSel = document.getElementById("dedupScopeSelect");
    const hasLegacy = Boolean(state.overview?.legacy_detected && state.overview?.include_legacy);
    if (scopeSel) {
      scopeSel.value = hasLegacy ? "all" : "nt";
    }
    openModal("dedupModal");
    await pollDedupStatus(false);
  });

  document.getElementById("startDedupScanBtn").addEventListener("click", async () => {
    const scope = document.getElementById("dedupScopeSelect").value;
    const folders = Array.from(document.querySelectorAll("#dedupFolderChecks input:checked")).map((cb) => cb.value);
    if (!folders.length) {
      showToast("请至少勾选一个媒体目录");
      return;
    }
    try {
      await apiPost("/api/dedup/scan", { scope, folders, min_bytes: 4096 });
      pollDedupStatus(false);
    } catch (err) {
      showToast(`启动扫描失败：${err.message}`);
    }
  });

  document.getElementById("applyDedupBtn").addEventListener("click", async () => {
    if (!dedupPlanDigest) {
      showToast("请先完成 SHA-256 扫描预览");
      return;
    }
    try {
      await apiPost("/api/dedup/apply", { confirm: true, plan_digest: dedupPlanDigest });
      pollDedupStatus(true);
    } catch (err) {
      const errBox = document.getElementById("dedupErrorBox");
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
    }
  });

  /* ==================== Multi-Account Switcher, Storage Audit, Collapse Toggle & First-Visit Guide ==================== */
  async function loadAccounts() {
    try {
      const data = await apiGet("/api/accounts");
      const list = data.accounts || [];
      const activeEl = document.getElementById("activeAccountLabel");
      const badgeEl = document.getElementById("accountCountBadge");
      if (activeEl) activeEl.textContent = data.active_account || "当前账号";
      if (badgeEl) {
        badgeEl.classList.toggle("hidden", list.length <= 1);
        if (list.length > 1) badgeEl.textContent = `${list.length} 账号`;
      }
      renderAccountList(list);
      return list;
    } catch {
      return [];
    }
  }

  function renderAccountList(accounts) {
    const listEl = document.getElementById("accountList");
    if (!listEl) return;
    if (!accounts.length) {
      listEl.innerHTML = `<div class="empty-hint" style="padding:12px">未扫描到其他 QQNT 账号目录，可在下方手动粘贴路径</div>`;
      return;
    }
    listEl.innerHTML = accounts.map((a) => `
      <button class="account-item ${a.is_active ? "is-active" : ""}" data-ntqq="${escapeHtml(a.ntqq)}" type="button">
        <div class="account-item-main">
          <div class="account-item-id">
            <span>${escapeHtml(a.account)}</span>
            ${a.is_active ? `<span class="account-pill is-ok">当前</span>` : ""}
            <span class="account-pill ${a.has_snapshot ? "is-ok" : "is-muted"}">${a.has_snapshot ? "已解锁" : "未解锁"}</span>
            ${a.has_legacy ? `<span class="account-pill is-leg">含老QQ</span>` : ""}
          </div>
          <div class="account-item-path" title="${escapeHtml(a.ntqq)}">${escapeHtml(a.ntqq)}</div>
        </div>
      </button>`).join("");

    listEl.querySelectorAll(".account-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.classList.contains("is-active")) {
          document.getElementById("accountPopover")?.classList.add("hidden");
          return;
        }
        doSwitchAccount(btn.dataset.ntqq);
      });
    });
  }

  async function doSwitchAccount(ntqqPath) {
    if (!ntqqPath) return;
    document.getElementById("accountPopover")?.classList.add("hidden");
    showToast("正在切换 QQ 账号并重建索引...");
    try {
      const res = await apiPost("/api/switch-account", { ntqq: ntqqPath, async: true });
      state.planItems.clear();
      state.planImpact = null;
      state.protectedChats.clear();
      state.pickedFiles.clear();
      state.excludedFiles.clear();
      state.selectedChats.clear();
      state.viewedChats.clear();
      state.viewedChatMonths.clear();
      state.chatMonthsCache.clear();
      state.selectedMonths.clear();
      state.selectedMonthChats.clear();
      state.monthChatsCache.clear();
      state.expandedChats.clear();
      state.expandedMonths.clear();
      state.activeView = null;
      updateSelectionDock();
      if (res.index_progress) renderIndexProgress(res.index_progress);
      await waitForIndexReady();
      await initData();
      showToast(`已切换到账号 ${res.account}`);
    } catch (err) {
      hideIndexProgress();
      showToast(`切换账号失败：${err.message}`);
    }
  }

  document.getElementById("accountSwitcherBtn")?.addEventListener("click", async (e) => {
    e.stopPropagation();
    const pop = document.getElementById("accountPopover");
    const willOpen = pop.classList.contains("hidden");
    document.getElementById("monthPickerPopover")?.classList.add("hidden");
    document.getElementById("planCartPopover")?.classList.add("hidden");
    document.getElementById("batchSelectPopover")?.classList.add("hidden");
    pop.classList.toggle("hidden", !willOpen);
    if (willOpen) await loadAccounts();
  });
  document.getElementById("accountPopover")?.addEventListener("click", (e) => e.stopPropagation());
  document.getElementById("rescanAccountsBtn")?.addEventListener("click", async () => {
    const list = await loadAccounts();
    showToast(`扫描完成，共发现 ${list.length} 个 QQNT 账号`);
  });
  document.getElementById("customAccountGoBtn")?.addEventListener("click", () => {
    const inp = document.getElementById("customAccountInput");
    const val = (inp?.value || "").trim();
    if (!val) {
      showToast("请先粘贴其他账号的 nt_qq 或账号文件夹路径");
      return;
    }
    doSwitchAccount(val);
    if (inp) inp.value = "";
  });

  // Storage Difference Audit Modal
  async function loadStorageAudit(force = false) {
    const loadingEl = document.getElementById("auditLoadingHint");
    const contentEl = document.getElementById("auditContent");
    const refreshBtn = document.getElementById("refreshAuditBtn");
    loadingEl.classList.remove("hidden");
    contentEl.classList.add("hidden");
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const d = await apiGet(`/api/storage-audit${force ? "?refresh=1" : ""}`);
      document.getElementById("auditRootPath").textContent = d.account_root || "";
      document.getElementById("auditStats").innerHTML = `
        <div class="stat-tile"><span>资源管理器总计（逻辑）</span><strong>${fmtBytes(d.explorer_logical_bytes)}</strong></div>
        <div class="stat-tile"><span>页面当前显示（已纳管）</span><strong style="color:var(--accent)">${fmtBytes(d.ui_display_bytes)}</strong></div>
        <div class="stat-tile"><span>未纳管其余目录合计</span><strong style="color:var(--warn)">${fmtBytes(d.unmanaged_bytes)}</strong></div>
        <div class="stat-tile"><span>硬链接已省物理空间</span><strong style="color:var(--success)">${fmtBytes(d.hardlink_saved_bytes)}</strong></div>`;

      const reasonsHtml = (d.reasons || []).map((r) => `<li>${escapeHtml(r)}</li>`).join("");
      document.getElementById("auditReasons").innerHTML = `<strong>差异来源说明：</strong><ul>${reasonsHtml}</ul>`;

      const tbody = document.getElementById("auditTableBody");
      const items = d.items || [];
      if (!items.length) {
        tbody.innerHTML = `<tr><td colspan="4" class="empty-hint">账号目录下没有显著的未纳管文件。</td></tr>`;
      } else {
        tbody.innerHTML = items.map((it) => `
          <tr>
            <td>
              <button class="audit-path-btn" data-copy-path="${escapeHtml(it.full_path)}" title="点击复制完整路径：${escapeHtml(it.full_path)}" type="button">${escapeHtml(it.path)}</button>
              <div style="font-size:10.5px;color:var(--text-3)">${(it.files || 0).toLocaleString()} 个文件</div>
            </td>
            <td>
              <div style="font-weight:550;font-size:12px">${escapeHtml(it.label)}</div>
              <div style="font-size:11px;color:var(--text-3)">${escapeHtml(it.desc)}</div>
            </td>
            <td><span class="risk-pill ${escapeHtml(it.risk)}">${escapeHtml(it.risk_label)}</span></td>
            <td class="num" style="font-weight:600">${fmtBytes(it.bytes)}</td>
          </tr>`).join("");
        tbody.querySelectorAll(".audit-path-btn").forEach((btn) => {
          btn.addEventListener("click", () => {
            const p = btn.dataset.copyPath;
            if (p) {
              navigator.clipboard?.writeText(p);
              showToast(`已复制路径：${p}`);
            }
          });
        });
      }
      loadingEl.classList.add("hidden");
      contentEl.classList.remove("hidden");
    } catch (err) {
      loadingEl.textContent = `统计失败：${err.message}`;
    } finally {
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  document.getElementById("openAuditBtn")?.addEventListener("click", () => {
    openModal("auditModal");
    loadStorageAudit(false);
  });
  document.getElementById("refreshAuditBtn")?.addEventListener("click", () => loadStorageAudit(true));

  // Collapse Duplicates Preview Toggle
  const collapseDupsCb = document.getElementById("collapseDupsCb");
  const collapseDupsPill = document.getElementById("collapseDupsPill");
  function syncCollapseDupsUI() {
    const on = Boolean(state.settings.collapseDuplicates);
    if (collapseDupsCb) collapseDupsCb.checked = on;
    if (collapseDupsPill) collapseDupsPill.classList.toggle("is-on", on);
    if (!on) {
      const lbl = document.getElementById("collapseDupsLabel");
      if (lbl) lbl.textContent = "合并重复显示";
    }
  }
  syncCollapseDupsUI();
  collapseDupsCb?.addEventListener("change", () => {
    state.settings.collapseDuplicates = Boolean(collapseDupsCb.checked);
    persistSettings();
    syncCollapseDupsUI();
    if (state.activeView) loadGallery(false);
    showToast(state.settings.collapseDuplicates ? "已开启合并重复显示（相同/硬链接副本仅显示 1 张）" : "已展开显示全部重复副本");
  });

  // First-Visit Non-Intrusive Tutorial Tip & Dual-Tab Guide Modal (+ Forced First-Gold Discovery)
  const TOUR_KEY = "qqnt-studio-tour-seen";
  const GOLD_GUIDE_SEEN_KEY = "qqnt-studio-gold-guide-seen";
  let guideForcedLocked = false;
  let guideForcedTimer = null;
  let pendingGoldConfirm = null;
  let pendingGoldCancel = null;

  function hasSeenGoldGuide() {
    try { return localStorage.getItem(GOLD_GUIDE_SEEN_KEY) === "1"; } catch { return false; }
  }

  function markGoldGuideSeen() {
    try { localStorage.setItem(GOLD_GUIDE_SEEN_KEY, "1"); } catch {}
  }

  function switchGuideTab(tab) {
    const target = tab === "advanced" ? "advanced" : "basic";
    document.querySelectorAll("#guideTabs .guide-tab-btn").forEach((btn) => {
      const active = btn.dataset.guideTab === target;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.getElementById("guidePaneBasic")?.classList.toggle("hidden", target !== "basic");
    document.getElementById("guidePaneAdvanced")?.classList.toggle("hidden", target !== "advanced");
    const body = document.getElementById("guideModalBody");
    if (body) body.scrollTop = 0;
  }

  function releaseGuideForcedLock() {
    clearInterval(guideForcedTimer);
    guideForcedTimer = null;
    guideForcedLocked = false;
    pendingGoldConfirm = null;
    pendingGoldCancel = null;
    document.getElementById("guideModal")?.classList.remove("is-forced-gold");
    document.getElementById("guideCloseBtn")?.classList.remove("hidden");
    document.getElementById("goldDiscoveryBanner")?.classList.add("hidden");
    document.getElementById("guideNormalBtns")?.classList.remove("hidden");
    document.getElementById("guideForcedBtns")?.classList.add("hidden");
  }

  function openGuideModal({ tab = "basic", forcedGold = false, onConfirmGold = null, onCancelGold = null } = {}) {
    clearInterval(guideForcedTimer);
    guideForcedTimer = null;
    const modal = document.getElementById("guideModal");
    const closeBtn = document.getElementById("guideCloseBtn");
    const banner = document.getElementById("goldDiscoveryBanner");
    const normalBtns = document.getElementById("guideNormalBtns");
    const forcedBtns = document.getElementById("guideForcedBtns");
    const confirmBtn = document.getElementById("guideConfirmGoldBtn");
    const declineBtn = document.getElementById("guideDeclineGoldBtn");

    if (forcedGold) {
      guideForcedLocked = true;
      pendingGoldConfirm = onConfirmGold;
      pendingGoldCancel = onCancelGold;
      modal?.classList.add("is-forced-gold");
      closeBtn?.classList.add("hidden");
      banner?.classList.remove("hidden");
      normalBtns?.classList.add("hidden");
      forcedBtns?.classList.remove("hidden");
      switchGuideTab("advanced");

      let remain = 3;
      if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = `请先阅读风险提示 (${remain}s)`;
      }
      if (declineBtn) declineBtn.disabled = true;
      guideForcedTimer = setInterval(() => {
        remain -= 1;
        if (remain <= 0) {
          clearInterval(guideForcedTimer);
          guideForcedTimer = null;
          if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.textContent = "✦ 我已了解风险，启用金色模式";
          }
          if (declineBtn) declineBtn.disabled = false;
        } else if (confirmBtn) {
          confirmBtn.textContent = `请先阅读风险提示 (${remain}s)`;
        }
      }, 1000);
    } else {
      releaseGuideForcedLock();
      switchGuideTab(tab);
    }
    openModal("guideModal");
  }

  function guardFirstGoldAction(onProceed, onCancel = null) {
    if (hasSeenGoldGuide()) {
      onProceed();
      return;
    }
    openGuideModal({
      tab: "advanced",
      forcedGold: true,
      onConfirmGold: onProceed,
      onCancelGold: onCancel,
    });
  }

  document.querySelectorAll("#guideTabs .guide-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchGuideTab(btn.dataset.guideTab));
  });

  document.getElementById("guideConfirmGoldBtn")?.addEventListener("click", () => {
    const fn = pendingGoldConfirm;
    markGoldGuideSeen();
    releaseGuideForcedLock();
    document.getElementById("guideModal")?.classList.add("hidden");
    if (typeof fn === "function") fn();
  });

  document.getElementById("guideDeclineGoldBtn")?.addEventListener("click", () => {
    const fn = pendingGoldCancel;
    releaseGuideForcedLock();
    document.getElementById("guideModal")?.classList.add("hidden");
    if (typeof fn === "function") fn();
  });

  function dismissFirstVisitTip() {
    document.getElementById("firstVisitTip")?.classList.add("hidden");
    try { localStorage.setItem(TOUR_KEY, "1"); } catch {}
  }
  document.getElementById("openGuideBtn")?.addEventListener("click", () => {
    dismissFirstVisitTip();
    openGuideModal({ tab: "basic", forcedGold: false });
  });
  document.getElementById("fvtOpenGuideBtn")?.addEventListener("click", () => {
    dismissFirstVisitTip();
    openGuideModal({ tab: "basic", forcedGold: false });
  });
  document.getElementById("fvtDismissBtn")?.addEventListener("click", dismissFirstVisitTip);
  const workEl = (id) => document.getElementById(id);
  const workSetup = workEl("workSetupModal");
  const workForm = workEl("workSetupForm");
  let workInfo = null;
  let workBusy = false;
  let workInfoRequest = 0;
  let workRefreshSeq = 0;
  let returnToWorkSettings = false;
  let workSetupInitialized = false;

  function showFirstVisitTip() {
    if (!workSetupInitialized || !workSetup.classList.contains("hidden")) return;
    try {
      if (!localStorage.getItem(TOUR_KEY)) workEl("firstVisitTip").classList.remove("hidden");
    } catch {}
  }

  function renderWorkInfo(info) {
    workInfo = info;
    const snapshotAndCache = (info?.snapshot_bytes || 0) + (info?.plan_cache_bytes || 0);
    workEl("workSettingsPath").textContent = info?.work || "正在读取工作目录…";
    workEl("workTotalBytes").textContent = info ? fmtBytes(info.current_work_bytes) : "—";
    workEl("workActiveBytes").textContent = info ? fmtBytes(info.active_snapshot_bytes) : "—";
    workEl("workSnapshotBytes").textContent = info ? `${fmtBytes(info.snapshot_bytes)} · ${info.snapshot_dirs_count} 份` : "—";
    workEl("workAuditBytes").textContent = info ? fmtBytes(info.audit_logs_bytes) : "—";
    workEl("changeWorkDirBtn").disabled = !info || workBusy;
    workEl("openWorkDirBtn").disabled = !info || workBusy;
    workEl("cleanStaleWorkBtn").classList.toggle("hidden", !info?.stale_snapshot_count);
    workEl("cleanStaleWorkBtn").textContent = `清理过期旧快照（${fmtBytes(info?.stale_snapshot_bytes)}）`;
    workEl("cleanStaleWorkBtn").disabled = workBusy;
    workEl("cleanSnapshotWorkBtn").textContent = `一键清理明文快照（${fmtBytes(snapshotAndCache)}）`;
    workEl("cleanSnapshotWorkBtn").disabled = workBusy || snapshotAndCache === 0;
    workEl("cleanAllWorkBtn").disabled = !info || workBusy;
    workEl("workSaveBtn").disabled = workBusy;
    workEl("workUseDefaultBtn").disabled = workBusy;
  }

  async function refreshWorkInfo() {
    const request = ++workInfoRequest;
    try {
      const info = await apiGet("/api/work-info");
      if (request === workInfoRequest) renderWorkInfo(info);
      return info;
    } catch (err) {
      if (request === workInfoRequest) {
        workEl("workSettingsPath").textContent = "无法读取工作目录";
        showToast(`读取工作目录失败：${err.message}`);
      }
      return null;
    }
  }

  function normalizedWorkPath(path) {
    return path.trim().replace(/^(["'])(.*)\1$/, "$2").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  }

  function workTarget() {
    const choice = workForm.elements.workLocation.value;
    return choice === "custom" ? workEl("workCustomPath").value.trim() : workInfo[choice];
  }

  function canMigrate(path) {
    return workInfo.current_work_bytes > 0 && Boolean(path)
      && normalizedWorkPath(path) !== normalizedWorkPath(workInfo.work);
  }

  function updateWorkChoice() {
    workEl("workMigrateRow").classList.toggle("hidden", !canMigrate(workTarget()));
  }

  function openWorkSetup(fromSettings = false) {
    if (!workInfo || workBusy) return;
    const info = workInfo;
    returnToWorkSettings = fromSettings;
    if (fromSettings) closeModal("settingsModal");
    workEl("firstVisitTip").classList.add("hidden");
    workEl("workForecast").innerHTML = `<strong>预计占用 GB 级空间</strong>（视本地聊天数据库体积而定）。明文快照仅在解锁「按群 / 好友分析」时生成；不解锁时仅占几十 KB，用完可随时在设置中一键清理。`;
    workEl("workDefaultPath").textContent = info.default_user_work;
    workEl("workExePath").textContent = info.exe_dir_work;
    workEl("workDefaultFree").textContent = `磁盘可用 ${fmtBytes(info.free_bytes_default)}`;
    workEl("workExeFree").textContent = `磁盘可用 ${fmtBytes(info.free_bytes_exe)}`;
    workForm.elements.workLocation.value = info.is_default_user || !fromSettings ? "default_user_work"
      : info.is_exe_dir ? "exe_dir_work" : "custom";
    workEl("workCustomPath").value = !info.is_default_user && !info.is_exe_dir ? info.work : "";
    workEl("workMigrate").checked = true;
    updateWorkChoice();
    openModal("workSetupModal");
    workForm.querySelector('input[name="workLocation"]:checked').focus();
  }

  function closeWorkSetup() {
    if (workSetup.classList.contains("hidden")) return;
    workSetup.classList.add("hidden");
    if (returnToWorkSettings) {
      openModal("settingsModal");
      refreshWorkInfo();
      workEl("changeWorkDirBtn").focus();
    } else {
      workEl("settingsBtn").focus();
    }
    returnToWorkSettings = false;
    showFirstVisitTip();
  }

  async function refreshAfterWorkChange(seq = ++workRefreshSeq) {
    const st = await apiGet("/api/status");
    if (seq !== workRefreshSeq) return;
    if (st.work) {
      state.workPath = st.work;
      const workElLbl = workEl("workPathLabel");
      if (workElLbl) workElLbl.textContent = st.work;
    }
    if (st.index_progress && st.index_progress.phase !== "ready") {
      renderIndexProgress(st.index_progress);
      await waitForIndexReady();
      if (seq !== workRefreshSeq) return;
    }
    const ov = await apiGet("/api/overview");
    if (seq !== workRefreshSeq) return;
    state.monthChatsCache.clear();
    state.chatMonthsCache.clear();
    renderOverview(ov);
    if (!ov.chat_ready) {
      for (const [key, item] of state.planItems) {
        if (["chat", "month_chat", "orphans"].includes(item.payload.type)) state.planItems.delete(key);
      }
      state.selectedChats.clear();
      state.viewedChats.clear();
      state.viewedChatMonths.clear();
      state.selectedMonthChats.clear();
      state.protectedChats.clear();
      updateSelectionDock();
      if (!["disk", "multi_months", "legacy_unmatched"].includes(state.activeView?.kind)) {
        state.activeView = null;
      }
      if (["groups", "friends", "orphans"].includes(state.tab)) {
        await switchTab("months");
        return;
      }
    }
    await loadSidebar();
    if (seq !== workRefreshSeq) return;
    if (state.activeView) await loadGallery(false);
  }

  function triggerWorkOverviewRefresh() {
    const seq = ++workRefreshSeq;
    refreshAfterWorkChange(seq).catch((err) => {
      if (seq === workRefreshSeq) {
        showToast(`工作目录已更新，但界面刷新失败：${err.message}`);
      }
    });
  }

  async function runWorkAction(action, onSuccess) {
    if (workBusy) return;
    workBusy = true;
    ++workInfoRequest;
    renderWorkInfo(workInfo);
    try {
      const result = await action();
      if (result.work_info) {
        renderWorkInfo(result.work_info);
        state.workPath = result.work_info.work;
        workEl("workPathLabel").textContent = state.workPath;
      } else if (result.work) {
        state.workPath = result.work;
        workEl("workPathLabel").textContent = state.workPath;
      }
      await onSuccess(result);
    } catch (err) {
      showToast(`工作目录操作失败：${err.message}`);
    } finally {
      workBusy = false;
      renderWorkInfo(workInfo);
    }
  }

  function saveWorkLocation(path) {
    if (!path) {
      showToast("请输入工作目录的绝对路径");
      workEl("workCustomPath").focus();
      return;
    }
    const migrate = canMigrate(path) && workEl("workMigrate").checked;
    runWorkAction(() => apiPost("/api/work-dir", { path, migrate }), async (res) => {
      const migrated = res.migrated_bytes ? ` · 已迁移 ${fmtBytes(res.migrated_bytes)}` : "";
      const residual = res.failed_items?.length ? ` · 原目录有 ${res.failed_items.length} 项未能移除` : "";
      workBusy = false;
      closeWorkSetup();
      if (workEl("settingsModal").classList.contains("hidden")) refreshWorkInfo();
      showToast(`工作目录已保存${migrated}${residual}`);
      if (res.changed) triggerWorkOverviewRefresh();
    });
  }

  function cleanWork(mode) {
    if (mode === "snapshots" && !window.confirm("清理明文快照及计划缓存？审计日志会保留。")) return;
    if (mode === "all" && !window.confirm("清理全部快照、计划缓存和审计日志？此操作无法撤销。")) return;
    runWorkAction(() => apiPost("/api/work-clean", { mode }), async (res) => {
      const residual = res.failed_items?.length ? ` · ${res.failed_items.length} 项未能清理` : "";
      showToast(`已释放 ${fmtBytes(res.freed_bytes)}${residual}`);
      refreshWorkInfo();
      if (mode !== "stale_only") triggerWorkOverviewRefresh();
    });
  }

  workEl("changeWorkDirBtn").addEventListener("click", () => openWorkSetup(true));
  workEl("openWorkDirBtn").addEventListener("click", () => {
    runWorkAction(() => apiPost("/api/open-work-dir"), () => {});
  });
  workEl("cleanStaleWorkBtn").addEventListener("click", () => cleanWork("stale_only"));
  workEl("cleanSnapshotWorkBtn").addEventListener("click", () => cleanWork("snapshots"));
  workEl("cleanAllWorkBtn").addEventListener("click", () => cleanWork("all"));
  workForm.addEventListener("change", updateWorkChoice);
  workEl("workCustomPath").addEventListener("focus", () => {
    workEl("workCustomRadio").checked = true;
    updateWorkChoice();
  });
  workEl("workCustomPath").addEventListener("input", updateWorkChoice);
  workEl("workUseDefaultBtn").addEventListener("click", () => saveWorkLocation(workInfo.default_user_work));
  workForm.addEventListener("submit", (event) => {
    event.preventDefault();
    saveWorkLocation(workTarget());
  });

  refreshWorkInfo().then((info) => {
    workSetupInitialized = true;
    info = workInfo || info;
    if (!workInfo && info) renderWorkInfo(info);
    if (info?.work_configured === false) openWorkSetup(!workEl("settingsModal").classList.contains("hidden"));
    else showFirstVisitTip();
  });

  document.getElementById("openAnalyzeBtn").addEventListener("click", () => openModal("analyzeModal"));
  document.getElementById("startAnalyzeBtn").addEventListener("click", runAnalyze);
  document.getElementById("generatePlanBtn").addEventListener("click", openPlanPreview);
  document.getElementById("confirmDeleteBtn").addEventListener("click", () => {
    if (planModalDone) {
      closeModal("planModal");
      return;
    }
    applyDelete();
  });

  const copyKeyCmdBtn = document.getElementById("copyKeyCmdBtn");
  if (copyKeyCmdBtn) {
    copyKeyCmdBtn.addEventListener("click", () => {
      const cmd = document.getElementById("keyScriptCmd")?.textContent || "";
      if (cmd) navigator.clipboard?.writeText(cmd);
      showToast("已复制获取密钥命令");
    });
  }

  document.getElementById("refreshBtn").addEventListener("click", async () => {
    const btn = document.getElementById("refreshBtn");
    btn.disabled = true;
    showToast("正在重新扫描磁盘与索引...");
    try {
      const res = await apiPost("/api/refresh", { async: true });
      state.monthChatsCache.clear();
      state.chatMonthsCache.clear();
      if (res.index_progress) renderIndexProgress(res.index_progress);
      await waitForIndexReady();
      const ov = await apiGet("/api/overview");
      renderOverview(ov);
      await loadSidebar();
      if (state.activeView) await loadGallery(false);
      showToast("刷新完成");
    } catch (err) {
      hideIndexProgress();
      showToast(`刷新失败：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("themeToggleBtn").addEventListener("click", () => {
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    if (isDark) {
      document.documentElement.removeAttribute("data-theme");
      localStorage.setItem("qqnt-studio-theme", "light");
    } else {
      document.documentElement.setAttribute("data-theme", "dark");
      localStorage.setItem("qqnt-studio-theme", "dark");
    }
    updateThemeIcons();
  });

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });

  document.querySelectorAll(".modal-backdrop").forEach((bd) => {
    bd.addEventListener("click", (e) => {
      if (e.target === bd) closeModal(bd.id);
    });
  });

  document.getElementById("lbCloseBtn").addEventListener("click", closeLightbox);
  document.getElementById("lbPrevBtn").addEventListener("click", () => openLightbox(state.lightboxIndex - 1));
  document.getElementById("lbNextBtn").addEventListener("click", () => openLightbox(state.lightboxIndex + 1));
  document.getElementById("lightbox").addEventListener("click", (e) => {
    if (e.target.id === "lightbox") closeLightbox();
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !workSetup.classList.contains("hidden")) {
      e.preventDefault();
      closeWorkSetup();
      return;
    }
    if (state.lightboxIndex >= 0) {
      if (e.key === "Escape") closeLightbox();
      else if (e.key === "ArrowLeft") openLightbox(state.lightboxIndex - 1);
      else if (e.key === "ArrowRight") openLightbox(state.lightboxIndex + 1);
      else if (e.code === "Space" && !["VIDEO", "AUDIO", "BUTTON", "INPUT", "SELECT"].includes(document.activeElement?.tagName)) {
        e.preventDefault();
        const item = state.gallery.items[state.lightboxIndex];
        if (item) setItemSelected(item, !isItemSelected(item));
      }
    } else if (e.key === "Escape") {
      document.getElementById("monthPickerPopover").classList.add("hidden");
      document.getElementById("batchSelectPopover")?.classList.add("hidden");
      document.getElementById("accountPopover")?.classList.add("hidden");
      document.getElementById("firstVisitTip")?.classList.add("hidden");
      closeModal("analyzeModal");
      closeModal("planModal");
      closeModal("settingsModal");
      closeModal("dedupModal");
      closeModal("auditModal");
      closeModal("guideModal");
    }
  });

  setInterval(async () => {
    try {
      const st = await apiGet("/api/status");
      updateQqStatus(Boolean(st.qq_running));
    } catch {}
  }, 6000);

  updateThemeIcons();
  initData().catch((err) => {
    showToast(`初始化失败：${err.message}`);
  });
})();
