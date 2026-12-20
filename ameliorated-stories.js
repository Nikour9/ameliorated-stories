// ==UserScript==
// @name         IG Story Watchlist Add-on (for Instagram Ameliorated)
// @namespace    local.ig.story.watchlist.addon
// @version      1.1
// @description  Lightweight, passive Story Watchlist notifier designed for auto-updating Instagram Ameliorated (Mobile) on Vivaldi Android.
// @match        *://*.instagram.com/*
// @grant        none
// @run-at       document-start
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
  const CHECK_WINDOW_MS = 15000;      // Max redirect-bypass window for one manual check
  const NO_TRAY_TIMEOUT_MS = 9000;    // Fallback bounce if no story JSON appears
  const DIRECT_SETTLE_MS = 800;       // Wait briefly after full reels_tray arrives
  const FALLBACK_SETTLE_MS = 2500;    // Wait longer if only lone story nodes appeared
  const MAX_PAYLOAD_CHARS = 10000000; // Guard phone RAM against unexpected huge blobs
  const MAX_WALK_DEPTH = 30;

  const WATCH_SET = new Set(
    WATCHLIST.map((u) => u.trim().replace(/^@/, "").toLowerCase()).filter(Boolean)
  );
  const USERNAME_RE = /^[a-zA-Z0-9._]{1,30}$/;
  const INSPECT_URL_RE = /graphql|reels_tray|\/feed\//i;
  const SKIP_URL_RE = /\/logging|falco|\/ajax\/bz|\/direct_v2\//i;

  // --- HELPERS ---
  const isHomePath = () => {
    const p = window.location.pathname;
    return p === "/" || p === "";
  };

  const isInboxPath = () => {
    const p = window.location.pathname;
    return p === "/direct/inbox/" || p === "/direct/inbox";
  };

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
  let activeObserver = null;
  let startingCheck = false;
  let origFetch = null;
  let origXhrOpen = null;
  let origXhrSend = null;
  const collectedTray = new Map();
  const scannedScripts = new WeakSet();

  const restoreNetworkHooks = () => {
    if (origFetch) {
      window.fetch = origFetch;
      origFetch = null;
    }
    if (origXhrOpen) {
      XMLHttpRequest.prototype.open = origXhrOpen;
      origXhrOpen = null;
    }
    if (origXhrSend) {
      XMLHttpRequest.prototype.send = origXhrSend;
      origXhrSend = null;
    }
  };

  // --- NAVIGATION API GUARD (only blocks exact redirects to INBOX_URL during check) ---
  const onNavigate = (event) => {
    if (!checkingNow || allowReturn || !event.cancelable) return;
    if (event.navigationType !== "replace") return;

    try {
      const dest = new URL(event.destination.url);
      if (dest.href === INBOX_URL) {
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

    if (!isInboxPath()) {
      window.location.replace(INBOX_URL);
    }
  };

  const setCheckButtonsBusy = (busy) => {
    document.querySelectorAll("[data-ig-story-check-btn]").forEach((btn) => {
      btn.disabled = busy;
      btn.style.opacity = busy ? "0.6" : "1";
    });
  };

  const startStoryCheck = () => {
    if (startingCheck) return;
    if (!window.navigation) {
      saveState({
        checkedAt: Date.now(),
        status: "no_nav_api",
        trayCount: 0,
        unseen: [],
      });
      ensureInboxWidget(true, true);
      return;
    }

    startingCheck = true;
    setCheckButtonsBusy(true);
    try {
      sessionStorage.setItem(
        CHECK_FLAG_KEY,
        JSON.stringify({ until: Date.now() + CHECK_WINDOW_MS, startedAt: Date.now() })
      );
    } catch {}
    window.location.href = HOME_URL;
  };

  // --- PASSIVE STORY TRAY CAPTURE (active ONLY during manual check on "/") ---
  const updateShieldCount = () => {
    const sub = document.getElementById("ig-story-shield-sub");
    if (sub && collectedTray.size > 0) {
      sub.textContent = `Scanned ${collectedTray.size} stories… returning to DMs`;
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
    const seen = Number(node.seen) || 0;
    const muted = Boolean(node.muted);

    const prev = collectedTray.get(key);
    if (prev) {
      prev.latest = Math.max(prev.latest, latest);
      prev.seen = Math.max(prev.seen, seen);
      prev.muted = prev.muted || muted;
    } else {
      collectedTray.set(key, { username, latest, seen, muted });
    }

    updateShieldCount();
    scheduleFinish(isDirectTray);
  };

  const walkForTray = (node, visited, depth = 0) => {
    if (!node || typeof node !== "object" || depth > MAX_WALK_DEPTH) return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walkForTray(node[i], visited, depth + 1);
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

    for (const k of Object.keys(node)) {
      walkForTray(node[k], visited, depth + 1);
    }
  };

  const processCandidateText = (rawText) => {
    if (!checkingNow || checkFinished || !rawText) return;
    if (rawText.length > MAX_PAYLOAD_CHARS) return;
    if (!rawText.includes('"latest_reel_media"')) return;

    try {
      const cleaned = rawText.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;\s*/, "");
      const parsed = JSON.parse(cleaned);
      walkForTray(parsed, new WeakSet());
    } catch {}
  };

  const scanScriptElement = (el) => {
    if (!checkingNow || checkFinished || scannedScripts.has(el)) return;
    scannedScripts.add(el);
    processCandidateText(el.textContent);
  };

  const scanSubtreeForScripts = (root) => {
    if (!checkingNow || checkFinished || !root || root.nodeType !== 1) return;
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
      window.fetch = function (...args) {
        const reqUrl = extractUrl(args[0]);
        const shouldInspect = shouldInspectUrl(reqUrl);
        const promise = origFetch.apply(this, args);
        if (shouldInspect && !checkFinished) {
          promise
            .then((res) => {
              if (!res || !res.ok || checkFinished) return;
              const ct = res.headers.get("content-type") || "";
              if (!/json|javascript|text\/plain/i.test(ct)) return;
              try {
                res.clone().text().then(processCandidateText).catch(() => {});
              } catch {}
            })
            .catch(() => {});
        }
        return promise;
      };
    }

    origXhrOpen = XMLHttpRequest.prototype.open;
    origXhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__igStoryUrl = extractUrl(url);
      return origXhrOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (!checkFinished && shouldInspectUrl(this.__igStoryUrl)) {
        this.addEventListener(
          "load",
          function () {
            if (checkFinished || this.status < 200 || this.status >= 300) return;
            if (this.responseType === "" || this.responseType === "text") {
              processCandidateText(this.responseText);
            } else if (this.responseType === "json" && this.response) {
              walkForTray(this.response, new WeakSet());
            }
          },
          { once: true }
        );
      }
      return origXhrSend.apply(this, args);
    };

    timeoutTimer = setTimeout(() => {
      finishStoryCheck(collectedTray.size > 0 ? "ok" : "no_tray");
    }, NO_TRAY_TIMEOUT_MS);
  }

  // --- CHECK SHIELD UI ---
  const ensureCheckShield = () => {
    if (!checkingNow || !document.body || document.getElementById("ig-story-check-shield")) return;

    const shield = document.createElement("div");
    shield.id = "ig-story-check-shield";
    shield.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;background:#0b0b0d;color:#f5f5f5;" +
      "touch-action:none;display:flex;flex-direction:column;align-items:center;" +
      "justify-content:center;gap:12px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;" +
      "text-align:center;padding:24px;";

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
    cancelBtn.addEventListener("click", () => finishStoryCheck("cancelled"));

    shield.append(title, sub, cancelBtn);
    document.body.appendChild(shield);
  };

  // --- INBOX FLOATING WIDGET ---
  const renderPanelContent = (panel) => {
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
    closeBtn.addEventListener("click", () => {
      panel.style.display = "none";
    });
    header.append(hTitle, closeBtn);
    panel.appendChild(header);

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
      `opacity:${startingCheck ? "0.6" : "1"};`;
    panelCheckBtn.addEventListener("click", startStoryCheck);
    panel.appendChild(panelCheckBtn);
  };

  const ensureInboxWidget = (force = false, startOpen = false) => {
    const existing = document.getElementById("ig-story-notifier-wrap");
    if (!isInboxPath()) {
      if (existing) existing.remove();
      return;
    }
    if (!document.body) return;
    if (existing && !force) return;
    if (existing) existing.remove();

    const state = loadState();
    const unseen = getFilteredUnseen(state);
    const hasError =
      state?.status === "no_tray" ||
      state?.status === "blocked_by_main" ||
      state?.status === "no_nav_api";

    const wrap = document.createElement("div");
    wrap.id = "ig-story-notifier-wrap";
    wrap.style.cssText =
      "position:fixed;right:14px;bottom:calc(18px + env(safe-area-inset-bottom, 0px));" +
      "z-index:2147483640;display:flex;flex-direction:column;align-items:flex-end;gap:8px;" +
      "font-family:-apple-system,BlinkMacSystemFont,sans-serif;";

    const panel = document.createElement("div");
    panel.style.cssText =
      `display:${startOpen ? "block" : "none"};min-width:230px;max-width:290px;` +
      "background:#16161a;color:#f5f5f5;border:1px solid #303038;border-radius:14px;" +
      "padding:12px;box-shadow:0 8px 24px rgba(0,0,0,0.45);font-size:13px;";
    if (startOpen) renderPanelContent(panel);

    const pill = document.createElement("div");
    pill.style.cssText =
      "display:flex;align-items:center;border-radius:999px;overflow:hidden;" +
      "background:#1e1e24;border:1px solid #383842;box-shadow:0 4px 14px rgba(0,0,0,0.4);";

    const listBtn = document.createElement("button");
    listBtn.type = "button";
    listBtn.style.cssText =
      "display:flex;align-items:center;gap:6px;padding:8px 10px 8px 12px;" +
      "background:none;border:none;color:#f5f5f5;font-size:12px;font-weight:600;cursor:pointer;";
    const labelSpan = document.createElement("span");
    labelSpan.textContent = "Stories";
    listBtn.appendChild(labelSpan);

    if (unseen.length > 0) {
      const badge = document.createElement("span");
      badge.textContent = String(unseen.length);
      badge.style.cssText =
        "min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:#ff3040;" +
        "color:#fff;font-size:11px;display:inline-flex;align-items:center;justify-content:center;";
      listBtn.appendChild(badge);
    } else if (hasError) {
      const warn = document.createElement("span");
      warn.textContent = "!";
      warn.style.cssText =
        "min-width:18px;height:18px;border-radius:999px;background:#d97706;" +
        "color:#fff;font-size:11px;display:inline-flex;align-items:center;justify-content:center;";
      listBtn.appendChild(warn);
    }

    listBtn.addEventListener("click", () => {
      const opening = panel.style.display === "none";
      if (opening) renderPanelContent(panel);
      panel.style.display = opening ? "block" : "none";
    });

    const quickCheckBtn = document.createElement("button");
    quickCheckBtn.type = "button";
    quickCheckBtn.dataset.igStoryCheckBtn = "1";
    quickCheckBtn.disabled = startingCheck;
    quickCheckBtn.title = "Check stories now";
    quickCheckBtn.textContent = "↻";
    quickCheckBtn.style.cssText =
      "padding:8px 12px 8px 10px;background:#2a2a32;border:none;border-left:1px solid #383842;" +
      "color:#f5f5f5;font-size:14px;font-weight:700;cursor:pointer;" +
      `opacity:${startingCheck ? "0.6" : "1"};`;
    quickCheckBtn.addEventListener("click", startStoryCheck);

    pill.append(listBtn, quickCheckBtn);
    wrap.append(panel, pill);
    document.body.appendChild(wrap);
  };

  // --- LIFECYCLE (lean on normal pages; active observer only during check) ---
  window.addEventListener("pageshow", (event) => {
    startingCheck = false;
    if (!checkingNow && event.persisted) {
      ensureInboxWidget(true, false);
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
  } else {
    const startNormalMode = () => {
      ensureInboxWidget();
      // Shallow body observer only (no subtree) so chatting/scrolling never wakes this script
      if (document.body) {
        activeObserver = new MutationObserver(() => ensureInboxWidget());
        activeObserver.observe(document.body, { childList: true });
      }
    };

    if (window.navigation) {
      window.navigation.addEventListener("currententrychange", () => ensureInboxWidget());
    } else {
      window.addEventListener("popstate", () => ensureInboxWidget());
    }

    if (document.body) {
      startNormalMode();
    } else {
      document.addEventListener("DOMContentLoaded", startNormalMode, { once: true });
    }
  }
})();