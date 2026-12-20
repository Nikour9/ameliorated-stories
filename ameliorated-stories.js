// ==UserScript==
// @name         IG Story Watchlist Add-on (for Instagram Ameliorated)
// @namespace    local.ig.story.watchlist.addon
// @version      1.3
// @description  Lightweight, passive Story Watchlist notifier designed for auto-updating Instagram Ameliorated (Mobile) on Vivaldi Android.
// @match        *://www.instagram.com/*
// @match        *://instagram.com/*
// @match        *://m.instagram.com/*
// @grant        none
// @run-at       document-start
// @inject-into  page
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // --- WATCHLIST CONFIG (edit usernames here, case-insensitive) ---
  const WATCHLIST = [
    "friend_one",
    "friend_two",
  ];

  const HOME_URL = `${window.location.origin}/`;
  const INBOX_URL = `${window.location.origin}/direct/inbox/`;

  const CHECK_FLAG_KEY = "ig_story_addon_check";
  const STATE_KEY = "ig_story_addon_state";
  const COOLDOWN_KEY = "ig_story_addon_last_check";
  const CHECK_WINDOW_MS = 15000;         // Max redirect-bypass window for one manual check
  const CHECK_COOLDOWN_MS = 30000;       // Cooldown between manual checks to prevent bursty reloads
  const NO_TRAY_TIMEOUT_MS = 9000;       // Fallback bounce if no story JSON appears
  const DIRECT_SETTLE_MS = 800;          // Wait briefly after full reels_tray arrives
  const FALLBACK_SETTLE_MS = 2500;       // Wait longer if only lone story nodes appeared
  const RETURN_GIVE_UP_MS = 6000;        // Hint manual return if replace() hasn't completed
  const START_RESET_MS = 5000;           // Re-enable button if navigation to Home fails to unload
  const HEADER_MOUNT_TIMEOUT_MS = 15000; // Stop temporary header observer after 15s
  const MAX_HEADER_REMOUNTS = 5;         // Stop fighting React if header strips widget repeatedly
  const MAX_PAYLOAD_CHARS = 10000000;    // Guard phone RAM against unexpected huge blobs
  const MAX_WALK_DEPTH = 30;
  const MAX_WALK_NODES = 15000;          // Guard main thread against wide flat JSON arrays
  const PANEL_WIDTH_PX = 290;
  const VIEWPORT_MARGIN_PX = 10;

  const WATCH_SET = new Set(
    WATCHLIST.map((u) => u.trim().replace(/^@/, "").toLowerCase()).filter(Boolean)
  );
  const USERNAME_RE = /^[a-zA-Z0-9._]{1,30}$/;
  const INSPECT_URL_RE = /graphql|reels_tray|\/feed\//i;
  const SKIP_URL_RE = /\/logging|falco|\/ajax\/bz|\/direct_v2\//i;

  const SVG_NS = "http://www.w3.org/2000/svg";
  const WRAP_ID = "ig-story-notifier-wrap";
  const PANEL_ID = "ig-story-notifier-panel";

  // --- HELPERS ---
  const isHomePath = () => {
    const p = window.location.pathname;
    return p === "/" || p === "";
  };

  const isInboxPathname = (pathname) =>
    pathname === "/direct/inbox/" || pathname === "/direct/inbox";

  const isInboxPath = () => isInboxPathname(window.location.pathname);

  const toMs = (t) => (t > 1e12 ? t : t * 1000);

  const extractUrl = (input) => {
    if (typeof input === "string") return input;
    if (input && typeof input.url === "string") return input.url;
    if (input && typeof input.href === "string") return input.href;
    return "";
  };

  const shouldInspectUrl = (url) =>
    Boolean(url) && INSPECT_URL_RE.test(url) && !SKIP_URL_RE.test(url);

  const readCheckFlag = () => {
    try {
      return JSON.parse(sessionStorage.getItem(CHECK_FLAG_KEY) || "null");
    } catch {
      return null;
    }
  };

  const writeCheckFlag = (obj) => {
    try {
      sessionStorage.setItem(CHECK_FLAG_KEY, JSON.stringify(obj));
      return sessionStorage.getItem(CHECK_FLAG_KEY) !== null;
    } catch {
      return false;
    }
  };

  const clearCheckFlag = () => {
    try {
      sessionStorage.removeItem(CHECK_FLAG_KEY);
    } catch {}
  };

  const loadState = () => {
    try {
      return JSON.parse(localStorage.getItem(STATE_KEY) || "null");
    } catch {
      return null;
    }
  };

  const saveState = (state) => {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch {}
  };

  const recordCheckStart = () => {
    try {
      localStorage.setItem(COOLDOWN_KEY, String(Date.now()));
    } catch {}
  };

  const clearCheckStart = () => {
    try {
      localStorage.removeItem(COOLDOWN_KEY);
    } catch {}
  };

  const getRemainingCooldownMs = () => {
    try {
      const last = Number(localStorage.getItem(COOLDOWN_KEY)) || 0;
      if (!last) return 0;
      return Math.min(CHECK_COOLDOWN_MS, Math.max(0, last + CHECK_COOLDOWN_MS - Date.now()));
    } catch {
      return 0;
    }
  };

  const formatAgo = (tsMs) => {
    const mins = Math.max(0, Math.round((Date.now() - tsMs) / 60000));
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.round(hrs / 24)}d ago`;
  };

  const getFilteredUnseen = (state) => {
    if (!Array.isArray(state?.unseen)) return [];
    return state.unseen.filter(
      (item) =>
        item &&
        typeof item.username === "string" &&
        USERNAME_RE.test(item.username) &&
        WATCH_SET.has(item.username.toLowerCase())
    );
  };

  const findNewMessageAnchor = () => {
    const links = document.querySelectorAll(
      'a[href="/direct/new/"][role="link"], a[href="/direct/new/"]'
    );
    let fallback = null;
    for (const link of links) {
      if (!link.parentElement || link.closest('[hidden], [aria-hidden="true"]')) continue;
      const rect = link.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const linkWrap = link.parentElement;
        const actionsRow = linkWrap.parentElement || linkWrap;
        const insertBefore = actionsRow === linkWrap ? link : linkWrap;
        return { actionsRow, insertBefore };
      }
      if (!fallback) fallback = link;
    }
    if (!fallback) return null;
    const linkWrap = fallback.parentElement;
    const actionsRow = linkWrap.parentElement || linkWrap;
    const insertBefore = actionsRow === linkWrap ? fallback : linkWrap;
    return { actionsRow, insertBefore };
  };

  const createSvgIcon = (size, shapes) => {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.style.display = "block";
    for (const [tag, attrs] of shapes) {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, v);
      }
      svg.appendChild(el);
    }
    return svg;
  };

  // --- STARTUP STATE ---
  const pendingFlag = readCheckFlag();
  const flagActive = Boolean(pendingFlag && pendingFlag.until > Date.now());
  const checkingNow = isHomePath() && flagActive;

  if (isInboxPath() && flagActive) {
    clearCheckFlag();
    saveState({
      checkedAt: Date.now(),
      status: "blocked_by_main",
      trayCount: 0,
      unseen: [],
    });
  } else if (!flagActive && pendingFlag) {
    clearCheckFlag();
  }

  let allowReturn = false;
  let checkFinished = false;
  let hasDirectTray = false;
  let settleTimer = null;
  let timeoutTimer = null;
  let returnGiveUpTimer = null;
  let startResetTimer = null;
  let activeObserver = null;
  let headerObserver = null;
  let observedHeaderRow = null;
  let headerRemountCount = 0;
  let mountObserver = null;
  let mountTimeout = null;
  let mountRafId = null;
  let mountFailed = false;
  let wasInboxRoute = false;
  let startingCheck = false;
  let shieldEl = null;
  let shieldSubEl = null;

  let origFetch = null;
  let patchedFetch = null;
  let origXhrOpen = null;
  let patchedXhrOpen = null;
  let origXhrSend = null;
  let patchedXhrSend = null;
  const xhrUrls = new WeakMap();
  const collectedTray = new Map();
  const scannedScripts = new WeakSet();

  // Panel state (mounted on document.body so header overflow never clips it)
  let panelOpen = false;
  let panelEl = null;
  let panelAnchorBtn = null;
  let currentWrapEl = null;

  const clearReturnTimers = () => {
    clearTimeout(returnGiveUpTimer);
    returnGiveUpTimer = null;
  };

  const setShieldStatus = (text) => {
    if (shieldSubEl && shieldSubEl.isConnected) {
      shieldSubEl.textContent = text;
    }
  };

  const navigateToInbox = (useAssign = false) => {
    if (isInboxPath()) return;
    try {
      if (useAssign) {
        window.location.assign(INBOX_URL);
      } else {
        window.location.replace(INBOX_URL);
      }
    } catch {
      try {
        window.location.href = INBOX_URL;
      } catch {}
    }
  };

  const returnToInbox = () => {
    if (isInboxPath()) return;
    setShieldStatus("Returning to DMs…");
    clearReturnTimers();
    navigateToInbox(false);

    returnGiveUpTimer = setTimeout(() => {
      if (!isInboxPath()) {
        setShieldStatus("Still loading or auto-return stalled — tap Back to DMs below");
      }
    }, RETURN_GIVE_UP_MS);
  };

  const restoreNetworkHooks = () => {
    // Only unwrap if nothing else chained on top; keep orig* intact for chained pass-through
    if (patchedFetch && window.fetch === patchedFetch) {
      window.fetch = origFetch;
      patchedFetch = null;
    }
    if (patchedXhrOpen && XMLHttpRequest.prototype.open === patchedXhrOpen) {
      XMLHttpRequest.prototype.open = origXhrOpen;
      patchedXhrOpen = null;
    }
    if (patchedXhrSend && XMLHttpRequest.prototype.send === patchedXhrSend) {
      XMLHttpRequest.prototype.send = origXhrSend;
      patchedXhrSend = null;
    }
  };

  // --- NAVIGATION API GUARD (blocks redirects to /direct/inbox during manual check) ---
  const onNavigate = (event) => {
    if (!checkingNow || allowReturn || !event.cancelable) return;
    if (event.navigationType !== "replace" && event.navigationType !== "push") return;

    try {
      const dest = new URL(event.destination.url);
      if (dest.origin === window.location.origin && isInboxPathname(dest.pathname)) {
        event.preventDefault();
      }
    } catch {}
  };

  if (checkingNow && window.navigation) {
    window.navigation.addEventListener("navigate", onNavigate);
  }

  const finishStoryCheck = (status) => {
    if (checkFinished) return;
    checkFinished = true;
    allowReturn = true;
    clearTimeout(settleTimer);
    clearTimeout(timeoutTimer);
    clearCheckFlag();
    restoreNetworkHooks();

    if (activeObserver) {
      activeObserver.disconnect();
      activeObserver = null;
    }
    if (window.navigation) {
      window.navigation.removeEventListener("navigate", onNavigate);
    }

    if (status === "ok") {
      const unseen = [];
      for (const entry of collectedTray.values()) {
        if (
          entry.latest > 0 &&
          entry.seen !== null &&
          entry.latest > entry.seen &&
          WATCH_SET.has(entry.username.toLowerCase())
        ) {
          unseen.push(entry);
        }
      }
      unseen.sort((a, b) => b.latest - a.latest);
      saveState({
        checkedAt: Date.now(),
        status: "ok",
        trayCount: collectedTray.size,
        unseen,
      });
    } else if (status === "no_tray") {
      saveState({
        checkedAt: Date.now(),
        status: "no_tray",
        trayCount: 0,
        unseen: [],
      });
    }

    returnToInbox();
  };

  const setCheckButtonsBusy = (busy) => {
    document.querySelectorAll("[data-ig-story-check-btn]").forEach((btn) => {
      btn.disabled = busy;
      btn.style.opacity = busy ? "0.5" : "1";
    });
  };

  const startStoryCheck = () => {
    if (startingCheck) return;

    if (!window.navigation) {
      const msg =
        "This browser lacks the Navigation API, so the add-on can't pause Instagram Ameliorated's redirect.";
      saveState({
        checkedAt: Date.now(),
        status: "no_nav_api",
        trayCount: 0,
        unseen: [],
      });
      ensureInboxWidget(true, true, msg);
      return;
    }

    const remaining = getRemainingCooldownMs();
    if (remaining > 0) {
      const secs = Math.ceil(remaining / 1000);
      const notice = `Cooldown: wait ${secs}s before checking again.`;
      if (panelAnchorBtn && panelAnchorBtn.isConnected) {
        openPanel(panelAnchorBtn, notice);
      } else {
        ensureInboxWidget(false, true, notice);
      }
      return;
    }

    const flagSaved = writeCheckFlag({
      until: Date.now() + CHECK_WINDOW_MS,
      startedAt: Date.now(),
      reloaded: false,
    });
    if (!flagSaved) {
      const msg =
        "sessionStorage is blocked, so the add-on can't safely pause the Home redirect.";
      saveState({
        checkedAt: Date.now(),
        status: "storage_blocked",
        trayCount: 0,
        unseen: [],
      });
      ensureInboxWidget(true, true, msg);
      return;
    }

    startingCheck = true;
    setCheckButtonsBusy(true);
    closePanel();
    recordCheckStart();

    clearTimeout(startResetTimer);
    startResetTimer = setTimeout(() => {
      startResetTimer = null;
      startingCheck = false;
      setCheckButtonsBusy(false);
    }, START_RESET_MS);

    try {
      window.location.href = HOME_URL;
    } catch {
      clearTimeout(startResetTimer);
      startResetTimer = null;
      startingCheck = false;
      clearCheckFlag();
      clearCheckStart();
      setCheckButtonsBusy(false);
    }
  };

  // --- PASSIVE STORY TRAY CAPTURE (active ONLY during manual check on "/") ---
  const updateShieldCount = () => {
    if (collectedTray.size > 0) {
      setShieldStatus(`Scanned ${collectedTray.size} stories… returning to DMs`);
    }
  };

  const scheduleFinish = (isDirectTray) => {
    if (checkFinished) return;
    if (isDirectTray) {
      hasDirectTray = true;
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => finishStoryCheck("ok"), DIRECT_SETTLE_MS);
    } else if (!hasDirectTray && !settleTimer) {
      settleTimer = setTimeout(() => finishStoryCheck("ok"), FALLBACK_SETTLE_MS);
    }
  };

  const ingestReelNode = (node, isDirectTray) => {
    const username = node.user.username;
    if (!USERNAME_RE.test(username)) return;

    const key = username.toLowerCase();
    const latest = Number(node.latest_reel_media) || 0;
    const hasSeen = Object.prototype.hasOwnProperty.call(node, "seen");
    const seen = hasSeen ? Number(node.seen) || 0 : null;
    const muted = Boolean(node.muted);

    const prev = collectedTray.get(key);
    if (prev) {
      prev.latest = Math.max(prev.latest, latest);
      if (seen !== null) {
        prev.seen = prev.seen === null ? seen : Math.max(prev.seen, seen);
      }
      prev.muted = prev.muted || muted;
    } else {
      collectedTray.set(key, { username, latest, seen, muted });
    }

    updateShieldCount();
    scheduleFinish(isDirectTray);
  };

  const walkForTray = (node, budget, depth = 0) => {
    if (!node || typeof node !== "object" || depth > MAX_WALK_DEPTH) return;
    if (++budget.count > MAX_WALK_NODES) return;

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (budget.count > MAX_WALK_NODES) return;
        walkForTray(node[i], budget, depth + 1);
      }
      return;
    }

    const directTray = node.xdt_api__v1__feed__reels_tray?.tray;
    if (Array.isArray(directTray)) {
      for (const item of directTray) {
        if (item?.user?.username && "latest_reel_media" in item) {
          ingestReelNode(item, true);
        }
      }
      return;
    }

    if (
      node.user &&
      typeof node.user.username === "string" &&
      "latest_reel_media" in node &&
      ("seen" in node || "reel_type" in node || node.__typename === "XDTReelDict")
    ) {
      ingestReelNode(node, false);
      return;
    }

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      if (budget.count > MAX_WALK_NODES) return;
      walkForTray(node[keys[i]], budget, depth + 1);
    }
  };

  const processCandidateText = (rawText) => {
    if (!checkingNow || checkFinished || !rawText) return false;
    if (rawText.length > MAX_PAYLOAD_CHARS) return true;
    if (!rawText.includes('"latest_reel_media"')) return false;

    try {
      const cleaned = rawText.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;\s*/, "");
      const parsed = JSON.parse(cleaned);
      walkForTray(parsed, { count: 0 });
      return true;
    } catch {
      return false;
    }
  };

  const scanScriptElement = (el) => {
    if (!checkingNow || checkFinished || scannedScripts.has(el)) return;
    const text = el.textContent;
    if (!text) return;
    if (processCandidateText(text)) {
      scannedScripts.add(el);
    }
  };

  const scanSubtreeForScripts = (root) => {
    if (!checkingNow || checkFinished || !root) return;
    if (root.nodeType === 3) {
      const parent = root.parentElement;
      if (parent && parent.tagName === "SCRIPT" && parent.type === "application/json") {
        scanScriptElement(parent);
      }
      return;
    }
    if (root.nodeType !== 1) return;
    if (root.tagName === "SCRIPT" && root.type === "application/json") {
      scanScriptElement(root);
      return;
    }
    if (root.firstElementChild) {
      const scripts = root.querySelectorAll('script[type="application/json"]');
      for (const s of scripts) scanScriptElement(s);
    }
  };

  if (checkingNow) {
    if (typeof window.fetch === "function") {
      origFetch = window.fetch;
      patchedFetch = function (...args) {
        if (checkFinished) return origFetch.apply(this, args);
        const reqUrl = extractUrl(args[0]);
        const shouldInspect = shouldInspectUrl(reqUrl);
        const promise = origFetch.apply(this, args);
        if (shouldInspect) {
          promise
            .then((res) => {
              if (!res || !res.ok || checkFinished) return;
              const ct = res.headers.get("content-type") || "";
              if (!/json|javascript|text\/plain/i.test(ct)) return;
              const cl = res.headers.get("content-length");
              if (cl !== null && cl !== "") {
                const bytes = Number(cl);
                if (Number.isFinite(bytes) && bytes > MAX_PAYLOAD_CHARS) return;
              }
              try {
                res.clone().text().then(processCandidateText).catch(() => {});
              } catch {}
            })
            .catch(() => {});
        }
        return promise;
      };
      window.fetch = patchedFetch;
    }

    origXhrOpen = XMLHttpRequest.prototype.open;
    origXhrSend = XMLHttpRequest.prototype.send;
    patchedXhrOpen = function (method, url, ...rest) {
      if (!checkFinished) {
        xhrUrls.set(this, extractUrl(url));
      }
      return origXhrOpen.call(this, method, url, ...rest);
    };
    patchedXhrSend = function (...args) {
      if (!checkFinished) {
        const url = xhrUrls.get(this);
        if (shouldInspectUrl(url)) {
          this.addEventListener(
            "load",
            function () {
              if (checkFinished || this.status < 200 || this.status >= 300) return;
              if (this.responseType === "" || this.responseType === "text") {
                processCandidateText(this.responseText);
              } else if (this.responseType === "json" && this.response) {
                walkForTray(this.response, { count: 0 });
              }
            },
            { once: true }
          );
        }
        xhrUrls.delete(this);
      }
      return origXhrSend.apply(this, args);
    };
    XMLHttpRequest.prototype.open = patchedXhrOpen;
    XMLHttpRequest.prototype.send = patchedXhrSend;

    timeoutTimer = setTimeout(() => {
      finishStoryCheck(collectedTray.size > 0 ? "ok" : "no_tray");
    }, NO_TRAY_TIMEOUT_MS);

    window.addEventListener("pagehide", clearReturnTimers);
  }

  // --- CHECK SHIELD UI (attached to <html> so body CSS rules cannot hide it) ---
  const ensureCheckShield = () => {
    if (!checkingNow || !document.documentElement) return;
    if (shieldEl && shieldEl.isConnected) return;

    const existing = document.getElementById("ig-story-check-shield");
    if (existing) {
      shieldEl = existing;
      shieldSubEl = document.getElementById("ig-story-shield-sub");
      return;
    }

    const shield = document.createElement("div");
    shield.id = "ig-story-check-shield";
    shield.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;background:#0b0b0d;color:#f5f5f5;" +
      "touch-action:none;display:flex;flex-direction:column;align-items:center;" +
      "justify-content:center;gap:12px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;" +
      "text-align:center;padding:24px;box-sizing:border-box;";

    const title = document.createElement("div");
    title.textContent = "Checking watchlist stories…";
    title.style.cssText = "font-size:16px;font-weight:600;";

    const sub = document.createElement("div");
    sub.id = "ig-story-shield-sub";
    sub.textContent = "Feed hidden • returning to DMs automatically";
    sub.style.cssText = "font-size:13px;color:#a0a0a8;";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "Back to DMs";
    cancelBtn.style.cssText =
      "margin-top:8px;padding:8px 16px;border-radius:999px;border:1px solid #3a3a42;" +
      "background:#1c1c21;color:#f5f5f5;font-size:13px;cursor:pointer;";
    cancelBtn.addEventListener("click", () => {
      if (checkFinished) {
        navigateToInbox(true);
      } else {
        finishStoryCheck("cancelled");
      }
    });

    shield.append(title, sub, cancelBtn);
    document.documentElement.appendChild(shield);
    shieldEl = shield;
    shieldSubEl = sub;
  };

  // --- INBOX HEADER WIDGET + DROPDOWN PANEL ---
  const onDocClickOutside = (e) => {
    if (!panelOpen || !panelEl) return;
    if (panelEl.contains(e.target)) return;
    if (currentWrapEl && currentWrapEl.contains(e.target)) return;
    closePanel();
  };

  const onDocScroll = (e) => {
    if (!panelOpen || !panelEl) return;
    if (panelEl.contains(e.target)) return;
    closePanel();
  };

  const onKeyDown = (e) => {
    if (e.key === "Escape") closePanel();
  };

  const onViewportChange = () => {
    if (panelOpen && panelEl && panelAnchorBtn && panelAnchorBtn.isConnected) {
      positionPanel(panelEl, panelAnchorBtn);
    } else if (panelOpen) {
      closePanel();
    }
  };

  function closePanel() {
    panelOpen = false;
    if (panelEl) panelEl.style.display = "none";
    document.removeEventListener("click", onDocClickOutside, true);
    document.removeEventListener("scroll", onDocScroll, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("resize", onViewportChange);
    if (window.visualViewport) {
      window.visualViewport.removeEventListener("resize", onViewportChange);
      window.visualViewport.removeEventListener("scroll", onViewportChange);
    }
  }

  const positionPanel = (panel, anchorBtn) => {
    const rect = anchorBtn.getBoundingClientRect();
    const vv = window.visualViewport;
    const visLeft = vv ? vv.offsetLeft : 0;
    const visTop = vv ? vv.offsetTop : 0;
    const visWidth = vv ? vv.width : window.innerWidth;
    const visHeight = vv ? vv.height : window.innerHeight;

    const panelWidth = Math.min(PANEL_WIDTH_PX, Math.max(180, visWidth - VIEWPORT_MARGIN_PX * 2));
    panel.style.width = `${panelWidth}px`;
    panel.style.maxHeight = `${Math.max(160, visHeight - VIEWPORT_MARGIN_PX * 2)}px`;

    const panelHeight = panel.offsetHeight || 160;
    const minTop = visTop + VIEWPORT_MARGIN_PX;
    const maxTop = Math.max(minTop, visTop + visHeight - panelHeight - VIEWPORT_MARGIN_PX);
    const top = Math.round(Math.max(minTop, Math.min(rect.bottom + 8, maxTop)));

    const minLeft = visLeft + VIEWPORT_MARGIN_PX;
    const maxLeft = Math.max(minLeft, visLeft + visWidth - panelWidth - VIEWPORT_MARGIN_PX);
    const left = Math.round(Math.max(minLeft, Math.min(rect.right - panelWidth, maxLeft)));

    panel.style.top = `${top}px`;
    panel.style.left = `${left}px`;
  };

  const renderPanelContent = (panel, notice = "") => {
    const state = loadState();
    const unseen = getFilteredUnseen(state);
    panel.replaceChildren();

    const header = document.createElement("div");
    header.style.cssText =
      "display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-weight:600;";
    const hTitle = document.createElement("span");
    hTitle.textContent = "Watchlist Stories";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.style.cssText =
      "background:none;border:none;color:#a0a0a8;font-size:18px;line-height:1;cursor:pointer;padding:0 2px;";
    closeBtn.addEventListener("click", closePanel);
    header.append(hTitle, closeBtn);
    panel.appendChild(header);

    if (notice) {
      const noteEl = document.createElement("div");
      noteEl.textContent = notice;
      noteEl.style.cssText =
        "margin-bottom:8px;padding:6px 8px;border-radius:8px;background:#2b2316;" +
        "border:1px solid #8a5a10;color:#fbd38d;font-size:12px;line-height:1.35;";
      panel.appendChild(noteEl);
    }

    if (unseen.length > 0) {
      const list = document.createElement("div");
      list.style.cssText =
        "display:flex;flex-direction:column;gap:6px;margin-bottom:8px;" +
        "max-height:40vh;overflow-y:auto;";
      for (const item of unseen) {
        const row = document.createElement("a");
        row.href = `${window.location.origin}/${encodeURIComponent(item.username)}/`;
        row.style.cssText =
          "display:flex;justify-content:space-between;align-items:center;gap:10px;" +
          "padding:6px 8px;border-radius:8px;background:#232329;color:#fff;text-decoration:none;";
        const name = document.createElement("span");
        name.textContent = `@${item.username}${item.muted ? " (muted)" : ""}`;
        const age = document.createElement("span");
        age.textContent = formatAgo(toMs(item.latest));
        age.style.cssText = "font-size:11px;color:#b0b0ba;white-space:nowrap;";
        row.append(name, age);
        list.appendChild(row);
      }
      panel.appendChild(list);
    } else {
      const empty = document.createElement("div");
      empty.style.cssText = "color:#c4c4cc;font-size:12px;line-height:1.4;margin-bottom:8px;";
      if (!state) {
        empty.textContent = "Not checked yet. Tap ↻ to scan stories.";
      } else if (state.status === "no_nav_api") {
        empty.textContent =
          "This browser lacks the Navigation API, so the add-on can't pause Instagram Ameliorated's redirect.";
      } else if (state.status === "storage_blocked") {
        empty.textContent =
          "sessionStorage is blocked, so the add-on can't safely pause the Home redirect.";
      } else if (state.status === "blocked_by_main") {
        empty.textContent =
          "Redirect ran before this add-on. Drag this script ABOVE Instagram Ameliorated in Violentmonkey and confirm Allow User Scripts is enabled in Vivaldi Manage Extensions → Violentmonkey → Details.";
      } else if (state.status === "no_tray") {
        empty.textContent = "No story tray data detected on last check.";
      } else {
        empty.textContent = "No unseen stories from your watchlist.";
      }
      panel.appendChild(empty);
    }

    if (state?.checkedAt) {
      const meta = document.createElement("div");
      meta.style.cssText = "font-size:11px;color:#858590;margin-bottom:8px;";
      meta.textContent =
        state.status === "ok"
          ? `Checked ${formatAgo(state.checkedAt)} • ${state.trayCount} stories in tray`
          : `Last attempt ${formatAgo(state.checkedAt)}`;
      panel.appendChild(meta);
    }

    const panelCheckBtn = document.createElement("button");
    panelCheckBtn.type = "button";
    panelCheckBtn.dataset.igStoryCheckBtn = "1";
    panelCheckBtn.disabled = startingCheck;
    panelCheckBtn.textContent = "↻ Check now";
    panelCheckBtn.style.cssText =
      "width:100%;padding:7px 10px;border-radius:8px;border:none;" +
      "background:#0095f6;color:#fff;font-size:12px;font-weight:600;cursor:pointer;" +
      `opacity:${startingCheck ? "0.5" : "1"};`;
    panelCheckBtn.addEventListener("click", startStoryCheck);
    panel.appendChild(panelCheckBtn);
  };

  const ensurePanel = () => {
    if (!document.body) return null;
    let panel = document.getElementById(PANEL_ID);
    if (!panel) {
      panel = document.createElement("div");
      panel.id = PANEL_ID;
      panel.style.cssText =
        "display:none;position:fixed;z-index:2147483640;box-sizing:border-box;" +
        "overflow-y:auto;background:#16161a;color:#f5f5f5;border:1px solid #303038;" +
        "border-radius:14px;padding:12px;box-shadow:0 8px 24px rgba(0,0,0,0.45);" +
        "font-size:13px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;";
      document.body.appendChild(panel);
    }
    panelEl = panel;
    return panel;
  };

  const openPanel = (anchorBtn, notice = "") => {
    const panel = ensurePanel();
    if (!panel || !anchorBtn) return;
    panelAnchorBtn = anchorBtn;
    renderPanelContent(panel, notice);
    panel.style.visibility = "hidden";
    panel.style.display = "block";
    positionPanel(panel, anchorBtn);
    panel.style.visibility = "visible";

    if (!panelOpen) {
      panelOpen = true;
      document.addEventListener("click", onDocClickOutside, true);
      document.addEventListener("scroll", onDocScroll, { capture: true, passive: true });
      document.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("resize", onViewportChange);
      if (window.visualViewport) {
        window.visualViewport.addEventListener("resize", onViewportChange);
        window.visualViewport.addEventListener("scroll", onViewportChange);
      }
    }
  };

  const stopMountObserver = () => {
    if (mountObserver) {
      mountObserver.disconnect();
      mountObserver = null;
    }
    clearTimeout(mountTimeout);
    mountTimeout = null;
    if (mountRafId !== null) {
      cancelAnimationFrame(mountRafId);
      mountRafId = null;
    }
  };

  const stopHeaderObserver = () => {
    if (headerObserver) {
      headerObserver.disconnect();
      headerObserver = null;
    }
    observedHeaderRow = null;
  };

  const stopBodyObserver = () => {
    if (activeObserver) {
      activeObserver.disconnect();
      activeObserver = null;
    }
  };

  const startBodyObserver = () => {
    if (activeObserver || mountFailed || !isInboxPath() || !document.body) return;
    // Shallow body observer only (no subtree), active strictly on /direct/inbox/
    activeObserver = new MutationObserver(() => {
      if (!isInboxPath()) {
        removeInboxWidget();
        return;
      }
      if (!mountFailed && (!currentWrapEl || !currentWrapEl.isConnected)) {
        ensureInboxWidget();
      }
    });
    activeObserver.observe(document.body, { childList: true });
  };

  const watchHeaderRow = (actionsRow) => {
    if (observedHeaderRow === actionsRow && headerObserver) return;
    stopHeaderObserver();
    observedHeaderRow = actionsRow;
    headerRemountCount = 0;

    // Shallow observer on the header actions row only (zero firing while scrolling/chatting)
    headerObserver = new MutationObserver(() => {
      if (!isInboxPath()) {
        removeInboxWidget();
        return;
      }
      if (!actionsRow.isConnected) {
        stopHeaderObserver();
        headerRemountCount = 0;
        scheduleHeaderMount();
        return;
      }
      const existing = document.getElementById(WRAP_ID);
      if (!existing || existing.parentElement !== actionsRow) {
        if (headerRemountCount >= MAX_HEADER_REMOUNTS) {
          stopHeaderObserver();
          return;
        }
        headerRemountCount += 1;
        ensureInboxWidget(false, false);
      }
    });
    headerObserver.observe(actionsRow, { childList: true });
  };

  const scheduleHeaderMount = () => {
    if (mountFailed || mountObserver || !isInboxPath() || !document.body) return;

    // Temporary rAF-throttled subtree observer that stops immediately once mounted or timed out
    mountObserver = new MutationObserver(() => {
      if (!isInboxPath()) {
        stopMountObserver();
        return;
      }
      if (mountRafId !== null) return;
      mountRafId = requestAnimationFrame(() => {
        mountRafId = null;
        if (!isInboxPath()) {
          stopMountObserver();
          return;
        }
        if (findNewMessageAnchor()) {
          stopMountObserver();
          ensureInboxWidget(false, false);
        }
      });
    });
    mountObserver.observe(document.body, { childList: true, subtree: true });
    mountTimeout = setTimeout(() => {
      stopMountObserver();
      mountFailed = true;
      stopBodyObserver();
    }, HEADER_MOUNT_TIMEOUT_MS);
  };

  const removeInboxWidget = () => {
    closePanel();
    stopMountObserver();
    stopHeaderObserver();
    stopBodyObserver();
    const existingWrap = document.getElementById(WRAP_ID);
    if (existingWrap) existingWrap.remove();
    const existingPanel = document.getElementById(PANEL_ID);
    if (existingPanel) existingPanel.remove();
    currentWrapEl = null;
    panelEl = null;
    panelAnchorBtn = null;
  };

  const ensureInboxWidget = (force = false, startOpen = false, notice = "") => {
    if (!isInboxPath()) {
      removeInboxWidget();
      return;
    }
    if (!document.body) return;

    const anchor = findNewMessageAnchor();
    if (!anchor) {
      scheduleHeaderMount();
      return;
    }
    stopMountObserver();

    const { actionsRow, insertBefore } = anchor;
    const existing = document.getElementById(WRAP_ID);
    if (existing && existing.parentElement === actionsRow && !force) {
      currentWrapEl = existing;
      panelAnchorBtn = existing.querySelector("[data-ig-story-toggle-btn]") || panelAnchorBtn;
      watchHeaderRow(actionsRow);
      if (startOpen && panelAnchorBtn) openPanel(panelAnchorBtn, notice);
      return;
    }

    closePanel();
    if (existing) existing.remove();

    const state = loadState();
    const unseen = getFilteredUnseen(state);
    const hasError =
      state?.status === "no_tray" ||
      state?.status === "blocked_by_main" ||
      state?.status === "no_nav_api" ||
      state?.status === "storage_blocked";

    const wrap = document.createElement("div");
    wrap.id = WRAP_ID;
    wrap.style.cssText =
      "display:inline-flex;align-items:center;gap:6px;margin-right:12px;" +
      "align-self:center;flex-shrink:0;color:inherit;";

    const storiesBtn = document.createElement("button");
    storiesBtn.type = "button";
    storiesBtn.dataset.igStoryToggleBtn = "1";
    storiesBtn.title = "Watchlist stories";
    storiesBtn.setAttribute("aria-label", "Watchlist stories");
    storiesBtn.style.cssText =
      "position:relative;display:inline-flex;align-items:center;justify-content:center;" +
      "padding:4px;margin:0;background:none;border:none;color:inherit;cursor:pointer;" +
      "line-height:1;-webkit-tap-highlight-color:transparent;";

    storiesBtn.appendChild(
      createSvgIcon(24, [
        ["circle", { cx: "12", cy: "12", r: "9.5", "stroke-dasharray": "6.5 3.5" }],
        ["circle", { cx: "12", cy: "12", r: "4.8" }],
      ])
    );

    if (unseen.length > 0) {
      const badge = document.createElement("span");
      badge.textContent = String(unseen.length);
      badge.style.cssText =
        "position:absolute;top:-2px;right:-4px;min-width:16px;height:16px;padding:0 4px;" +
        "border-radius:999px;background:#ff3040;color:#fff;font-size:10px;font-weight:700;" +
        "display:inline-flex;align-items:center;justify-content:center;pointer-events:none;" +
        "font-family:-apple-system,BlinkMacSystemFont,sans-serif;box-sizing:border-box;";
      storiesBtn.appendChild(badge);
    } else if (hasError) {
      const warn = document.createElement("span");
      warn.textContent = "!";
      warn.style.cssText =
        "position:absolute;top:-2px;right:-4px;min-width:16px;height:16px;padding:0 4px;" +
        "border-radius:999px;background:#d97706;color:#fff;font-size:10px;font-weight:700;" +
        "display:inline-flex;align-items:center;justify-content:center;pointer-events:none;" +
        "font-family:-apple-system,BlinkMacSystemFont,sans-serif;box-sizing:border-box;";
      storiesBtn.appendChild(warn);
    }

    storiesBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (panelOpen) {
        closePanel();
      } else {
        openPanel(storiesBtn, "");
      }
    });

    const quickCheckBtn = document.createElement("button");
    quickCheckBtn.type = "button";
    quickCheckBtn.dataset.igStoryCheckBtn = "1";
    quickCheckBtn.disabled = startingCheck;
    quickCheckBtn.title = "Check stories now";
    quickCheckBtn.setAttribute("aria-label", "Check stories now");
    quickCheckBtn.style.cssText =
      "display:inline-flex;align-items:center;justify-content:center;" +
      "padding:4px;margin:0;background:none;border:none;color:inherit;cursor:pointer;" +
      `line-height:1;-webkit-tap-highlight-color:transparent;opacity:${startingCheck ? "0.5" : "1"};`;

    quickCheckBtn.appendChild(
      createSvgIcon(20, [
        ["path", { d: "M21 12a9 9 0 1 1-2.64-6.36" }],
        ["polyline", { points: "21 3 21 9 15 9" }],
      ])
    );

    quickCheckBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      startStoryCheck();
    });

    wrap.append(storiesBtn, quickCheckBtn);
    actionsRow.insertBefore(wrap, insertBefore);

    currentWrapEl = wrap;
    panelAnchorBtn = storiesBtn;
    watchHeaderRow(actionsRow);

    if (startOpen) {
      openPanel(storiesBtn, notice);
    }
  };

  // --- LIFECYCLE ---
  window.addEventListener("pagehide", () => {
    clearTimeout(startResetTimer);
    startResetTimer = null;
  });

  window.addEventListener("pageshow", (event) => {
    clearTimeout(startResetTimer);
    startResetTimer = null;
    startingCheck = false;
    if (checkingNow && event.persisted && checkFinished && !isInboxPath()) {
      returnToInbox();
    } else if (!checkingNow && event.persisted) {
      if (isInboxPath()) {
        mountFailed = false;
        headerRemountCount = 0;
        wasInboxRoute = true;
        startBodyObserver();
        ensureInboxWidget(true, false);
      } else {
        wasInboxRoute = false;
        removeInboxWidget();
      }
    } else {
      setCheckButtonsBusy(false);
    }
  });

  if (checkingNow) {
    activeObserver = new MutationObserver((mutations) => {
      ensureCheckShield();
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          scanSubtreeForScripts(node);
        }
      }
    });
    const startCheckObserver = () => {
      ensureCheckShield();
      scanSubtreeForScripts(document.documentElement);
      activeObserver.observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.documentElement) {
      startCheckObserver();
    } else {
      document.addEventListener("DOMContentLoaded", startCheckObserver, { once: true });
    }
    if (document.readyState === "loading") {
      document.addEventListener(
        "DOMContentLoaded",
        () => scanSubtreeForScripts(document.documentElement),
        { once: true }
      );
    }
  } else {
    const onRouteChange = () => {
      if (isHomePath()) {
        const flag = readCheckFlag();
        if (flag && flag.until > Date.now() && !flag.reloaded) {
          if (writeCheckFlag({ ...flag, reloaded: true })) {
            window.location.reload();
            return;
          }
        }
      }

      if (isInboxPath()) {
        if (!wasInboxRoute) {
          mountFailed = false;
          headerRemountCount = 0;
        }
        wasInboxRoute = true;
        startBodyObserver();
        ensureInboxWidget();
      } else {
        wasInboxRoute = false;
        removeInboxWidget();
      }
    };

    if (window.navigation) {
      window.navigation.addEventListener("currententrychange", onRouteChange);
    } else {
      window.addEventListener("popstate", onRouteChange);
    }

    if (document.body) {
      onRouteChange();
    } else {
      document.addEventListener("DOMContentLoaded", onRouteChange, { once: true });
    }
  }
})();