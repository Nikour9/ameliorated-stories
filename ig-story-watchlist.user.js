// ==UserScript==
// @name         IG Story Watchlist Add-on (for Instagram Ameliorated)
// @namespace    local.ig.story.watchlist.addon
// @version      2.3.1
// @description  Check from your DMs whether a short list of people have new Stories, without opening the Home feed.
// @author       Nikour9
// @license      GPL-3.0
// @homepageURL  https://github.com/Nikour9/ameliorated-stories
// @supportURL   https://github.com/Nikour9/ameliorated-stories/issues
// @updateURL    https://raw.githubusercontent.com/Nikour9/ameliorated-stories/main/ig-story-watchlist.user.js
// @downloadURL  https://raw.githubusercontent.com/Nikour9/ameliorated-stories/main/ig-story-watchlist.user.js
// @match        https://www.instagram.com/*
// @run-at       document-end
// @inject-into  content
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// ==/UserScript==

// Your watchlist is NOT stored in this file. Add people from the popup in your DMs.
//
// Safety rules (test/safety.test.js enforces the ones that can be read from the code):
//   - One request per check: a plain GET of Instagram's Home page, never retried.
//   - Automatic checks are off unless you turn them on. Even then they only happen while you are looking
//     at your inbox, at most every 3 hours and 6 times a day, and any trouble turns them off again.
//   - Never reads cookies, never uses or saves login tokens, never likes, follows, messages or marks as seen.
//   - Loads no pictures: Instagram could see which ones, and work out who is on your list.
//   - Runs isolated from Instagram's own scripts, and keeps its data in the userscript manager.
//   - Stops by itself when Instagram says to slow down or asks for account confirmation.

(function () {
  'use strict';

  const VERSION = '2.3.1';
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  const COOLDOWN = MINUTE;         // minimum gap between checks
  const MAX_PER_HOUR = 10;
  const AUTO_GAP = 3 * HOUR;       // automatic checks: minimum time since any check
  const AUTO_MAX_PER_DAY = 6;
  const AUTO_DELAY = 5 * 1000;     // how long you must stay in the inbox first
  const HOME_URL = 'https://www.instagram.com/';
  const ENDS_SOON = 3 * HOUR;      // label new Stories with less time left than this
  const FETCH_TIMEOUT = 30 * 1000;
  const PLACE_DELAY = 300;         // how often page changes may trigger a look at the header
  const FLOAT_AFTER = 6 * 1000;    // no "New message" button by then: float instead
  const TAP_GUARD = 700;           // ignore taps on a ring this soon after the list moved
  const MAX_REMOVALS = 5;          // Instagram keeps removing the icons: float instead

  // ---------------------------------------------------------------------------
  // Rules: no page access here, covered by test/rules.test.js
  // ---------------------------------------------------------------------------

  const USERNAME_RE = /^[a-z0-9._]{1,30}$/;
  const TRAY_KEY = 'xdt_api__v1__feed__reels_tray';
  // First path segments that are Instagram pages, not people.
  const NOT_PEOPLE = new Set([
    'about', 'accounts', 'api', 'archive', 'auth_platform', 'challenge', 'direct', 'explore',
    'highlights', 'legal', 'notifications', 'p', 'reel', 'reels', 'share', 'stories', 'tv', 'web', 'your_activity',
  ]);

  const isPerson = (name) => USERNAME_RE.test(name) && !NOT_PEOPLE.has(name);

  // Accepts "@name", profile or story links, lists, and lines pasted from the v1 WATCHLIST.
  function parseUsernames(text) {
    const quoted = [...text.matchAll(/["'`]([^"'`\n]+)["'`]/g)].map((m) => m[1]);
    const tokens = quoted.length ? quoted : text.split(/[\s,;]+/);
    const names = new Set();
    const rejected = [];
    for (const token of tokens) {
      const raw = token.trim();
      if (!raw) continue;
      const link = /instagram\.com\/(?:stories\/|_u\/)?([^/?#]+)/i.exec(raw);
      const name = (link ? link[1] : raw).replace(/^@/, '').toLowerCase();
      if (isPerson(name)) names.add(name);
      else rejected.push(raw);
    }
    return { names: [...names], rejected };
  }

  function profileFromPath(pathname) {
    const m = /^\/([^/]+)(?:\/(?:reels|tagged|reposts))?\/?$/.exec(pathname);
    const name = m ? m[1].toLowerCase() : '';
    return isPerson(name) ? name : null;
  }

  function storyOwnerFromPath(pathname) {
    const m = /^\/stories\/([^/]+)(?:\/|$)/.exec(pathname);
    const name = m ? m[1].toLowerCase() : '';
    return isPerson(name) ? name : null;
  }

  function findTrays(root) {
    const found = [];
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      const tray = node[TRAY_KEY]?.tray;
      if (Array.isArray(tray)) found.push(tray);
      else for (const key in node) stack.push(node[key]);
    }
    return found;
  }

  // Reads the story list out of the page text. The page is never rendered and its scripts never run.
  // Returns null when there is no list, which is different from an empty one.
  function extractTray(html) {
    const needle = `"${TRAY_KEY}"`;
    let items = null;
    let at = html.indexOf(needle);
    while (at !== -1) {
      const open = html.lastIndexOf('<script', at);
      const start = html.indexOf('>', open) + 1;
      const end = html.indexOf('</script', at);
      if (end === -1) break;
      if (open !== -1 && start <= at) {
        try {
          for (const tray of findTrays(JSON.parse(html.slice(start, end)))) {
            items = (items || []).concat(tray);
          }
        } catch {
          // Not a JSON block: keep looking.
        }
      }
      at = html.indexOf(needle, end);
    }
    return items;
  }

  // Keeps only watched accounts. Everyone else in the list is counted, then forgotten.
  function readTray(items, watchlist) {
    const watched = new Set(watchlist);
    const stories = [];
    const everyone = new Set();
    for (const item of items) {
      const name = item?.user?.username;
      if (typeof name !== 'string' || !('latest_reel_media' in item)) continue;
      const key = name.toLowerCase();
      everyone.add(key);
      const latest = (Number(item.latest_reel_media) || 0) * 1000;
      if (!watched.has(key) || !latest) continue;
      stories.push([key, {
        latest,
        seen: 'seen' in item ? (Number(item.seen) || 0) * 1000 : null,
        muted: Boolean(item.muted),
        count: Number.isInteger(item.media_count) && item.media_count > 0 ? item.media_count : null,
        closeFriends: item.has_besties_media === true,
      }]);
    }
    return { total: everyone.size, stories: Object.fromEntries(stories) };
  }

  function pageKind(url) {
    let path;
    try {
      path = new URL(url).pathname;
    } catch {
      return 'other';
    }
    if (path === '/') return 'home';
    if (path.startsWith('/accounts/login')) return 'login';
    if (/^\/(challenge|auth_platform|consent|accounts\/(suspended|disabled))\b/.test(path)) return 'challenge';
    return 'other';
  }

  // Turns one response into either { code: 'ok', total, stories } or { code: <problem> }.
  function readHome({ status, url, html }, watchlist) {
    const page = pageKind(url);
    const facts = {
      status,
      page,
      kb: Math.round(html.length / 1024),
      blocks: html.split('type="application/json"').length - 1,
      hasKey: html.includes(TRAY_KEY),
    };
    const result = (code, extra) => ({ code, facts, ...extra });

    if (status === 429) return result('rate_limited');
    if (page === 'challenge') return result('challenge');
    if (page === 'login' || status === 401) return result('login');
    if (status === 403) return result('blocked');
    if (status < 200 || status >= 300) return result('server');

    const items = extractTray(html);
    if (items) {
      const { total, stories } = readTray(items, watchlist);
      facts.items = items.length;
      facts.readable = total;
      facts.counts = items.some((item) => item?.media_count > 0);
      facts.closeFriends = items.some((item) => typeof item?.has_besties_media === 'boolean');
      if (items.length && !total) return result('bad_tray');
      return result('ok', { total, stories });
    }
    // Instagram can also show these pages at "/" without redirecting.
    if (/"routePath":"\\?\/(challenge|auth_platform|accounts\\?\/suspended)/.test(html)) return result('challenge');
    if (/"is_logged_out_user(_ssr)?":true/.test(html)) return result('login');
    return result('no_tray');
  }

  // The gate decides whether a check may start: { starts, lockUntil, strikes, confirm }.
  function gateStatus(gate, now) {
    if (gate.confirm) return { open: false, reason: 'challenge' };
    const lock = gate.lockUntil || 0;
    // Locks last a day at most. Anything longer means the phone's clock changed, so ignore it.
    if (lock > now && lock <= now + DAY) return { open: false, reason: 'locked', until: lock };
    const recent = recentStarts(gate, now);
    const last = Math.max(0, ...recent);
    if (last + COOLDOWN > now) return { open: false, reason: 'cooldown', until: last + COOLDOWN };
    if (recent.length >= MAX_PER_HOUR) return { open: false, reason: 'hourly', until: Math.min(...recent) + HOUR };
    return { open: true };
  }

  const recentStarts = (gate, now) => (gate.starts || []).filter((t) => t <= now && now - t < HOUR);

  function gateAfter(gate, code, retryAfterSeconds, now) {
    if (code === 'ok') return { ...gate, strikes: 0, lockUntil: 0 };
    if (code === 'challenge') return { ...gate, confirm: true };
    if (code === 'rate_limited' || code === 'blocked') {
      const strikes = (gate.strikes || 0) + 1;
      const wait = Math.max(HOUR * 2 ** (strikes - 1), (retryAfterSeconds || 0) * 1000);
      return { ...gate, strikes, lockUntil: now + Math.min(wait, DAY) };
    }
    return gate;
  }

  // Problems that turn automatic checks off until the user turns them back on.
  // A bad connection isn't one: it just waits for the next turn.
  const AUTO_STOPPERS = ['rate_limited', 'blocked', 'login', 'challenge', 'no_tray', 'bad_tray'];

  // When the limits next allow an automatic check, or null while checks wait for the user.
  // auto is { on, starts, stoppedBy }.
  function autoNextAt(auto, gate, result, now) {
    const status = gateStatus(gate, now);
    if (status.reason === 'challenge') return null;
    // Times in the future mean the phone's clock changed, so they are ignored.
    const past = [gate.last, result?.at, ...(gate.starts || []), ...(auto.starts || [])].filter((t) => t <= now);
    const today = autoStartsToday(auto, now);
    return Math.max(
      past.length ? Math.max(...past) + AUTO_GAP : 0,
      today.length >= AUTO_MAX_PER_DAY ? Math.min(...today) + DAY : 0,
      status.until || 0,
    );
  }

  function autoDue(auto, gate, result, now) {
    const next = autoNextAt(auto, gate, result, now);
    return auto.on === true && next !== null && next <= now;
  }

  const autoStartsToday = (auto, now) => (auto.starts || []).filter((t) => t <= now && now - t < DAY);

  function autoAfter(auto, code) {
    return auto.on && AUTO_STOPPERS.includes(code) ? { ...auto, on: false, stoppedBy: code } : auto;
  }

  // Plain lookups would find built-in properties for a username like "constructor".
  const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : undefined);

  // What to show for one person: new | has | opened | seen | none | unchecked.
  function storyStatus(name, { result, opened }, now) {
    if (!result?.checked?.includes(name)) return { kind: 'unchecked' };
    const story = own(result.stories, name);
    if (!story || now - story.latest >= DAY) return { kind: 'none' };
    const { latest, seen, muted, count, closeFriends } = story;
    const details = { latest, muted, count, closeFriends };
    if ((own(opened, name) || 0) >= latest) return { kind: 'opened', ...details };
    if (seen === null) return { kind: 'has', ...details };
    return { kind: latest > seen ? 'new' : 'seen', ...details };
  }

  const KIND_ORDER = ['new', 'has', 'opened', 'seen', 'none', 'unchecked'];

  function listStatuses(watchlist, data, now) {
    return watchlist
      .map((name) => ({ name, ...storyStatus(name, data, now) }))
      .sort((a, b) =>
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
        (b.latest || 0) - (a.latest || 0) ||
        a.name.localeCompare(b.name));
  }

  function formatAgo(then, now) {
    const minutes = Math.max(0, Math.floor((now - then) / MINUTE));
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
  }

  // Time until a Story disappears, or null when there is plenty left.
  function formatLeft(latest, now) {
    const left = latest + DAY - now;
    if (left <= 0 || left >= ENDS_SOON) return null;
    return left < HOUR ? `${Math.max(1, Math.floor(left / MINUTE))}m` : `${Math.floor(left / HOUR)}h`;
  }

  function formatClock(then, now) {
    const time = new Date(then).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return new Date(then).toDateString() === new Date(now).toDateString() ? time : `${time} tomorrow`;
  }

  function formatWait(ms) {
    const seconds = Math.max(1, Math.ceil(ms / 1000));
    if (seconds < 100) return `${seconds}s`;
    return seconds <= 90 * 60 ? `${Math.ceil(seconds / 60)} min` : `${Math.ceil(seconds / 3600)} hours`;
  }

  if (typeof module === 'object' && module && module.exports) {
    module.exports = {
      parseUsernames, profileFromPath, storyOwnerFromPath, extractTray, readTray, readHome,
      gateStatus, gateAfter, autoDue, autoNextAt, autoAfter, storyStatus, listStatuses,
      formatAgo, formatWait, formatLeft, formatClock,
    };
    return;
  }

  // ---------------------------------------------------------------------------
  // Saved data: lives in the userscript manager, where Instagram can't read it
  // ---------------------------------------------------------------------------

  const read = (key, fallback) => GM_getValue(key, fallback) ?? fallback;
  const getWatchlist = () => {
    const list = read('watchlist', []);
    return Array.isArray(list) ? list.filter((n) => typeof n === 'string' && isPerson(n)) : [];
  };
  const getStories = () => ({ result: read('result', null), opened: read('opened', {}) });
  const getGate = () => read('gate', {});
  const getAuto = () => read('auto', {});

  // v1 left usernames in storage that Instagram's own scripts can read.
  function removeV1Data() {
    if (read('v1Removed', false)) return;
    try {
      localStorage.removeItem('ig_story_addon_state');
      localStorage.removeItem('ig_story_addon_last_check');
      sessionStorage.removeItem('ig_story_addon_check');
      GM_setValue('v1Removed', true);
    } catch {
      // Page storage is blocked, so there is nothing to clean up.
    }
  }

  // ---------------------------------------------------------------------------
  // The check
  // ---------------------------------------------------------------------------

  const PROBLEMS = {
    offline: "You're offline, so nothing was sent.",
    network: "Couldn't reach Instagram. Your last results are unchanged.",
    timeout: 'Instagram took too long to answer. Your last results are unchanged.',
    server: 'Instagram had a problem on its side. Your last results are unchanged.',
    login: "Instagram says you're logged out. Log in, then check again.",
    challenge: 'Instagram wants you to confirm something about your account, so checks are paused. Sort that out in Instagram first, then resume.',
    rate_limited: 'Instagram asked to slow down, so checks pause for at least an hour.',
    blocked: 'Instagram refused the check, so checks pause for at least an hour.',
    no_tray: 'The page loaded, but the story list was missing. Instagram may have changed something.',
    bad_tray: "The story list is in a format this version can't read. Instagram may have changed something.",
  };

  let running = null; // AbortController of the check in progress

  async function runCheck(options) {
    const automatic = options?.automatic === true;
    if (running) return;
    if (!getWatchlist().length) {
      openPanel();
      return;
    }
    const startedAt = Date.now();
    const gate = getGate();
    if (!gateStatus(gate, startedAt).open) {
      openPanel();
      return;
    }
    if (navigator.onLine === false) {
      finishWithProblem('offline');
      return;
    }
    // Counted before the request, so a crash or a closed tab can't skip the limits.
    GM_setValue('gate', { ...gate, last: startedAt, starts: [...recentStarts(gate, startedAt), startedAt] });
    if (automatic) {
      const auto = getAuto();
      GM_setValue('auto', { ...auto, starts: [...autoStartsToday(auto, startedAt), startedAt] });
    }

    running = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      running.abort();
    }, FETCH_TIMEOUT);
    if (!automatic) flash = null;
    render();

    let outcome;
    let retryAfter = 0;
    try {
      const response = await fetch(HOME_URL, {
        credentials: 'same-origin',
        headers: { Accept: 'text/html' },
        signal: running.signal,
      });
      retryAfter = Number(response.headers.get('retry-after')) || 0;
      // A refusal counts even if the rest of the page never arrives.
      const html = response.ok ? await response.text() : '';
      // Read the watchlist now: it may have been edited while the page was loading.
      outcome = readHome({ status: response.status, url: response.url, html }, getWatchlist());
    } catch {
      outcome = { code: timedOut ? 'timeout' : running.signal.aborted ? 'cancelled' : 'network' };
    }
    clearTimeout(timer);
    running = null;

    const now = Date.now();
    const { code, facts } = outcome;
    if (code === 'cancelled') {
      render();
      return;
    }
    GM_setValue('gate', gateAfter(getGate(), code, retryAfter, now));
    GM_setValue('auto', autoAfter(getAuto(), code));
    GM_setValue('report', { code, facts, automatic, at: now, ms: now - startedAt });
    if (code !== 'ok') {
      finishWithProblem(code, automatic);
      return;
    }
    const checked = getWatchlist();
    GM_setValue('result', { at: now, total: outcome.total, checked, stories: outcome.stories });
    GM_setValue('opened', {}); // Instagram's own "seen" information is fresher than ours
    GM_setValue('problem', null);
    render();
    if (!automatic && !panel.matches(':popover-open')) {
      const statuses = listStatuses(checked, getStories(), now);
      const fresh = statuses.filter((s) => s.kind === 'new');
      const found = fresh.length ? fresh : statuses.filter((s) => s.kind === 'has'); // "has": Instagram didn't say if you saw it
      const names = found.slice(0, 3).map((s) => `@${s.name}`).join(', ');
      const more = found.length > 3 ? ` and ${found.length - 3} more` : '';
      showToast(found.length ? `${fresh.length ? 'New' : 'Stories'}: ${names}${more}` : 'No new stories from your list');
    }
  }

  // Automatic checks stay quiet: the orange dot and the popup tell the story.
  function finishWithProblem(code, quiet = false) {
    GM_setValue('problem', { code, at: Date.now() });
    render();
    if (!quiet && !panel.matches(':popover-open')) showToast(PROBLEMS[code]);
  }

  // Called when the inbox opens or comes back into view. Waits once, then checks only if one is due.
  let autoTimer = 0;
  function considerAutoCheck() {
    clearTimeout(autoTimer);
    if (canAutoCheck()) {
      autoTimer = setTimeout(() => {
        if (canAutoCheck()) runCheck({ automatic: true });
      }, AUTO_DELAY);
    }
  }

  function canAutoCheck() {
    return isInbox() && !document.hidden && !running && navigator.onLine !== false && !navigator.connection?.saveData &&
      getWatchlist().length > 0 && autoDue(getAuto(), getGate(), read('result', null), Date.now());
  }

  function toggleAuto() {
    const { starts } = getAuto(); // kept, so switching off and on can't reset the daily limit
    GM_setValue('auto', { on: !getAuto().on, starts });
    render();
  }

  // Contains no usernames, tokens or page content, so it is safe to post publicly.
  function buildReport() {
    const report = read('report', null);
    if (!report) return `IG Story Watchlist ${VERSION}\nNo check has finished yet.`;
    const f = report.facts || {};
    return [
      `IG Story Watchlist ${VERSION}`,
      `Result: ${report.code} (HTTP ${f.status ?? '-'}, page: ${f.page ?? '-'})`,
      `Page: ${f.kb ?? '-'} KB, ${f.blocks ?? '-'} data blocks, story key present: ${f.hasKey ?? '-'}`,
      `Story list: ${f.items ?? '-'} entries, ${f.readable ?? '-'} readable`,
      `Extras: story counts ${f.counts ?? '-'}, close friends ${f.closeFriends ?? '-'}`,
      `Started: ${report.automatic ? 'automatically' : 'by hand'}, automatic checks ${getAuto().on ? 'on' : 'off'}`,
      `Took: ${(report.ms / 1000).toFixed(1)}s at ${new Date(report.at).toISOString()}`,
      `Browser: ${navigator.userAgent}`,
    ].join('\n');
  }

  // ---------------------------------------------------------------------------
  // Interface: one element with a closed shadow root, so the page's styles and
  // scripts (Instagram's and Ameliorated's) can't reach into it or read names
  // ---------------------------------------------------------------------------

  const CSS = `
    /* No height of its own: the tap areas are taller than Instagram's icons and would stretch its header row. */
    :host { all: initial; display: inline-flex; align-items: center; height: 0; align-self: center; flex: none; color: inherit; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .root { display: flex; --bg: #fff; --fg: #0f1419; --dim: #5f6771; --line: #dfe2e6; --soft: #f1f3f5;
      --blue: #0074cc; --red: #e0233a; --warn-bg: #fff4dc; --warn-fg: #6b4500; --warn-text: #9a5b00; --ring-off: #c3c8ce;
      font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: inherit; }
    .root[data-theme="dark"] { --bg: #1b1d21; --fg: #f3f4f6; --dim: #a5abb4; --line: #363a41; --soft: #282b31;
      --blue: #4aa8f5; --red: #ff4d62; --warn-bg: #3a2d12; --warn-fg: #ffd68a; --warn-text: #ffb84d; --ring-off: #545a63; }
    button { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0;
      cursor: pointer; -webkit-tap-highlight-color: transparent; }
    :focus-visible { outline: 2px solid var(--blue); outline-offset: 1px; border-radius: 8px; }
    .bar { display: inline-flex; align-items: center; margin-right: 4px; }
    .bar.floating { position: fixed; right: 12px; bottom: 76px; z-index: 2147483000; margin: 0; padding: 0 4px;
      background: var(--bg); color: var(--fg); border: 1px solid var(--line); border-radius: 999px;
      box-shadow: 0 2px 10px rgb(0 0 0 / .25); }
    .icon { position: relative; width: 40px; height: 40px; display: grid; place-items: center; }
    svg { display: block; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .badge { position: absolute; top: 2px; right: 0; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px;
      background: #e0233a; color: #fff; font-size: 11px; line-height: 18px; font-weight: 700; text-align: center; }
    .dot { position: absolute; top: 7px; right: 6px; width: 9px; height: 9px; border-radius: 50%; background: #e08a00; }
    .busy svg { animation: spin 1s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .busy svg { animation: none; opacity: .4; } }

    .panel, .toast { position: fixed; inset: auto; margin: 0; border: 1px solid var(--line); background: var(--bg); color: var(--fg);
      box-shadow: 0 8px 28px rgb(0 0 0 / .3); }
    .panel { width: min(340px, calc(100vw - 16px)); padding: 12px; border-radius: 14px; overflow-y: auto; overscroll-behavior: contain; }
    .head { display: flex; align-items: center; gap: 4px; margin-bottom: 8px; }
    h2 { flex: 1; margin: 0; font-size: 16px; font-weight: 650; }
    .text-btn { min-height: 40px; padding: 0 10px; color: var(--blue); font-weight: 600; }
    .close { width: 40px; height: 40px; font-size: 22px; line-height: 1; color: var(--dim); }
    .notice { margin-bottom: 10px; padding: 8px 10px; border-radius: 10px; background: var(--warn-bg); color: var(--warn-fg); }
    .notice { white-space: pre-line; overflow-wrap: anywhere; user-select: text; }
    .notice.info { background: var(--soft); color: var(--fg); }
    .notice button { display: block; min-height: 36px; font-weight: 650; text-decoration: underline; }
    form { display: flex; gap: 8px; margin-bottom: 10px; }
    input { flex: 1; min-width: 0; height: 44px; padding: 0 12px; font: 16px system-ui, sans-serif; color: var(--fg);
      background: var(--soft); border: 1px solid var(--line); border-radius: 10px; }
    input::placeholder { color: var(--dim); opacity: 1; }
    .hint { margin: 0 0 10px; color: var(--dim); }
    ul { list-style: none; margin: 0 0 8px; padding: 0; }
    li { border-top: 1px solid var(--line); }
    li:first-child { border-top: 0; }
    .row { display: flex; align-items: center; gap: 10px; min-height: 52px; }
    .profile { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; min-height: 52px; color: inherit; text-decoration: none; }
    .story { flex: none; display: grid; place-items: center; width: 44px; height: 52px; margin-left: -2px; text-decoration: none; -webkit-tap-highlight-color: transparent; }
    .story:active .face { transform: scale(.92); }
    .who { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .state { color: var(--dim); font-size: 13px; white-space: nowrap; text-align: right; }
    small { display: block; color: var(--dim); font-size: 12px; font-weight: 400; }
    .state .soon { color: var(--warn-text); font-weight: 650; }
    .face { flex: none; width: 40px; height: 40px; padding: 4px; border-radius: 50%; }
    .face::before { content: attr(data-letter); display: grid; place-items: center; height: 100%; border-radius: 50%;
      background: hsl(var(--hue) 45% 32%); color: #fff; font-size: 15px; font-weight: 650; text-transform: uppercase;
      box-shadow: 0 0 0 2px var(--bg); }
    .seen .face, .opened .face, .has .face { background: var(--ring-off); }
    .new .face { background: linear-gradient(45deg, #f9a13a, #e1306c 55%, #9b36b7); }
    .new.close-friends .face { background: #1fa855; }
    .new .who { font-weight: 650; }
    .new .state { color: var(--red); font-weight: 650; }
    .meta { margin: 0 0 10px; color: var(--dim); font-size: 12px; }
    .check { width: 100%; min-height: 44px; border-radius: 10px; background: #0074cc; color: #fff; font-weight: 650; }
    .check:disabled { background: var(--soft); color: var(--dim); cursor: default; }
    .auto { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 52px; margin-top: 8px; text-align: left; }
    .auto span { flex: 1; }
    .auto i { position: relative; flex: none; width: 40px; height: 24px; border-radius: 12px; background: var(--dim); transition: background .15s; }
    .auto i::after { content: ""; position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%; background: #fff; transition: transform .15s; }
    .auto[aria-checked="true"] i { background: #0074cc; }
    .auto[aria-checked="true"] i::after { transform: translateX(16px); }
    .tools { display: flex; justify-content: space-between; margin-top: 4px; }
    .toast { left: 50%; bottom: 84px; transform: translateX(-50%); width: max-content; max-width: calc(100vw - 32px);
      padding: 10px 14px; border-radius: 12px; }
  `;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const RING = [['circle', { cx: 12, cy: 12, r: 9.5, 'stroke-dasharray': '6.5 3.5' }], ['circle', { cx: 12, cy: 12, r: 4.8 }]];
  const REFRESH = [['path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }], ['path', { d: 'M21 3v6h-6' }]];

  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (key in el) el[key] = value;
      else el.setAttribute(key, value);
    }
    el.append(...children.filter((c) => c != null));
    return el;
  }

  function icon(size, shapes) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const attributes = { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true' };
    for (const [k, v] of Object.entries(attributes)) svg.setAttribute(k, v);
    for (const [tag, attrs] of shapes) {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      svg.append(el);
    }
    return svg;
  }

  let editing = false;
  let flash = null;      // one-off message: { text, action?: { label, run } }
  let tickTimer = 0;
  let shownList = '';
  let listMovedAt = 0;
  let toastTimer = 0;

  const badge = h('span', { className: 'badge', hidden: true });
  const dot = h('span', { className: 'dot', hidden: true });
  const ringButton = h('button', { type: 'button', className: 'icon' }, icon(24, RING), badge);
  const refreshButton = h('button', { type: 'button', className: 'icon', onclick: runCheck }, icon(20, REFRESH), dot);
  const bar = h('div', { className: 'bar' }, ringButton, refreshButton);

  const editButton = h('button', { type: 'button', className: 'text-btn', onclick: () => setEditing(!editing) });
  const closeButton = h('button', { type: 'button', className: 'close', 'aria-label': 'Close', onclick: () => panel.hidePopover() }, '\u00d7');
  const notice = h('div', { className: 'notice', role: 'status', hidden: true });
  const input = h('input', {
    type: 'text', placeholder: 'Username or profile link', 'aria-label': 'Username or profile link',
    autocapitalize: 'none', autocomplete: 'off', spellcheck: false, enterKeyHint: 'done',
  });
  input.setAttribute('autocorrect', 'off');
  const form = h('form', { onsubmit: onAdd }, input, h('button', { type: 'submit', className: 'text-btn' }, 'Add'));
  const hint = h('p', { className: 'hint' }, 'Add the people whose Stories you want to know about. It only works for people you follow. The list stays on this device.');
  const list = h('ul');
  const meta = h('p', { className: 'meta' });
  const checkButton = h('button', { type: 'button', className: 'check', onclick: () => (running ? running.abort() : runCheck()) });
  const autoNote = h('small');
  const autoSwitch = h('button', { type: 'button', className: 'auto', role: 'switch', onclick: toggleAuto },
    h('span', {}, 'Check when I open my DMs', autoNote), h('i'));
  const tools = h('div', { className: 'tools' },
    h('button', { type: 'button', className: 'text-btn', onclick: () => copy(getWatchlist().join('\n'), 'List copied.') }, 'Copy list'),
    h('button', { type: 'button', className: 'text-btn', onclick: () => copy(buildReport(), 'Report copied. It contains no usernames.') }, 'Copy report'));
  const panel = h('div', { className: 'panel', popover: 'auto', role: 'dialog', 'aria-label': 'Story watchlist', onbeforetoggle: onPanelToggle },
    h('div', { className: 'head' }, h('h2', {}, 'Story watchlist'), editButton, closeButton),
    notice, form, hint, list, meta, checkButton, autoSwitch, tools);
  const toast = h('div', { className: 'toast', popover: 'manual', role: 'status' });
  const root = h('div', { className: 'root' }, bar, panel, toast);
  ringButton.popoverTargetElement = panel; // lets the browser handle outside taps, Escape and Android Back

  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(CSS);
  shadow.adoptedStyleSheets = [sheet];
  shadow.append(root);
  // Keep taps and typing inside our UI away from Instagram's own handlers and shortcuts, and scrolling away
  // from Ameliorated, which blocks it on pages with a video.
  for (const type of ['click', 'pointerdown', 'mousedown', 'touchstart', 'touchmove', 'wheel', 'keydown', 'keypress', 'keyup']) {
    host.addEventListener(type, (event) => event.stopPropagation(), { passive: true });
  }

  function render() {
    const now = Date.now();
    const watchlist = getWatchlist();
    const statuses = listStatuses(watchlist, getStories(), now);
    const fresh = statuses.filter((s) => s.kind === 'new').length;
    // Paused checks must always come with the button that resumes them.
    const problem = getGate().confirm ? { code: 'challenge' } : read('problem', null);
    const result = read('result', null);
    const showForm = editing || !watchlist.length;

    const listTop = list.offsetTop;

    badge.hidden = !fresh;
    badge.textContent = fresh > 9 ? '9+' : String(fresh);
    ringButton.setAttribute('aria-label', fresh ? `Story watchlist, ${fresh} new` : 'Story watchlist');
    dot.hidden = !problem || Boolean(running);
    refreshButton.classList.toggle('busy', Boolean(running));
    refreshButton.setAttribute('aria-label', running ? 'Checking stories' : problem ? 'Check stories, last check failed' : 'Check stories');

    editButton.hidden = !watchlist.length;
    editButton.textContent = editing ? 'Done' : 'Edit';
    form.hidden = !showForm;
    hint.hidden = Boolean(watchlist.length);
    tools.hidden = !editing && !problem;
    const auto = getAuto();
    autoSwitch.hidden = !watchlist.length;
    autoSwitch.setAttribute('aria-checked', String(auto.on === true));
    autoNote.textContent = describeAuto(auto, result, now);
    renderNotice(problem);
    list.replaceChildren(...statuses.map((s) => (editing ? editRow(s) : statusRow(s, now))));
    list.hidden = !watchlist.length;
    const nowShown = statuses.map((s) => s.name + (s.latest ? '*' : '')).join();
    if (panel.matches(':popover-open') && (nowShown !== shownList || list.offsetTop !== listTop)) listMovedAt = now;
    shownList = nowShown;
    meta.hidden = !result;
    if (result) {
      meta.textContent = `Checked ${formatAgo(result.at, now)}. ${result.total} ${result.total === 1 ? 'account' : 'accounts'} had Stories.`;
    }
    renderCheckButton();
  }

  function renderNotice(problem) {
    const pauseOver = ['rate_limited', 'blocked'].includes(problem?.code) && gateStatus(getGate(), Date.now()).open;
    const message = flash || (problem && {
      text: pauseOver ? 'The pause is over. You can check again.' : PROBLEMS[problem.code] || PROBLEMS.network,
      action: getGate().confirm ? { label: 'I sorted it out, resume checks', run: resume } : null,
      warning: true,
    });
    notice.hidden = !message;
    if (!message) return;
    notice.classList.toggle('info', !message.warning);
    notice.replaceChildren(message.text);
    if (message.action) {
      notice.append(h('button', { type: 'button', onclick: message.action.run }, message.action.label));
    }
  }

  function describeAuto(auto, result, now) {
    if (auto.stoppedBy) return 'Turned off after a problem. Turn it back on when things work again.';
    if (!auto.on) return 'At most every 3 hours and 6 times a day.';
    if (navigator.connection?.saveData) return 'Waiting, because data saver is on.';
    const next = autoNextAt(auto, getGate(), result, now);
    if (next === null) return 'Waiting until you resume checks.';
    if (next <= now) return 'Ready for the next time you open or return to your inbox.';
    return `Next automatic check after ${formatClock(next, now)}.`;
  }

  // The same person always gets the same colour.
  const hueOf = (name) => [...name].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 360, 7);

  function face(name) {
    const el = h('span', { className: 'face', 'aria-hidden': 'true', 'data-letter': /[a-z0-9]/.exec(name)?.[0] || '@' });
    el.style.setProperty('--hue', hueOf(name));
    return el;
  }

  // The ring opens Stories only when there are some. Watching shows up in that person's viewers list,
  // so there is a gap between the two links, everything else in the row opens the profile, and a tap is ignored
  // when the list has only just moved: it may have been meant for someone else.
  function statusRow({ name, kind, latest, muted, count, closeFriends }, now) {
    const age = latest ? formatAgo(latest, now) : '';
    const text = {
      new: `New, ${age}`, has: `Has a story, ${age}`, opened: 'Opened', seen: 'Seen', none: 'No story', unchecked: 'Not checked yet',
    }[kind];
    const details = latest && [count && `${count} ${count === 1 ? 'story' : 'stories'}`, closeFriends && 'Close Friends', muted && 'Muted']
      .filter(Boolean).join(', ');
    const left = kind === 'new' || kind === 'has' ? formatLeft(latest, now) : null;
    return h('li', { className: `${kind}${closeFriends ? ' close-friends' : ''}` },
      h('div', { className: 'row' },
        latest ? h('a', { className: 'story', href: `${HOME_URL}stories/${name}/`, 'aria-label': `Watch ${name}'s Stories`, onclick: ignoreIfMoved }, face(name)) : null,
        h('a', { className: 'profile', href: `${HOME_URL}${name}/` },
          latest ? null : face(name),
          h('span', { className: 'who' }, `@${name}`, details ? h('small', {}, details) : null),
          h('span', { className: 'state' }, text, left ? h('small', { className: 'soon' }, `Ends in ${left}`) : null))));
  }

  function ignoreIfMoved(event) {
    if (Date.now() - listMovedAt < TAP_GUARD) event.preventDefault();
  }

  function editRow({ name }) {
    return h('li', {},
      h('div', { className: 'row' },
        h('span', { className: 'who' }, `@${name}`),
        h('button', { type: 'button', className: 'text-btn', 'aria-label': `Remove ${name}`, onclick: () => removePerson(name) }, 'Remove')));
  }

  // Also called every second while the popup shows a countdown.
  function renderCheckButton() {
    clearTimeout(tickTimer);
    const now = Date.now();
    const gate = gateStatus(getGate(), now);
    checkButton.disabled = !running && (!gate.open || !getWatchlist().length);
    if (running) checkButton.textContent = 'Checking\u2026 tap to cancel';
    else if (gate.open) checkButton.textContent = 'Check now';
    else if (gate.reason === 'challenge') checkButton.textContent = 'Checks are paused';
    else if (gate.reason === 'hourly') checkButton.textContent = `Hourly limit reached, wait ${formatWait(gate.until - now)}`;
    else checkButton.textContent = `Check again in ${formatWait(gate.until - now)}`;
    if (!running && gate.until && panel.matches(':popover-open')) tickTimer = setTimeout(renderCheckButton, 1000);
  }

  function setEditing(on) {
    editing = on;
    flash = null;
    render();
  }

  function onAdd(event) {
    event.preventDefault();
    const { names, rejected } = parseUsernames(input.value);
    const current = getWatchlist();
    const added = names.filter((n) => !current.includes(n));
    if (added.length) GM_setValue('watchlist', [...current, ...added]);
    const addedText = added.length === 1 ? `Added @${added[0]}.` : `Added ${added.length} people.`;
    if (rejected.length) flash = { text: `${added.length ? `${addedText} ` : ''}Not a username: ${rejected.slice(0, 3).join(', ')}`, warning: true };
    else if (added.length) flash = { text: addedText };
    else if (names.length) flash = { text: 'Already on your list.' };
    else return;
    input.value = rejected.join(' ');
    editing = true;
    render();
  }

  function removePerson(name) {
    const before = getWatchlist();
    GM_setValue('watchlist', before.filter((n) => n !== name));
    flash = {
      text: `Removed @${name}.`,
      action: {
        label: 'Undo',
        run: () => {
          if (!getWatchlist().includes(name)) GM_setValue('watchlist', [...getWatchlist(), name]);
          flash = null;
          render();
        },
      },
    };
    render();
  }

  function resume() {
    GM_setValue('gate', { ...getGate(), confirm: false });
    GM_setValue('problem', null);
    render();
  }

  async function copy(text, done) {
    try {
      await navigator.clipboard.writeText(text);
      flash = { text: done };
    } catch {
      flash = { text }; // copying is blocked: show it so it can be selected by hand
    }
    render();
  }

  function applyTheme() {
    // Follow the page, not the phone: Instagram has its own dark mode setting.
    const [r, g, b, a = 1] = (getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) || []).map(Number);
    const dark = r === undefined || a === 0
      ? matchMedia('(prefers-color-scheme: dark)').matches
      : r * 0.299 + g * 0.587 + b * 0.114 < 128;
    root.dataset.theme = dark ? 'dark' : 'light';
  }

  function positionPanel() {
    const view = window.visualViewport;
    const bottomEdge = view.offsetTop + view.height; // top of the on-screen keyboard, when open
    const anchor = bar.getBoundingClientRect();
    const width = Math.min(340, innerWidth - 16);
    const above = !bar.hidden && anchor.top > innerHeight / 2;
    const top = bar.hidden ? 56 : Math.round(anchor.bottom + 6);
    const left = bar.hidden ? (innerWidth - width) / 2 : anchor.right - width;
    panel.style.left = `${Math.max(8, Math.min(left, innerWidth - width - 8))}px`;
    panel.style.top = above ? 'auto' : `${top}px`;
    panel.style.bottom = above ? `${Math.round(innerHeight - anchor.top + 6)}px` : 'auto';
    panel.style.maxHeight = `${Math.max(180, (above ? anchor.top : bottomEdge - top) - 14)}px`;
  }

  function onPanelToggle(event) {
    if (event.newState === 'open') {
      applyTheme();
      positionPanel();
      hideToast();
      window.visualViewport.addEventListener('resize', positionPanel);
      setTimeout(render); // after opening, so the countdown knows the popup is visible
    } else {
      window.visualViewport.removeEventListener('resize', positionPanel);
      clearTimeout(tickTimer);
      editing = false;
      flash = null;
      setTimeout(removeIfUnused);
    }
  }

  function openPanel() {
    showHost();
    render();
    if (!panel.matches(':popover-open')) panel.showPopover();
  }

  function showToast(text) {
    showHost();
    applyTheme();
    toast.textContent = text;
    if (!toast.matches(':popover-open')) toast.showPopover();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 4000);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    if (toast.matches(':popover-open')) toast.hidePopover();
    setTimeout(removeIfUnused);
  }

  // ---------------------------------------------------------------------------
  // Placement: beside "New message" in the inbox, or floating if that is gone
  // ---------------------------------------------------------------------------

  const isInbox = () => /^\/direct\/inbox\/?$/.test(location.pathname);
  let inboxSince = 0;
  let removals = 0;
  let placeTimer = 0;
  const pageObserver = new MutationObserver(schedulePlace);

  function schedulePlace() {
    if (!placeTimer) placeTimer = setTimeout(place, PLACE_DELAY);
  }

  function findNewMessageLink() {
    for (const link of document.querySelectorAll('a[href="/direct/new/"]')) {
      if (link.getClientRects().length && !link.closest('[aria-hidden="true"]')) return link;
    }
    return null;
  }

  function place() {
    clearTimeout(placeTimer);
    placeTimer = 0;
    if (!isInbox()) return;
    if (host.isConnected && popupOpen()) return; // moving it would close the popup, so wait for that
    const floating = bar.classList.contains('floating');
    if (host.isConnected && !bar.hidden && !floating) return;

    const link = removals < MAX_REMOVALS ? findNewMessageLink() : null;
    if (link) {
      const button = link.parentElement;
      const row = button.parentElement;
      if (bar.dataset.placed) removals += 1; // it was in the header before, so Instagram removed it
      bar.dataset.placed = 'yes';
      bar.hidden = false;
      bar.classList.remove('floating');
      row.insertBefore(host, button);
      lineUpWith(button, link);
    } else if (host.isConnected && floating) {
      return;
    } else if (removals >= MAX_REMOVALS || Date.now() - inboxSince >= FLOAT_AFTER) {
      bar.hidden = false;
      bar.classList.add('floating');
      document.body.append(host);
    } else {
      placeTimer = setTimeout(place, PLACE_DELAY);
      return;
    }
    applyTheme();
    render();
  }

  // Other add-ons can stretch the row too, which leaves Instagram's icon at the top. Centring it lines all of them up.
  function lineUpWith(button, link) {
    button.style.alignSelf = 'center';
    const native = link.querySelector('svg')?.getBoundingClientRect().width || 24;
    const size = Math.round(Math.max(20, Math.min(native, 28)));
    for (const svg of bar.querySelectorAll('svg')) {
      svg.setAttribute('width', size);
      svg.setAttribute('height', size);
    }
  }

  // Lets the popup and messages appear on pages that don't have the icons.
  function showHost() {
    if (host.isConnected) return;
    bar.hidden = true;
    document.body.append(host);
  }

  const popupOpen = () => panel.matches(':popover-open') || toast.matches(':popover-open');

  function removeIfUnused() {
    if (popupOpen()) return;
    if (bar.hidden) host.remove();
    if (isInbox()) schedulePlace();
  }

  // Going back can bring up a frozen copy of the page. Violentmonkey doesn't tell it what changed meanwhile, so it
  // could miss a pause or undo an edit. A frozen inbox reloads, as it would have without the copy.
  let restored = false;

  function onRoute() {
    if (restored && isInbox()) {
      location.reload();
      return;
    }
    const owner = storyOwnerFromPath(location.pathname);
    if (owner && getWatchlist().includes(owner)) {
      GM_setValue('opened', { ...read('opened', {}), [owner]: Date.now() });
    }
    if (isInbox()) {
      if (inboxSince) return;
      inboxSince = Date.now();
      removals = 0;
      delete bar.dataset.placed;
      pageObserver.observe(document.body, { childList: true, subtree: true });
      place();
      considerAutoCheck();
    } else {
      inboxSince = 0;
      clearTimeout(autoTimer);
      pageObserver.disconnect();
      clearTimeout(placeTimer);
      placeTimer = 0;
      if (!bar.hidden) host.remove();
    }
  }

  function toggleThisProfile() {
    const name = profileFromPath(location.pathname);
    const current = getWatchlist();
    if (!name) {
      showToast('Open a profile first, then use this to add it.');
    } else if (current.includes(name)) {
      GM_setValue('watchlist', current.filter((n) => n !== name));
      showToast(`Removed @${name} from your watchlist`);
    } else {
      GM_setValue('watchlist', [...current, name]);
      showToast(`Added @${name} to your watchlist`);
    }
    render();
  }

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------

  removeV1Data();
  const menuCommand = (label, run) =>
    GM_registerMenuCommand(label, () => (restored ? showToast('Refresh this page first, then try again.') : run()));
  menuCommand('Check stories now', runCheck);
  menuCommand('Open story watchlist', openPanel);
  menuCommand('Add or remove this profile', toggleThisProfile);
  for (const key of ['watchlist', 'result', 'opened', 'problem', 'gate', 'auto']) {
    GM_addValueChangeListener(key, (_name, _old, _new, remote) => remote && render()); // changed in another tab
  }
  window.navigation?.addEventListener('currententrychange', onRoute);
  window.addEventListener('popstate', onRoute);
  // Returning to the tab or app: Stories may have expired since the last look.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && host.isConnected) render();
    considerAutoCheck(); // leaving the tab or app cancels one that is still waiting
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    restored = true;
    onRoute();
  });
  window.addEventListener('pagehide', () => running?.abort()); // leaving is not a connection problem
  onRoute();
})();
